const WORK_RUN = "p02-native-automatic";
const OBSERVED_RUN = "p02-supervised";
const workCategories = new Set([
  "Urgente", "Importante", "Pendiente de decisión", "Publicidad potencialmente eliminable", "Normal",
]);
const workTools = [...mailboxSyncTools,{
  name: "read_phase4_simulation",
  description: "Recupera decisiones confirmadas, reglas de preferencia y coincidencias en simulación. No modifica Gmail.",
  annotations: { readOnlyHint: true },
  inputSchema: { type:"object",additionalProperties:false },
},{
  name: "read_phase4_body_queue",
  description: "Lista hasta cuatro solicitudes de cuerpo iniciadas por el titular del panel. Recupera esos correos de Gmail en solo lectura.",
  annotations: { readOnlyHint: true },
  inputSchema: { type:"object",additionalProperties:false },
},{
  name: "save_phase4_body",
  description: "Entrega solo para una solicitud vigente el texto o HTML obtenido de Gmail, marcado incompleto si faltan partes. Se guarda cifrado durante un máximo lógico de diez minutos y se consume una vez.",
  annotations: { destructiveHint:false,idempotentHint:true },
  inputSchema: {
    type:"object",additionalProperties:false,required:["requestId","parts","missing","complete"],
    properties:{
      requestId:{type:"string"},complete:{type:"boolean"},
      missing:{type:"array",maxItems:30,items:{type:"string",maxLength:230}},
      parts:{type:"array",maxItems:12,items:{type:"object",additionalProperties:false,
        required:["mime","content"],properties:{mime:{enum:["text/plain","text/html"]},content:{type:"string",maxLength:220000}}}},
    },
  },
},{
  name: "read_phase3_rules",
  title: "Consultar reglas con su versión",
  description: "Recupera las reglas históricas de supervisión y limpieza disponibles en simulación.",
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object", additionalProperties: false },
}, {
  name: "read_phase3_decisions",
  title: "Consultar y aplicar decisiones en simulación",
  description: "Lee decisiones individuales del panel y devuelve qué traslados se simularían. No modifica Gmail.",
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object", additionalProperties: false },
}, {
  name: "read_pilot_context",
  title: "Leer contexto de la prueba de Gmail",
  description: "Lee los borradores, las decisiones registradas, los recuentos previos y el estado de la única prueba puntual.",
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object", additionalProperties: false },
}, {
  name: "save_pilot_result",
  title: "Guardar resultado puntual de Gmail",
  description: "Registra una vez la consulta real y la revisión de solo lectura de la prueba programada.",
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: "object", additionalProperties: false, required: ["runId", "counts", "reviews"],
    properties: {
      runId: { const: WORK_RUN },
      counts: {
        type: "object", additionalProperties: false,
        required: ["inbox", "inboxUnread", "unread", "observedAt"],
        properties: {
          inbox: { type: "integer", minimum: 0 }, inboxUnread: { type: "integer", minimum: 0 },
          unread: { type: "integer", minimum: 0 }, observedAt: { type: "string", format: "date-time" },
        },
      },
      reviews: {
        type: "array", maxItems: 12, items: {
          type: "object", additionalProperties: false,
          required: ["id", "url", "subject", "category", "reason", "complete"],
          properties: {
            id: { type: "string" }, url: { type: "string", maxLength: 260 },
            subject: { type: "string", maxLength: 160 }, category: { enum: Array.from(workCategories) },
            reason: { type: "string", maxLength: 220 }, complete: { type: "boolean" },
          },
        },
      },
    },
  },
}];

async function siteServiceAuthenticated(request, env) {
  const value = request.headers.get("X-Work-Service");
  if (!value || value.length > 2048 || !env.WORK_SERVICE_DIGEST) return false;
  const body = new TextEncoder().encode(value);
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", body)),
    byte => byte.toString(16).padStart(2, "0")).join("");
  return matchesSecret(hash, env.WORK_SERVICE_DIGEST);
}

async function workContext(env) {
  const viewer = env.GMAIL_COUNTS_OWNER;
  const [rules, decisions, counts, runs] = await env.DB.batch([
    env.DB.prepare(`SELECT address, content, exceptions FROM sender_rules WHERE viewer = ? LIMIT 50`).bind(viewer),
    env.DB.prepare(`SELECT sample, value FROM demo_events WHERE viewer = ? AND kind = 'decision'
      ORDER BY at DESC LIMIT 25`).bind(viewer),
    env.DB.prepare(`SELECT inbox, inbox_unread AS inboxUnread, unread, observed_at AS observedAt,
      source FROM gmail_counts WHERE id = 1`),
    env.DB.prepare(`SELECT run_id AS runId, saved_at AS savedAt FROM work_pilot_runs`),
  ]);
  return { ruleDrafts: rules.results, simulatedDecisions: decisions.results, counts: counts.results[0] || null,
    runs: runs.results, approvedRules: [] };
}

function validatedReview(item) {
  if (!item || typeof item.id !== "string" || !/^[a-z0-9_-]{1,128}$/i.test(item.id)
      || typeof item.subject !== "string" || item.subject.length > 160 || !item.subject.trim()
      || typeof item.reason !== "string" || item.reason.length > 220 || !item.reason.trim()
      || !workCategories.has(item.category) || typeof item.complete !== "boolean") return null;
  if (!item.complete && item.category === "Publicidad potencialmente eliminable") return null;
  if (typeof item.url !== "string" || item.url.length > 260) return null;
  try {
    const url = new URL(item.url);
    if (url.origin !== "https://mail.google.com" || url.pathname !== "/mail/u/" || url.username || url.password
        || !/^#all\/[a-z0-9_-]{1,128}$/i.test(url.hash)) return null;
    return { id: item.id, subject: item.subject.trim(), url: url.href,
      reason: item.reason.trim(), category: item.category, complete: item.complete };
  } catch {
    return null;
  }
}

async function saveWorkResult(env, data, workOnly) {
  if (!data || ![WORK_RUN, OBSERVED_RUN].includes(data.runId)
      || (workOnly && data.runId !== WORK_RUN) || !Array.isArray(data.reviews)
      || data.reviews.length > 12
      || (data.runId === WORK_RUN ? !validCounts(data.counts) : data.counts != null)) return null;
  const reviews = data.reviews.map(validatedReview);
  if (reviews.some(item => !item) || new Set(reviews.map(item => item.id)).size !== reviews.length) return null;
  const at = new Date().toISOString();
  const statements = [];
  if (data.runId === WORK_RUN) {
    const { inbox, inboxUnread, unread, observedAt } = data.counts;
    statements.push(env.DB.prepare(`
      INSERT INTO gmail_counts (id, inbox, inbox_unread, unread, observed_at, source)
      SELECT 1, ?, ?, ?, ?, 'work'
      WHERE NOT EXISTS (SELECT 1 FROM work_pilot_runs WHERE run_id = ?)
      ON CONFLICT(id) DO UPDATE SET inbox = excluded.inbox, inbox_unread = excluded.inbox_unread,
        unread = excluded.unread, observed_at = excluded.observed_at, source = excluded.source
      WHERE excluded.observed_at > gmail_counts.observed_at
    `).bind(inbox, inboxUnread, unread, observedAt, data.runId));
  }
  for (const item of reviews) {
    statements.push(env.DB.prepare(`
      INSERT INTO work_pilot_reviews (message_id, title, url, category, reason, complete, run_id, saved_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM work_pilot_runs WHERE run_id = ?)
      ON CONFLICT(message_id) DO UPDATE SET title=excluded.title, url=excluded.url, category=excluded.category,
        reason=excluded.reason, complete=excluded.complete, run_id=excluded.run_id, saved_at=excluded.saved_at
    `).bind(item.id, item.subject, item.url, item.category, item.reason, Number(item.complete),
      data.runId, at, data.runId));
  }
  statements.push(env.DB.prepare(`
    INSERT INTO work_pilot_runs (run_id, saved_at, gmail_observed_at, inbox, inbox_unread, unread, review_count)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO NOTHING
  `).bind(data.runId, at, data.counts?.observedAt ?? null, data.counts?.inbox ?? null,
    data.counts?.inboxUnread ?? null, data.counts?.unread ?? null, reviews.length));
  const results = await env.DB.batch(statements);
  const saved = await env.DB.prepare(`SELECT run_id AS runId, saved_at AS savedAt,
    gmail_observed_at AS observedAt, review_count AS reviewCount
    FROM work_pilot_runs WHERE run_id = ?`).bind(data.runId).first();
  return { inserted: results.at(-1).meta.changes === 1, saved };
}


async function reconcileWorkResult(env, data) {
  const checks = data?.reviews;
  if (!Array.isArray(checks) || !checks.length || checks.length > 12) return null;
  const ids = new Set();
  for (const item of checks) {
    if (!item || typeof item.id !== "string" || !/^[a-z0-9_-]{1,128}$/i.test(item.id)
        || ids.has(item.id) || item.category !== "Pendiente de decisión"
        || typeof item.reason !== "string" || !item.reason.trim() || item.reason.length > 220) return null;
    ids.add(item.id);
  }
  const at = new Date().toISOString();
  const statements = checks.map(item => env.DB.prepare(`
    INSERT INTO work_pilot_reconciliations (message_id, category, reason, reviewed_at)
    SELECT message_id, ?, ?, ? FROM work_pilot_reviews WHERE message_id = ? AND run_id = ?
    ON CONFLICT(message_id) DO NOTHING
  `).bind(item.category, item.reason.trim(), at, item.id, WORK_RUN));
  const results = await env.DB.batch(statements);
  return { inserted: results.reduce((count, result) => count + result.meta.changes, 0) };
}

async function handleWorkPilot(request, env, url) {
  const viewer = request.headers.get("oai-authenticated-user-id");
  if (url.pathname === "/api/work-review") {
    if (!viewer || viewer !== env.GMAIL_COUNTS_OWNER) return json({ error: "Acceso restringido." }, 403);
    if (request.method !== "GET") return new Response(null, { status: 405, headers: PRIVATE_HEADERS });
    const { results } = await env.DB.prepare(`SELECT r.title, r.url,
      COALESCE(c.category, r.category) AS category, COALESCE(c.reason, r.reason) AS reason,
      r.complete, r.saved_at AS savedAt, c.message_id IS NOT NULL AS reconciled
      FROM work_pilot_reviews r LEFT JOIN work_pilot_reconciliations c ON c.message_id = r.message_id
      ORDER BY r.saved_at DESC, r.title LIMIT 25`).all();
    return json({ reviews: results });
  }
  if (viewer || !await siteServiceAuthenticated(request, env)) return json({ error: "Servicio no autorizado." }, 403);
  if (request.method === "GET") return json(await workContext(env));
  if (request.method !== "POST") return new Response(null, { status: 405, headers: PRIVATE_HEADERS });
  const input = await readJson(request, 14_000);
  const result = input?.runId === "p02-reconciliation"
    ? await reconcileWorkResult(env, input)
    : await saveWorkResult(env, input, false);
  return result ? json(result) : json({ error: "Resultado de prueba no válido." }, 400);
}

async function handleWorkMcp(request, env) {
  const viewer = request.headers.get("oai-authenticated-user-id");
  if (request.method !== "POST") return new Response(null, { status: 405, headers: PRIVATE_HEADERS });
  const input = await readJson(request, 310_000);
  const out = (value, error = false) => json({
    jsonrpc: "2.0", id: input?.id ?? null, [error ? "error" : "result"]: value,
  });
  if (input?.method === "server/discover") return out({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} } });
  if (input?.method === "initialize") return out({
    protocolVersion: input?.params?.protocolVersion ?? "2025-03-26",
    capabilities: { tools: {} }, serverInfo: { name: "gmail-private-pilot", version: "1.0.0" },
  });
  if (input?.method === "notifications/initialized") return new Response(null, { status: 202, headers: PRIVATE_HEADERS });
  if (input?.method === "tools/list") return out({ tools: workTools });
  if (input?.method !== "tools/call") return out({ code: -32601, message: "Method not found" }, true);
  if (!viewer || viewer !== env.GMAIL_COUNTS_OWNER) return json({ error: "Acceso restringido." }, 403);
  try {
    const { name, arguments: args } = input.params || {};
    const result = name === "read_phase4c_sync_context" ? await mailboxSyncContext(env) :
      name === "save_phase4c_sync" ? await mailboxSyncApply(env,args) :
      name === "read_phase4_simulation" ? await mailboxSimulation(env) :
      name === "read_phase4_body_queue" ? await mailboxBodyQueue(env) :
      name === "save_phase4_body" ? await mailboxBodyAnswer(env,args) :
      name === "read_phase3_rules" ? await phase3Rules(env.DB) :
      name === "read_phase3_decisions" ? await readPhase3Decisions(env) :
      name === "read_pilot_context" ? await workContext(env) :
      name === "save_pilot_result" ? await saveWorkResult(env, args, true) : null;
    return out(result ? { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result } :
      { isError: true, content: [{ type: "text", text: "Operación o datos no válidos." }] });
  } catch {
    return out({ isError: true, content: [{ type: "text", text: "No se pudo acceder a la base de la prueba." }] });
  }
}
