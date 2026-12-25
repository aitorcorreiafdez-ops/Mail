const phase3Actions = {
  decision: new Set(["Conservar", "Autorizar su traslado a Papelera", "Decidir más adelante", "Proponer una nueva regla"]),
  attention: new Set(["Pendiente", "Atendido", "Aplazado", "No requiere atención"]),
  priority: new Set(["Urgente", "Importante", "Normal"]),
};
const phase3Id = /^[\w-]{1,128}$/;

function phase3Owner(request, env) {
  const viewer = request.headers.get("oai-authenticated-user-id");
  return !!viewer && viewer === env.GMAIL_COUNTS_OWNER;
}

async function phase3DecisionRows(db) {
  const { results } = await db.prepare(`
    SELECT message_id AS messageId, kind, value, at FROM (
      SELECT message_id, kind, value, at,
        ROW_NUMBER() OVER(PARTITION BY message_id, kind ORDER BY at DESC, rowid DESC) AS rank
      FROM phase3_decision_events
    ) WHERE rank = 1 ORDER BY at DESC
  `).all();
  return results;
}

async function readPhase3Decisions(env) {
  const decisions = await phase3DecisionRows(env.DB);
  const authorizations = decisions.filter(row => row.kind === "decision" && row.value ===
    "Autorizar su traslado a Papelera").map(row => row.messageId);
  const cases = await dbPhase3Records(env.DB);
  const eligible = new Set(cases.filter(row => row.integrity === "Completo" &&
    row.conservation === "Candidato a eliminación" && row.validity === "Caducado").map(row => row.id));
  return {
    decisions, plannedInSimulation: authorizations.filter(id => eligible.has(id)),
    protectedOrUncertain: authorizations.filter(id => !eligible.has(id)), gmailChanges: 0,
  };
}

async function dbPhase3Records(db) {
  const result = await db.prepare("SELECT record FROM phase3_cases").all();
  return result.results.map(row => JSON.parse(row.record));
}

async function phase3Rules(db, includeOriginal = false) {
  const row = await db.prepare("SELECT version, source, rules FROM phase3_sources ORDER BY rowid DESC LIMIT 1").first();
  return { version: row?.version ?? null, source: row && includeOriginal ? JSON.parse(row.source) : null,
    rules: row ? JSON.parse(row.rules) : [] };
}

async function phase3Import(request, env) {
  const body = await readJson(request, 300_000);
  const { source, rules, cases } = body || {};
  if (!env.PHASE3_SOURCE_ID || source?.id !== env.PHASE3_SOURCE_ID || source.timezone !== "Europe/Madrid"
      || typeof source.raw !== "string" || source.raw.length < 10_000 || source.raw.length > 30_000
      || !Array.isArray(rules) || rules.length < 40 || rules.length > 80
      || !Array.isArray(cases) || cases.length < 60 || cases.length > 100) {
    return json({ error: "Importación no válida." }, 400);
  }
  if (rules.some(r => typeof r.company !== "string" || !Array.isArray(r.addresses) || !Array.isArray(r.domains)
      || [...r.addresses, ...r.domains].some(a => typeof a !== "string" || !source.raw.includes(a)))) {
    return json({ error: "Una dirección no figura en las instrucciones originales." }, 400);
  }
  const ids = new Set();
  for (const item of cases) {
    if (!item || !phase3Id.test(item.id || "") || ids.has(item.id)
        || !/^https:\/\/mail\.google\.com\/mail\/u\/\?authuser=[^#]+#all\/[a-z0-9_-]+$/i.test(item.url || "")
        || !phase3Actions.priority.has(item.priority) || !phase3Actions.attention.has(item.attention)) {
      return json({ error: "Revisión no válida." }, 400);
    }
    ids.add(item.id);
  }
  const bytes = new TextEncoder().encode(source.raw);
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    byte => byte.toString(16).padStart(2, "0")).join("");
  const reviewed = cases.map(row => ({ ...row, version: hash }));
  await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO phase3_sources (version, source, rules)
      VALUES (?, ?, ?) ON CONFLICT(version) DO NOTHING
    `).bind(hash, JSON.stringify(source), JSON.stringify(rules)),
    env.DB.prepare(`
      INSERT INTO phase3_cases (id, record)
      SELECT json_extract(value, '$.id'), value FROM json_each(?)
      WHERE true ON CONFLICT(id) DO NOTHING
    `).bind(JSON.stringify(reviewed)),
  ]);
  return json({ version: hash, length: source.raw.length, rules: rules.length, cases: cases.length });
}

async function handlePhase3(request, env, url) {
  const owner = phase3Owner(request, env);
  const service = owner ? false : await siteServiceAuthenticated(request, env);
  if (!owner && !service) return json({ error: "Acceso restringido." }, 403);
  try {
    if (url.pathname === "/api/phase3-import") {
      if (!service || request.method !== "POST") return json({ error: "Importación restringida." }, 403);
      return await phase3Import(request, env);
    }
    if (url.pathname === "/api/phase3-decisions" && request.method === "GET") return json(await readPhase3Decisions(env));
    if (!owner) return json({ error: "Acceso restringido al titular." }, 403);
    if (url.pathname === "/api/phase3-rules" && request.method === "GET") {
      return json(await phase3Rules(env.DB, true));
    }
    if (url.pathname === "/api/phase3-cases" && request.method === "GET") {
      return json({ cases:await mailboxPanelCases(env,await dbPhase3Records(env.DB)), decisions:await phase3DecisionRows(env.DB) });
    }
    if (url.pathname !== "/api/phase3-decisions" || request.method !== "POST") return json({ error: "Método no disponible." }, 405);
    if (request.headers.get("Origin") !== url.origin) return json({ error: "La solicitud debe iniciar en el panel." }, 403);
    const data = await readJson(request, 40_000);
    const actions = data?.actions;
    if (!Array.isArray(actions) || !actions.length || actions.length > 80 ||
        actions.some(x => !x || !phase3Id.test(x.messageId || "") || !phase3Id.test(x.id || "")
          || !Object.hasOwn(phase3Actions, x.kind) || !phase3Actions[x.kind].has(x.value))) {
      return json({ error: "Decisión no válida." }, 400);
    }
    const result = await env.DB.prepare(`
      INSERT INTO phase3_decision_events (id, message_id, kind, value, at)
      SELECT json_extract(a.value, '$.id'), c.id, json_extract(a.value, '$.kind'),
        json_extract(a.value, '$.value'), ?
      FROM json_each(?) a JOIN phase3_cases c ON c.id = json_extract(a.value, '$.messageId')
      WHERE true ON CONFLICT(id) DO NOTHING
    `).bind(new Date().toISOString(), JSON.stringify(actions)).run();
    return json({ saved: result.meta.changes, decisions: await phase3DecisionRows(env.DB) });
  } catch (error) {
    console.error("Phase 03 database operation failed", error instanceof Error ? error.name : "Unknown");
    return json({ error: "No se pudo completar la operación en la base privada." }, 503);
  }
}
