const mailboxExcluded = new Set(["SENT", "DRAFT", "SPAM", "TRASH"]);
const mailboxId = /^[a-z0-9_-]{1,128}$/i;
const mailboxPageSize = 30;
const mailboxModes = new Set(["single", "existing", "future", "both"]);
const mailboxPriorities = new Set(["Urgente", "Importante", "Normal"]);
const mailboxAttention = new Set(["Atendido", "Aplazado", "Pendiente"]);
const mailboxProtected = "El cuerpo no ha sido evaluado para limpieza o puede contener información que debe conservarse.";
const mailboxMadrid = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Madrid",
  year: "numeric", month: "2-digit", day: "2-digit" });

function mailboxString(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function mailboxAddress(sender) {
  const pattern = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
  return [...sender.matchAll(pattern)].at(-1)?.[0].toLowerCase() || "";
}

const recognizableSenderDomains={
  "carrefour.es":"Carrefour","smartbox.com":"Smartbox","infojobs.net":"InfoJobs",
  "alsa.es":"ALSA","alsa.com":"ALSA","bbva.es":"BBVA","bbva.com":"BBVA","intecat.com":"INTECAT",
};

function mailboxSenderName(value,address,rules) {
  const name=value.includes("<")?value.slice(0,value.lastIndexOf("<")).trim().replace(/^"|"$/g,""):value;
  const generic=/^(?:hello|hola|ofertas?|info|noreply|no[- ]?reply|carrefoures|alsaplus|gale|newsletter|notificaciones?|contacto|promos|avisos?)$/i;
  if(name&&!name.includes("@")&&!generic.test(name)) return name;
  const exact=rules.filter(rule=>rule.addresses?.map(item=>item.toLowerCase()).includes(address));
  const companies=[...new Set(exact.map(rule=>rule.company))];
  if(companies.length===1) return companies[0];
  const host=address.split("@")[1];
  if(host) {
    for(const [domain,brand] of Object.entries(recognizableSenderDomains)) {
      if(host===domain||host.endsWith("."+domain)) return brand;
    }
  }
  return address||value;
}

function mailboxCurrentPriority(profile,review) {
  if(profile?.prioritySource==="revisión-04d" || (profile?.complete&&
     /PRUEBA 04|clasificador v4|revisión incremental/i.test(profile.origin??""))) return profile.priority;
  const deadline=review?.deadline;
  const action=review?.action;
  if(review?.integrity==="Completo"&&typeof action==="string"&&action.trim()&&
     typeof deadline==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(deadline)&&deadline>=mailboxMadrid.format(new Date())) {
    return review.priority==="Urgente"&&!review.possibleUrgency?"Urgente":"Importante";
  }
  return "Normal";
}

function mailboxGmailLink(value) {
  try {
    const url = new URL(value);
    return url.origin === "https://mail.google.com" && url.pathname === "/mail/u/"
      && !url.username && !url.password && /^#all\/[a-z0-9_-]+$/i.test(url.hash) ? url.href : null;
  } catch { return null; }
}

function mailboxRecord(raw, snapshot) {
  if (!raw || typeof raw.id !== "string" || !mailboxId.test(raw.id) ||
      !Array.isArray(raw.labels) || raw.labels.length > 100) return null;
  if (raw.labels.some(label => mailboxExcluded.has(label) || typeof label !== "string" || label.length > 128)) return null;
  const received = new Date(raw.date);
  const url = mailboxGmailLink(raw.url);
  if (!Number.isFinite(+received) || !url) return null;
  const sender = mailboxString(raw.sender, 260) || "(Sin remitente)";
  return {
    id: raw.id, sender, address: mailboxAddress(sender), subject: mailboxString(raw.subject, 350) || "(Sin asunto)",
    date: received.toISOString(), day: mailboxMadrid.format(received), url, labels: raw.labels,
    attached: raw.attached === true ? 1 : 0, snapshot,
  };
}

async function mailboxImport(env, body) {
  const { snapshot, rows, profiles, complete, finish } = body || {};
  if (typeof snapshot !== "string" || !mailboxId.test(snapshot) ||
      !Array.isArray(rows) || rows.length > 350) return null;
  const entries = rows.map(row => mailboxRecord(row, snapshot));
  if (entries.some(row => !row)) return null;
  const writes = [];
  if (entries.length) writes.push(env.DB.prepare(`
    INSERT INTO mailbox_index (snapshot,id,sender,address,subject,date,day,url,labels,attached)
    SELECT ?,json_extract(value,'$.id'),json_extract(value,'$.sender'),json_extract(value,'$.address'),
      json_extract(value,'$.subject'),json_extract(value,'$.date'),json_extract(value,'$.day'),
      json_extract(value,'$.url'),json_extract(value,'$.labels'),json_extract(value,'$.attached')
    FROM json_each(?) WHERE true
    ON CONFLICT(snapshot,id) DO UPDATE SET sender=excluded.sender,address=excluded.address,
      subject=excluded.subject,date=excluded.date,day=excluded.day,url=excluded.url,
      labels=excluded.labels,attached=excluded.attached
  `).bind(snapshot, JSON.stringify(entries)));
  if (profiles) {
    if (!Array.isArray(profiles) || profiles.length > 100 || profiles.some(item =>
      !item || typeof item.id !== "string" || !mailboxId.test(item.id) ||
      typeof item.reason !== "string" || item.reason.length > 900 || !mailboxPriorities.has(item.priority) ||
      typeof item.complete !== "boolean" || typeof item.safe !== "boolean" || typeof item.kind !== "string")) return null;
    writes.push(env.DB.prepare(`
      INSERT INTO mailbox_profiles (id,profile)
      SELECT json_extract(value,'$.id'),value FROM json_each(?) WHERE true
      ON CONFLICT(id) DO UPDATE SET profile=excluded.profile
    `).bind(JSON.stringify(profiles)));
  }
  if (finish) {
    if (!Array.isArray(body.labels) || body.labels.length > 250 || typeof complete !== "boolean" ||
        !Number.isFinite(Date.parse(body.observedAt))) return null;
    const labels = body.labels.filter(label => typeof label.id === "string" && typeof label.name === "string"
      && !mailboxExcluded.has(label.id)).map(label => ({ id: label.id, name: mailboxString(label.name, 100) }));
    writes.push(env.DB.prepare(`
      INSERT INTO mailbox_catalog (id,snapshot,observed_at,complete,indexed,labels)
      VALUES (1,?,?,?,(SELECT COUNT(*) FROM mailbox_index WHERE snapshot=?),?)
      ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot,observed_at=excluded.observed_at,
        complete=excluded.complete,indexed=excluded.indexed,labels=excluded.labels
    `).bind(snapshot, body.observedAt, Number(complete), snapshot, JSON.stringify(labels)));
  }
  if (!writes.length) return null;
  await env.DB.batch(writes);
  return { imported: entries.length, published: finish ? await mailboxCurrent(env.DB) : null };
}

async function mailboxCurrent(db) {
  const catalog = await db.prepare("SELECT * FROM mailbox_catalog WHERE id=1").first();
  return catalog ? { ...catalog, labels: JSON.parse(catalog.labels) } : null;
}

function mailboxFilters(params, snapshot) {
  const clauses = ["m.snapshot = ?"];
  const values = [snapshot];
  const add = (clause, value) => { clauses.push(clause); if (value !== undefined) values.push(value); };
  const query = mailboxString(params.get("query"), 140);
  if (query) { clauses.push("(instr(lower(m.sender),lower(?)) > 0 OR instr(lower(m.subject),lower(?)) > 0)"); values.push(query,query); }
  for (const name of ["sender","subject"]) {
    const value = mailboxString(params.get(name), 140);
    if (value) add("instr(lower(m." + name + "),lower(?)) > 0", value);
  }
  for (const [name, op] of [["from",">="],["to","<="]]) {
    const date = params.get(name);
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) add("m.day " + op + " ?", date);
  }
  const label = mailboxString(params.get("label"), 128);
  if (label && !mailboxExcluded.has(label)) add("EXISTS (SELECT 1 FROM json_each(m.labels) WHERE value=?)", label);
  const unread = "EXISTS (SELECT 1 FROM json_each(m.labels) WHERE value='UNREAD')";
  if (params.get("reading") === "read") add("NOT " + unread);
  if (params.get("reading") === "unread") add(unread);
  if (params.get("important") === "yes") {
    add("(COALESCE((SELECT value FROM mailbox_state WHERE id=m.id AND kind='priority'),CASE WHEN json_extract(p.profile,'$.prioritySource')='revisión-04d' OR (json_extract(p.profile,'$.complete')=1 AND (lower(json_extract(p.profile,'$.origin')) LIKE '%prueba 04%' OR lower(json_extract(p.profile,'$.origin')) LIKE '%clasificador v4%' OR lower(json_extract(p.profile,'$.origin')) LIKE '%revisión incremental%')) THEN json_extract(p.profile,'$.priority') ELSE 'Normal' END) IN ('Importante','Urgente'))");
  }
  if (params.get("attached") === "yes") add("m.attached=1");
  const group = mailboxString(params.get("group"), 260);
  if (group) add("m.address=?", group);
  return { where: clauses.join(" AND "), values, order: params.get("order") === "older" ? "ASC" : "DESC" };
}

const mailboxJoin = "FROM mailbox_index m LEFT JOIN mailbox_profiles p ON p.id=m.id";
const mailboxColumns = `m.id,m.sender,m.address,m.subject,m.date,m.url,m.labels,m.attached,p.profile,
  (SELECT value FROM mailbox_state WHERE id=m.id AND kind='priority') AS savedPriority,
  (SELECT value FROM mailbox_state WHERE id=m.id AND kind='attention') AS attention,
  (SELECT value FROM mailbox_state WHERE id=m.id AND kind='snooze') AS snoozeUntil,
  (SELECT value FROM mailbox_state WHERE id=m.id AND kind='decision') AS decision,
  (SELECT json_group_object(kind,at) FROM mailbox_state WHERE id=m.id) AS manualDates`;

function mailboxFormat(row) {
  const { profile, labels, savedPriority,manualDates, ...item } = row;
  const analysis = profile ? JSON.parse(profile) : null;
  const tags = JSON.parse(labels);
  const attention = item.attention==="Aplazado" && Date.parse(item.snoozeUntil)<=Date.now() ? "Pendiente" : item.attention;
  return { ...item, attention, labels: tags, profile: analysis, savedPriority,manualDates:JSON.parse(manualDates||"{}"),
    classifiedPriority: savedPriority ?? (analysis?mailboxCurrentPriority(analysis):null),
    priority: savedPriority ?? (analysis?mailboxCurrentPriority(analysis):null),
    protection: analysis?.safe && analysis?.complete ? null : analysis?.reason ?? mailboxProtected };
}

async function mailboxList(env, url) {
  const catalog = await mailboxCurrent(env.DB);
  if (!catalog) return { catalog: null, messages: [], groups: [], count: 0, offset: 0 };
  const { where, values, order } = mailboxFilters(url.searchParams, catalog.snapshot);
  if (url.searchParams.get("selection") === "1") {
    const { results } = await env.DB.prepare(`SELECT m.id,m.subject,m.sender ${mailboxJoin} WHERE ${where}
      ORDER BY m.date ${order},m.id LIMIT 10001`).bind(...values).all();
    return results.length > 10000 ? null : { selection: results, count: results.length, snapshot: catalog.snapshot };
  }
  const offset = Math.min(100000, Math.max(0, Number.parseInt(url.searchParams.get("offset"), 10) || 0));
  const [counts, messages, groups] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) AS count ${mailboxJoin} WHERE ${where}`).bind(...values),
    env.DB.prepare(`SELECT ${mailboxColumns} ${mailboxJoin} WHERE ${where}
      ORDER BY m.date ${order},m.id LIMIT ? OFFSET ?`).bind(...values, mailboxPageSize, offset),
    env.DB.prepare(`SELECT address, COUNT(*) AS count ${mailboxJoin} WHERE ${where} AND address <> ''
      GROUP BY address ORDER BY count DESC, address LIMIT 100`).bind(...values),
  ]);
  const {rules}=await phase3Rules(env.DB);
  return { catalog, messages: messages.results.map(mailboxFormat).map(item=>({...item,
    displaySender:mailboxSenderName(item.sender,item.address,rules)})), count: counts.results[0].count,
    groups: groups.results, offset };
}

async function mailboxByIds(db, ids, snapshot) {
  if (!ids.length) return [];
  const { results } = await db.prepare(`SELECT ${mailboxColumns} ${mailboxJoin}
    WHERE m.snapshot=? AND m.id IN (SELECT value FROM json_each(?)) ORDER BY m.date DESC, m.id`)
    .bind(snapshot, JSON.stringify(ids)).all();
  return results.map(mailboxFormat);
}

async function mailboxMessageReview(db,id) {
  const row=await db.prepare("SELECT record FROM phase3_cases WHERE id=?").bind(id).first();
  if(!row) return null;
  const {reason,action,deadline,possibleUrgency}=JSON.parse(row.record);
  return {reason,action,deadline,possibleUrgency};
}

async function mailboxPanelCases(env,cases) {
  const catalog=await mailboxCurrent(env.DB);
  if(!catalog) return cases;
  const next=new Map(cases.map(item=>[item.id,item]));
  const {rules}=await phase3Rules(env.DB);
  const {results}=await env.DB.prepare(`SELECT ${mailboxColumns} ${mailboxJoin} WHERE m.snapshot=?
    AND (m.id IN (SELECT id FROM phase3_cases) OR json_extract(p.profile,'$.priority') IN ('Urgente','Importante')
      OR EXISTS(SELECT 1 FROM mailbox_state WHERE id=m.id AND kind IN ('attention','priority')))
    ORDER BY m.date DESC`).bind(catalog.snapshot).all();
  for(const row of results.map(mailboxFormat)) {
    const previous=next.get(row.id);
    const priority=row.savedPriority??mailboxCurrentPriority(row.profile,previous);
    next.set(row.id,{
      id:row.id,sender:row.sender,subject:row.subject,date:row.date,url:row.url,
      summary:"",reason:row.profile?.reason,
      integrity:row.profile?.complete?"Completo":"Parcial",validity:row.profile?.validity,possibleUrgency:row.profile?.possibleUrgency,
      conservation:"Conservar",...previous,priority,displaySender:mailboxSenderName(row.sender,row.address,rules),
      attention:row.attention??(priority==="Normal"?"No requiere atención":previous?.attention==="Atendido"?"Atendido":"Pendiente"),
      ...row.decision && {conservation:row.decision},
      ...row.snoozeUntil && {snoozeUntil:row.snoozeUntil}, manualDates:row.manualDates,
      ...row.profile?.prioritySource==="revisión-04d"&&{reason:row.profile.priorityReason},
      ...row.savedPriority && {priority:row.savedPriority},
    });
  }
  return [...next.values()].map(item=>item.displaySender?item:{...item,priority:"Normal",displaySender:mailboxSenderName(item.sender,mailboxAddress(item.sender),rules)});
}

async function mailboxDigest(value) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value))));
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}

function mailboxEquivalent(item, criteria) {
  const profile = item.profile;
  return item.address === criteria.address && profile?.complete && profile.series === criteria.series
    && profile.kind === criteria.kind && (!criteria.keyword || item.subject.toLowerCase().includes(criteria.keyword))
    && (criteria.type === "priority" || (profile.safe === true && profile.validity === "Caducado"));
}

async function mailboxMatching(db, criteria, snapshot) {
  const { results } = await db.prepare(`SELECT ${mailboxColumns} ${mailboxJoin}
    WHERE m.snapshot=? AND m.address=? AND json_extract(p.profile,'$.series')=? ORDER BY m.date DESC,m.id`)
    .bind(snapshot, criteria.address, criteria.series).all();
  return results.map(mailboxFormat).filter(item => mailboxEquivalent(item, criteria));
}

async function mailboxPlan(env, input) {
  const catalog = await mailboxCurrent(env.DB);
  const { ids, action, mode } = input || {};
  if (!catalog || !Array.isArray(ids) || !ids.length || ids.length > 10000 ||
      ids.some(id => typeof id !== "string" || !mailboxId.test(id)) || new Set(ids).size !== ids.length ||
      !["trash","keep","priority","attention"].includes(action) || !mailboxModes.has(mode)) {
    return { error: "Selecciona mensajes de la vista actual." };
  }
  if (action === "priority" && !mailboxPriorities.has(input.value) ||
      action === "attention" && !mailboxAttention.has(input.value)) return { error: "Acción no válida." };
  if ((action === "keep" || action === "attention") && mode !== "single") return { error: "Alcance no válido." };
  if (action === "priority" && (mode === "existing" || mode === "both")) return { error: "Alcance no válido." };
  const selected = await mailboxByIds(env.DB, ids, catalog.snapshot);
  if (selected.length !== ids.length) return { error: "La lista cambió. Actualiza la selección." };
  const anchor = selected.find(item => item.id === input.anchor) ?? selected[0];
  const keyword = mailboxString(input.keyword, 80).toLowerCase();
  const wantsRule = mode === "future" || mode === "both";
  const wantsSimilar = mode === "existing" || mode === "both";
  let criteria = null;
  let affected = selected;
  if (wantsRule || wantsSimilar) {
    if (selected.length !== 1 || !anchor.address || !anchor.profile?.complete || !anchor.profile?.series) {
      return { error: "Falta evidencia del contenido para identificar mensajes equivalentes. Usa la selección individual o revisa el cuerpo.", conflict: true };
    }
    if (action === "trash" && (!anchor.profile.safe || anchor.profile.validity !== "Caducado")) {
      return { error: "Conflicto con las protecciones. Esta muestra no permite una regla general de eliminación.", conflict: true };
    }
    if (keyword && !anchor.subject.toLowerCase().includes(keyword)) {
      return { error: "La condición adicional no coincide con el mensaje de referencia." };
    }
    criteria = {
      address: anchor.address, kind: anchor.profile.kind, series: anchor.profile.series,
      explanation: anchor.profile.evidence ?? anchor.profile.reason, keyword,
      type: action === "priority" ? "priority" : "trash",
      value: action === "priority" ? input.value : "trash",
    };
    if (wantsSimilar) affected = await mailboxMatching(env.DB, criteria, catalog.snapshot);
  }
  const summary = affected.map(row => ({
    id: row.id, sender: row.sender, subject: row.subject, date: row.date,
    protection: action === "trash" ? row.protection : null,
  }));
  const snoozeMinutes = action==="attention" && input.value==="Aplazado" ? Number(input.snoozeMinutes ?? 60) : null;
  if (snoozeMinutes!==null && ![15,30,60,240,1440].includes(snoozeMinutes)) return { error:"Duración no válida." };
  const plan = {
    snoozeMinutes, snapshot: catalog.snapshot, ids: summary.map(item => item.id), selected: ids, action, mode,
    value: input.value ?? null, anchor: anchor.id, criteria: wantsRule ? criteria : null,
  };
  const fingerprint = await mailboxDigest({ ...plan, protections:summary.map(item=>item.protection),
    note:wantsRule ? mailboxString(input.note,320) : "" });
  return { ...plan, fingerprint, affected: summary, count: summary.length,
    protectedCount: summary.filter(item => item.protection).length,
    equivalentCriteria: criteria, alternatives: "Se conservan compras, facturas, operaciones, saldos, ventajas activas y cualquier texto incompleto o dudoso." };
}

async function mailboxConfirm(env, input) {
  if (input?.confirmed !== true || typeof input.eventId !== "string" || !mailboxId.test(input.eventId)) {
    return { error: "Falta la confirmación expresa." };
  }
  const known = await env.DB.prepare("SELECT id,count FROM mailbox_actions WHERE id=?").bind(input.eventId).first();
  if (known) return { saved: known.count, id: known.id, gmailChanges: 0, duplicate: true };
  const plan = await mailboxPlan(env, input);
  if (plan.error) return plan;
  if (plan.fingerprint !== input.fingerprint || (plan.protectedCount && input.confirmProtected !== true)) {
    return { error: "La vista previa cambió o falta confirmar los mensajes protegidos." };
  }
  const at = new Date().toISOString();
  const kind = ["keep","trash"].includes(plan.action) ? "decision" : plan.action;
  const value = plan.action === "keep" ? "Conservar" : plan.action === "trash" ?
    "Traslado autorizado por el usuario · simulación" : plan.value;
  const writes = [
    env.DB.prepare(`INSERT INTO mailbox_state (id,kind,value,at,action_id)
      SELECT value,?,?,?,? FROM json_each(?) WHERE NOT EXISTS(SELECT 1 FROM mailbox_actions WHERE id=?)
      ON CONFLICT(id,kind) DO UPDATE SET value=excluded.value,at=excluded.at,action_id=excluded.action_id`)
      .bind(kind,value,at,input.eventId,JSON.stringify(plan.ids),input.eventId),
  ];
  if (kind==="attention") {
    if (plan.snoozeMinutes) {
      const snoozeUntil = new Date(Date.parse(at)+plan.snoozeMinutes*60_000).toISOString();
      writes.push(env.DB.prepare(`INSERT INTO mailbox_state (id,kind,value,at,action_id)
        SELECT value,'snooze',?,?,? FROM json_each(?) WHERE NOT EXISTS(SELECT 1 FROM mailbox_actions WHERE id=?)
        ON CONFLICT(id,kind) DO UPDATE SET value=excluded.value,at=excluded.at,action_id=excluded.action_id`)
        .bind(snoozeUntil,at,input.eventId,JSON.stringify(plan.ids),input.eventId));
    } else {
      writes.push(env.DB.prepare(`DELETE FROM mailbox_state WHERE kind='snooze' AND id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS(SELECT 1 FROM mailbox_actions WHERE id=?)`).bind(JSON.stringify(plan.ids),input.eventId));
    }
  }
  if (plan.criteria) {
    const rule = { ...plan.criteria, origin: "Confirmada individualmente desde el panel",
      example: plan.anchor, excludes: plan.alternatives, optionalNote: mailboxString(input.note, 320) };
    writes.push(env.DB.prepare(`INSERT INTO mailbox_rule_history (id,version,at,kind,status,rule)
      SELECT ?,1,?,?, 'simulada', ? WHERE NOT EXISTS(SELECT 1 FROM mailbox_actions WHERE id=?)
      ON CONFLICT(id,version) DO NOTHING`).bind(input.eventId, at, plan.criteria.type, JSON.stringify(rule), input.eventId));
  }
  writes.push(env.DB.prepare(`INSERT INTO mailbox_actions (id,at,action,mode,count,details)
    VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`).bind(input.eventId,at,plan.action,plan.mode,plan.count,
    JSON.stringify({ ids: plan.ids, value, snoozeMinutes:plan.snoozeMinutes, protected: plan.protectedCount, origin: "Confirmación manual", rule: plan.criteria ? input.eventId : null })));
  await env.DB.batch(writes);
  return { saved: plan.count, id: input.eventId, rule: plan.criteria ? input.eventId : null, gmailChanges: 0 };
}

async function mailboxRules(db) {
  const { results } = await db.prepare(`SELECT id,version,at,kind,status,rule FROM mailbox_rule_history
    ORDER BY at DESC, id, version DESC LIMIT 300`).all();
  return results.map(row => ({ ...row, rule: JSON.parse(row.rule) }));
}

async function mailboxChangeRule(env, input) {
  if (!input || typeof input.id !== "string" || !mailboxId.test(input.id) ||
      !["simulada","desactivada","eliminada"].includes(input.status)) return { error: "Regla no válida." };
  const latest = await env.DB.prepare("SELECT * FROM mailbox_rule_history WHERE id=? ORDER BY version DESC LIMIT 1").bind(input.id).first();
  if (!latest || latest.status === "eliminada" || input.version !== latest.version) {
    return { error: "La regla cambió. Recarga el historial." };
  }
  const rule = JSON.parse(latest.rule);
  if (input.keyword !== undefined) {
    const keyword = mailboxString(input.keyword,80).toLowerCase();
    if (rule.keyword && !keyword.includes(rule.keyword)) {
      return { error: "La condición no puede ampliarse desde esta edición. Crea otra regla con una nueva vista previa." };
    }
    rule.keyword = keyword;
  }
  if (input.note !== undefined) rule.optionalNote = mailboxString(input.note,320);
  const result = await env.DB.prepare(`INSERT INTO mailbox_rule_history(id,version,at,kind,status,rule)
    VALUES(?,?,?,?,?,?) ON CONFLICT(id,version) DO NOTHING`).bind(latest.id, latest.version+1,
    new Date().toISOString(),latest.kind,input.status,JSON.stringify(rule)).run();
  return result.meta.changes ? { updated: true } : { error: "La regla cambió. Recarga el historial." };
}

async function mailboxSimulation(env) {
  const catalog = await mailboxCurrent(env.DB);
  const { results } = await env.DB.prepare(`SELECT id,at,action,mode,count,details FROM mailbox_actions
    ORDER BY at DESC LIMIT 15`).all();
  const history = await mailboxRules(env.DB);
  const active = [...new Map(history.slice().reverse().map(item => [item.id,item])).values()]
    .filter(item => item.status === "simulada");
  const applications = [];
  if (catalog) {
    const retained = new Set((await phase3DecisionRows(env.DB)).filter(row=>row.kind==="decision"&&row.value==="Conservar")
      .map(row=>row.messageId));
    for (const row of active.slice(0,20)) {
      const proposed = await mailboxMatching(env.DB,row.rule,catalog.snapshot);
      const matches = row.kind==="trash"?proposed.filter(item=>item.decision!=="Conservar"&&
        (item.decision||!retained.has(item.id))):proposed;
      applications.push({ ruleId: row.id, version: row.version, kind:row.kind, count:matches.length,
        value:row.rule.value, examples:matches.slice(0,10).map(item => item.id) });
    }
  }
  return { actions: results.map(item => ({ ...item, details:JSON.parse(item.details) })),
    applications, gmailChanges: 0, mode:"simulación" };
}
