const SAMPLE_IDS = new Set(["benefit", "offer"]);
const DECISIONS = new Set(["keep", "pending", "trash"]);
const MAX_OPERATIONS = 50;
const LIMIT = 500;
const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};

function json(body, status = 200) {
  return Response.json(body, { status, headers: PRIVATE_HEADERS });
}

function validateOperation(input) {
  if (!input || typeof input !== "object" || typeof input.id !== "string"
      || !/^[a-zA-Z0-9_-]{1,80}$/.test(input.id)) {
    return null;
  }
  const at = input.at === undefined ? new Date().toISOString() : input.at;
  if (typeof at !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at)
      || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at) {
    return null;
  }

  if (input.kind === "decision" && SAMPLE_IDS.has(input.sample) && DECISIONS.has(input.value)) {
    return { id: input.id, kind: input.kind, sample: input.sample, value: input.value, at };
  }

  if (input.kind === "draft" && typeof input.value === "string"
      && input.value.trim() && input.value.length <= 700) {
    return { id: input.id, kind: input.kind, sample: null, value: input.value.trim(), at };
  }
  return null;
}

async function readState(db, viewer) {
  const queries = [
    db.prepare(`SELECT sample, value, at FROM demo_events
      WHERE viewer = ? AND kind = 'decision'
      ORDER BY at DESC, sequence DESC LIMIT ?`).bind(viewer, LIMIT),
    db.prepare(`SELECT value FROM demo_events
      WHERE viewer = ? AND kind = 'draft'
      ORDER BY at DESC, sequence DESC LIMIT ?`).bind(viewer, LIMIT),
    ...Array.from(SAMPLE_IDS, sample => db.prepare(`SELECT sample, value FROM demo_events
      WHERE viewer = ? AND kind = 'decision' AND sample = ?
      ORDER BY at DESC, sequence DESC LIMIT 1`).bind(viewer, sample)),
  ];
  const [records, drafts, ...latest] = await db.batch(queries);
  return {
    records: records.results.reverse().map(({ sample, value, at }) => ({ id: sample, decision: value, at })),
    drafts: drafts.results.reverse().map(({ value }) => value),
    latest: Object.fromEntries(latest.flatMap(result => result.results.map(row => [row.sample, row.value]))),
  };
}

async function readJson(request, maxBytes) {
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let size = 0;
  let body = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
    return JSON.parse(body);
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function handleDemo(request, env, url) {
  const viewer = request.headers.get("oai-authenticated-user-id");
  if (!viewer) return json({ error: "Inicia sesión con ChatGPT." }, 401);
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response(null, { status: 405, headers: { ...PRIVATE_HEADERS, Allow: "GET, POST" } });
  }

  if (request.method === "POST" && request.headers.get("Origin") !== url.origin) {
    return json({ error: "La solicitud debe proceder del panel." }, 403);
  }
  if (!env.DB) return json({ error: "La base alojada todavía no está disponible." }, 503);

  try {
    if (request.method === "POST") {
      const input = await readJson(request, 64_000);
      const operations = input?.operations;
      if (!Array.isArray(operations) || !operations.length || operations.length > MAX_OPERATIONS) {
        return json({ error: "Los datos de la simulación no son válidos." }, 400);
      }
      const validated = operations.map(validateOperation);
      if (!validated.every(Boolean)) return json({ error: "Los datos de la simulación no son válidos." }, 400);
      const inserts = validated.map(({ id, kind, sample, value, at }) => env.DB.prepare(`
        INSERT INTO demo_events (viewer, operation_id, kind, sample, value, at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(viewer, operation_id) DO NOTHING
      `).bind(viewer, id, kind, sample, value, at));
      await env.DB.batch(inserts);
    }
    return json(await readState(env.DB, viewer));
  } catch (error) {
    console.error("Demo storage request failed", error instanceof Error ? error.name : "UnknownError");
    return json({ error: "No se pudo consultar la base alojada." }, 503);
  }
}

async function matchesSecret(provided, expected) {
  if (!provided || !expected || provided.length !== expected.length) return false;
  const encode = new TextEncoder();
  const digests = await Promise.all([provided, expected].map(value =>
    crypto.subtle.digest("SHA-256", encode.encode(value))));
  const [left, right] = digests.map(value => new Uint8Array(value));
  let mismatch = 0;
  for (let index = 0; index < left.length; index++) mismatch |= left[index] ^ right[index];
  return mismatch === 0;
}

function validCounts(value) {
  if (!value || typeof value !== "object" || typeof value.observedAt !== "string") return false;
  const observedAt = Date.parse(value.observedAt);
  return Number.isFinite(observedAt) && new Date(observedAt).toISOString() === value.observedAt
    && observedAt <= Date.now() + 60_000 && observedAt >= Date.now() - 600_000
    && [value.inbox, value.inboxUnread, value.unread].every(count =>
      Number.isSafeInteger(count) && count >= 0 && count <= 100_000_000)
    && value.inboxUnread <= value.inbox && value.inboxUnread <= value.unread;
}

function prepareCountsUpdate(db, counts, source) {
  const { inbox, inboxUnread, unread, observedAt } = counts;
  return db.prepare(`
    INSERT INTO gmail_counts (id, inbox, inbox_unread, unread, observed_at, source) VALUES (1, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET inbox = excluded.inbox, inbox_unread = excluded.inbox_unread,
      unread = excluded.unread, observed_at = excluded.observed_at, source = excluded.source
    WHERE excluded.observed_at > gmail_counts.observed_at
  `).bind(inbox, inboxUnread, unread, observedAt, source);
}

async function handleGmailCounts(request, env, url) {
  const viewer = request.headers.get("oai-authenticated-user-id");
  if (request.method === "GET") {
    if (!viewer) return json({ error: "Inicia sesión con ChatGPT." }, 401);
    if (viewer !== env.GMAIL_COUNTS_OWNER) return json({ error: "Acceso restringido al titular." }, 403);
    try {
      const row = await env.DB.prepare(`SELECT inbox, inbox_unread AS inboxUnread, unread,
        observed_at AS observedAt, source, priority_payload AS priorityPayload,
        priority_at AS priorityAt FROM gmail_counts WHERE id = 1`).first();
      const { priorityPayload, priorityAt, ...counts } = row || {};
      const priority = priorityAt ? { ...JSON.parse(priorityPayload), observedAt: priorityAt } : null;
      return json({ counts: row ? counts : null, priority, directAvailable: !!gmailSettings(env, url) });
    } catch (error) {
      console.error("Could not read Gmail counts", error instanceof Error ? error.name : "UnknownError");
      return json({ error: "No se pudieron consultar los contadores." }, 503);
    }
  }
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { ...PRIVATE_HEADERS, Allow: "GET, POST" } });
  }
  if (viewer || !await matchesSecret(request.headers.get("X-Gmail-Sync-Token"), env.GMAIL_SYNC_TOKEN)) {
    return json({ error: "Actualización no autorizada." }, 403);
  }
  const counts = await readJson(request, 2048);
  if (!validCounts(counts)) return json({ error: "Los contadores enviados no son válidos." }, 400);

  try {
    const result = await prepareCountsUpdate(env.DB, counts, "chatgpt").run();
    return json({ updated: result.meta.changes === 1 });
  } catch (error) {
    console.error("Could not store Gmail counts", error instanceof Error ? error.name : "UnknownError");
    return json({ error: "No se pudo guardar la consulta." }, 503);
  }
}

async function handleSenderHistory(request, env, url) {
  const viewer = request.headers.get("oai-authenticated-user-id");
  if (!viewer) return json({ error: "Inicia sesión con ChatGPT." }, 401);
  if (viewer !== env.GMAIL_COUNTS_OWNER) return json({ error: "Acceso restringido al titular." }, 403);
  if (request.method !== "GET") {
    return new Response(null, { status: 405, headers: { ...PRIVATE_HEADERS, Allow: "GET" } });
  }
  const day = url.searchParams.get("date");
  if (day && !/^\d{4}-\d\d-\d\d$/.test(day)) return json({ error: "Fecha no válida." }, 400);

  try {
    const query = env.DB.prepare(`
      SELECT address, COUNT(*) AS total, MAX(trashed_at) AS lastAt
      FROM automatic_trash_events WHERE viewer = ? ${day ? "AND trashed_on = ?" : ""}
      GROUP BY address ORDER BY lastAt DESC, address LIMIT 100
    `);
    const { results } = await (day ? query.bind(viewer, day) : query.bind(viewer)).all();
    return json({ senders: results });
  } catch {
    return json({ error: "No se pudo consultar el historial por remitente." }, 503);
  }
}

export function createWorker(assets) {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      if (["/api/notification-preferences","/api/push-device","/api/push-owner-test","/api/push-dispatch"].includes(url.pathname)) {
        try { return await handleNotificationPreferences(request,env,url); }
        catch { return json({error:"No se pudieron consultar los avisos."},503); }
      }
      if (url.pathname.startsWith("/api/mailbox/")) return handleMailbox(request, env, url);
      if (url.pathname === "/api/push" || url.pathname === "/api/push-test" || url.pathname === "/api/push-phase4") return handleSitePush(request, env, url);
      if (url.pathname.startsWith("/api/phase3-")) return handlePhase3(request, env, url);
      if (url.pathname === "/mcp") return handleWorkMcp(request, env);
      if (url.pathname === "/api/work-pilot" || url.pathname === "/api/work-review") {
        return handleWorkPilot(request, env, url);
      }
      if (url.pathname === "/api/demo") return handleDemo(request, env, url);
      if (url.pathname === "/api/sender-rules") return handleSenderRules(request, env, url);
      if (url.pathname === "/api/sender-history") return handleSenderHistory(request, env, url);
      if (url.pathname === "/api/gmail-counts") return handleGmailCounts(request, env, url);
      if (url.pathname.startsWith("/api/gmail/direct/")) return handleGmailDirect(request,env,url);
      if (url.pathname === GMAIL_CALLBACK && directCookieValue(request)) return directCallback(request,env,url);
      if (url.pathname === "/gmail/authorize" || url.pathname === GMAIL_CALLBACK) {
        return handleGmailOAuth(request, env, url);
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(null, { status: 405, headers: { ...PRIVATE_HEADERS, Allow: "GET, HEAD" } });
      }
      const asset = Object.hasOwn(assets, url.pathname) ? assets[url.pathname] : null;
      if (!asset) return new Response("Página no encontrada", { status: 404, headers: PRIVATE_HEADERS });
      const body = asset.binary ? Uint8Array.from(atob(asset.body), c => c.charCodeAt(0)) : asset.body;
      return new Response(request.method === "HEAD" ? null : body, {
        headers: {
          ...PRIVATE_HEADERS,
          "Content-Type": asset.type,
          ...(url.pathname === "/sw.js" ? { "Service-Worker-Allowed": "/" } : {}),
          "Content-Security-Policy": "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'",
        },
      });
    },
  };
}
