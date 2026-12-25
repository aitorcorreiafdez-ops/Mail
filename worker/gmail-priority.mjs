const priorityGmailRoot = "https://gmail.googleapis.com/gmail/v1/users/me";
const priorityGmailId = /^[A-Za-z0-9_-]{1,128}$/;
const priorityGmailLimit = 12;
const priorityGmailBodyLimit = 80_000;
const priorityGmailHour = 3_600_000;

function priorityGmailText(data, mimeType) {
  const bytes = Uint8Array.from(
    atob(data.replace(/-/g, "+").replace(/_/g, "/")),
    character => character.charCodeAt(0),
  );
  const text = new TextDecoder().decode(bytes);
  if (mimeType === "text/plain") return text;
  const entities = { amp: "&", lt: "<", gt: ">", nbsp: " ", quot: '"', apos: "'",
    aacute: "á", eacute: "é", iacute: "í", oacute: "ó", uacute: "ú", ntilde: "ñ" };
  return text
    .replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, key) => {
      const name = key.toLowerCase();
      if (!name.startsWith("#")) return Object.hasOwn(entities, name) ? entities[name] : " ";
      const code = name.startsWith("#x") ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    });
}

function priorityGmailBody(payload) {
  const parts = [payload];
  const texts = [];
  let remaining = priorityGmailBodyLimit;
  let incomplete = false;
  while (parts.length) {
    const part = parts.pop();
    if (!part || part.filename) continue;
    const mimeType = (part.mimeType ?? "").toLowerCase();
    if (mimeType.startsWith("multipart/") && Array.isArray(part.parts)) {
      for (const child of part.parts) parts.push(child);
    }
    if (mimeType !== "text/plain" && mimeType !== "text/html") continue;
    const data = part.body?.data;
    if (typeof data === "string" && data && data.length <= remaining) {
      try {
        texts.push(priorityGmailText(data, mimeType));
        remaining -= data.length;
      } catch {
        incomplete = true;
      }
    } else if (part.body?.attachmentId || data) {
      incomplete = true;
    }
  }
  return { text: texts.join("\n"), incomplete };
}

function priorityGmailReason(body, timestamp, now) {
  const text = body.replace(/https?:\/\/\S+/gi, " ").normalize("NFD")
    .replace(/\p{Mark}/gu, "").toLowerCase().replace(/\s+/g, " ");
  const securityEvent = /\b(?:actividad|inicio de sesion|acceso|sign-in|sign in|login|activity|access)\b.{0,40}\b(?:inusual|sospechos[oa]|no reconocid[oa]|unusual|suspicious|unrecognized|unauthori[sz]ed)\b|\b(?:unusual|suspicious|unrecognized|unauthori[sz]ed)\b.{0,25}\b(?:sign-in|sign in|login|activity|access)\b/g;
  for (const match of text.matchAll(securityEvent)) {
    const context = text.slice(Math.max(0, match.index - 95), match.index + match[0].length + 95);
    if (/\b(?:detectamos|hemos detectado|se ha detectado|bloqueamos|se ha bloqueado|we detected|we noticed|we blocked|detected|was blocked)\b/.test(context)
      && /\b(?:tu cuenta|su cuenta|your account)\b/.test(context)) {
      return "Posible alerta de seguridad de una cuenta";
    }
  }

  const age = now - timestamp;
  if (age < 0) return null;
  const deadline = /\b(?:en (?:las )?(?:proximas )?|dentro de |within (?:the next )?)([1-9]\d?) (horas?|hours?|dias?|days?)\b|\b(?:antes de|a mas tardar|no later than|by) (hoy|manana|today|tomorrow)\b/g;
  for (const match of text.matchAll(deadline)) {
    const context = text.slice(Math.max(0, match.index - 115), match.index + match[0].length + 70);
    if (!/\b(?:debes|debera[sn]?|necesitas|se requiere|accion requerida|must|required|action required|need to)\b/.test(context)) continue;
    if (/\b(?:oferta|descuento|promocion|cupon|rebajas|discount|sale|promo(?:tion)?|coupon)\b/.test(context)) continue;
    const hours = match[1]
      ? Number(match[1]) * (match[2].startsWith("d") ? 24 : 1)
      : /^(?:hoy|today)$/.test(match[3]) ? 24 : 48;
    if (hours <= 72 && age < hours * priorityGmailHour) return "Posible acción requerida con plazo próximo";
  }
  return null;
}

async function priorityGmailGet(accessToken, path, params, signal) {
  const url = new URL(priorityGmailRoot + path);
  url.search = new URLSearchParams(params).toString();
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      redirect: "error",
      signal,
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

export async function findPriorityMail(accessToken, mailbox, { signal = AbortSignal.timeout(7000) } = {}) {
  if (!accessToken || typeof mailbox !== "string" || !/^[^\s@]+@[^\s@]+$/.test(mailbox)) return null;
  const list = await priorityGmailGet(accessToken, "/messages", {
    q: "in:inbox is:unread newer_than:7d",
    maxResults: priorityGmailLimit,
    fields: "messages/id,nextPageToken",
  }, signal);
  if (!list || (list.messages !== undefined && !Array.isArray(list.messages))) return null;
  const listed = list.messages || [];
  const ids = [...new Set(listed.map(item => item?.id)
    .filter(id => typeof id === "string" && priorityGmailId.test(id)))].slice(0, priorityGmailLimit);
  let limited = Boolean(list.nextPageToken || ids.length < listed.length);
  let received = 0;
  let scanned = 0;
  const messages = [];
  const threads = new Set();
  const now = Date.now();
  for (let i = 0; i < ids.length; i += 4) {
    const replies = await Promise.all(ids.slice(i, i + 4).map(id =>
      priorityGmailGet(accessToken, `/messages/${id}`, {
        format: "full",
        fields: "threadId,internalDate,payload",
      }, signal),
    ));
    for (const reply of replies) {
      if (reply) received++;
      const threadId = reply?.threadId;
      const timestamp = Number(reply?.internalDate);
      if (typeof threadId !== "string" || !priorityGmailId.test(threadId)
          || !Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp > now) {
        limited = true;
        continue;
      }
      const { text, incomplete } = priorityGmailBody(reply.payload);
      if (incomplete || !text.trim()) limited = true;
      if (!text.trim()) continue;
      scanned++;
      const reason = priorityGmailReason(text, timestamp, now);
      if (!reason || threads.has(threadId)) continue;
      threads.add(threadId);
      const headers = Array.isArray(reply.payload?.headers) ? reply.payload.headers : [];
      const value = headers.find(header => header?.name?.toLowerCase() === "subject")?.value;
      const subject = typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 200) : "";
      const url = new URL("https://mail.google.com/mail/u/");
      url.searchParams.set("authuser", mailbox);
      url.hash = `all/${threadId}`;
      messages.push({ subject: subject || "(Sin asunto)", threadId, reason, timestamp, url: url.href });
    }
  }
  if (ids.length && !received) return null;
  return { messages, scanned, limited };
}
