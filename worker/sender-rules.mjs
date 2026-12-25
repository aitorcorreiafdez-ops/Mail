const SENDER_RULE_CONTENT_MAX = 700;
const SENDER_RULE_EXCEPTIONS_MAX = 700;
const SENDER_RULE_LOCAL_PART = /^[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+)*$/;
const SENDER_RULE_DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function normalizeSenderRuleAddress(input) {
  if (typeof input !== "string") return null;
  const address = input.trim();
  if (address.length > 254 || !/^[\x21-\x7e]+$/.test(address)) return null;
  const parts = address.toLowerCase().split("@");
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  const labels = domain.split(".");
  if (local.length > 64 || !SENDER_RULE_LOCAL_PART.test(local)
      || labels.length < 2 || !labels.every(label => SENDER_RULE_DNS_LABEL.test(label))
      || !/[a-z]/.test(labels.at(-1))) return null;
  return parts.join("@");
}

export async function handleSenderRules(request, env, url) {
  const viewer = request.headers.get("oai-authenticated-user-id");
  if (!viewer) return json({ error: "Inicia sesión con ChatGPT." }, 401);
  if (viewer !== env.GMAIL_COUNTS_OWNER) return json({ error: "Acceso restringido al titular." }, 403);
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response(null, { status: 405, headers: { ...PRIVATE_HEADERS, Allow: "GET, POST" } });
  }
  const writing = request.method === "POST";
  if (writing && request.headers.get("Origin") !== url.origin) {
    return json({ error: "La solicitud debe proceder del panel." }, 403);
  }
  if (!env.DB) return json({ error: "La base alojada todavía no está disponible." }, 503);

  try {
    const read = env.DB.prepare(`
      SELECT address, content, exceptions, updated_at AS updatedAt FROM sender_rules
      WHERE viewer = ? ORDER BY address
    `).bind(viewer);
    if (!writing) return json({ rules: (await read.all()).results });

    const input = await readJson(request, 4096);
    const address = normalizeSenderRuleAddress(input?.address);
    const content = typeof input?.content === "string" ? input.content.trim() : "";
    const exceptions = typeof input?.exceptions === "string" ? input.exceptions.trim() : null;
    if (!address || !content || content.length > SENDER_RULE_CONTENT_MAX
        || exceptions === null || exceptions.length > SENDER_RULE_EXCEPTIONS_MAX) {
      return json({ error: "Escribe una dirección válida y el contenido que quieres revisar." }, 400);
    }
    const upsert = env.DB.prepare(`
      INSERT INTO sender_rules (viewer, address, content, exceptions, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(viewer, address) DO UPDATE SET
        content = excluded.content, exceptions = excluded.exceptions, updated_at = excluded.updated_at
    `).bind(viewer, address, content, exceptions, new Date().toISOString());
    const [, saved] = await env.DB.batch([upsert, read]);
    return json({ rules: saved.results });
  } catch {
    return json({ error: "No se pudieron consultar o guardar los borradores." }, 503);
  }
}
