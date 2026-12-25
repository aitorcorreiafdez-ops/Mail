const pushEventId = "phase3-control-retry";
const pushTitle = "Aviso urgente simulado";
const pushNoticePath = "/?aviso=prueba03";

function applePushSubscription(value) {
  if (!value || typeof value.endpoint !== "string" || value.endpoint.length > 1500
      || !/^[a-z0-9_-]{87}$/i.test(value.keys?.p256dh ?? "")
      || !/^[a-z0-9_-]{22}$/i.test(value.keys?.auth ?? "")) return null;
  try {
    const url = new URL(value.endpoint);
    if (url.protocol !== "https:" || !/^[a-z0-9-]+\.push\.apple\.com$/i.test(url.hostname)
      || url.port || url.username || url.password || url.hash) return null;
    return { endpoint: url.href, keys: { p256dh: value.keys.p256dh, auth: value.keys.auth }, expirationTime: null };
  } catch {
    return null;
  }
}

async function sitePushId(endpoint) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint)));
  return Array.from(digest, x => x.toString(16).padStart(2, "0")).join("");
}

async function dispatchTestPush(env, url, record, notice = {
  id: pushEventId, path: pushNoticePath, body: "Prueba 03 del asistente. Toca para abrir el aviso.",
}) {
  const subscription = applePushSubscription(JSON.parse(record.subscription));
  if (!subscription) return { state: "invalid" };
  const claim = await env.DB.prepare(`
    INSERT INTO site_push_delivery (event_id, subscription_id, status, at)
    VALUES (?, ?, 'sending', ?) ON CONFLICT(event_id, subscription_id) DO NOTHING
  `).bind(notice.id, record.id, new Date().toISOString()).run();
  if (!claim.meta.changes) return { state: "already_requested" };

  let status = "unknown";
  let httpStatus = null;
  try {
    const data = {
      web_push: 8030,
      notification: {
        title: notice.title || pushTitle, body: notice.body, lang: "es",
        ...(Number.isInteger(notice.badge) && {app_badge:String(notice.badge)}),
        navigate: new URL(notice.path, url.origin).href, tag: notice.id,
      },
    };
    const payload = await buildPushPayload({
      data, options: { ttl:notice.ttl||1200, topic:notice.id.length<=32?notice.id:notice.id.slice(-32), urgency:notice.urgency||"normal" },
    }, subscription, { subject: url.origin, publicKey: env.SITE_PUSH_PUBLIC, privateKey: env.SITE_PUSH_PRIVATE });
    const response = await fetch(subscription.endpoint, { ...payload, method: "POST", redirect: "manual",
      signal: AbortSignal.timeout(8000) });
    httpStatus = response.status;
    status = response.ok ? "accepted" : "rejected";
    if (httpStatus === 404 || httpStatus === 410) {
      await env.DB.prepare("DELETE FROM site_push_subscriptions WHERE id=?").bind(record.id).run();
    }
  } catch (error) {
    console.error("Independent push test failed", error instanceof Error ? error.name : "Unknown");
  }
  await env.DB.prepare("UPDATE site_push_delivery SET status=?, http_status=? WHERE event_id=? AND subscription_id=?")
    .bind(status, httpStatus, notice.id, record.id).run();
  return { state: status, httpStatus };
}

async function handleSitePush(request, env, url) {
  if (!env.SITE_PUSH_PUBLIC || !env.SITE_PUSH_PRIVATE) return json({ error: "Web Push no configurado." }, 503);
  try {
    if (["/api/push-test","/api/push-phase4"].includes(url.pathname)) {
      const supportedOperator = url.pathname === "/api/push-phase4" && await mailboxOperatorAuthenticated(request,env);
      if (request.headers.get("oai-authenticated-user-id") || !(supportedOperator||await siteServiceAuthenticated(request, env))) {
        return json({ error: "Prueba restringida." }, 403);
      }
      const row = await env.DB.prepare("SELECT id, subscription FROM site_push_subscriptions ORDER BY created_at DESC LIMIT 1").first();
      if (request.method === "GET") return json({ subscribed: !!row });
      if (request.method !== "POST") return json({ error: "Método no disponible." }, 405);
      if (!row) return json({ state: "awaiting_subscription" }, 409);
      if (url.pathname === "/api/push-phase4") {
        const { messageId } = await readJson(request,2000) || {};
        const catalog = await mailboxCurrent(env.DB);
        if (typeof messageId !== "string" || !mailboxId.test(messageId) || !catalog ||
            (await mailboxByIds(env.DB,[messageId],catalog.snapshot)).length!==1) {
          return json({ error:"Mensaje de prueba no disponible." },400);
        }
        return json(await dispatchTestPush(env,url,row,{
          id:"phase4-mail-control",path:"/?aviso=prueba04&correo="+encodeURIComponent(messageId),
          body:"Prueba 04 del asistente. Toca para abrir la ficha.",
        }));
      }
      return json(await dispatchTestPush(env, url, row));
    }

    if (!phase3Owner(request, env)) return json({ error: "Acceso restringido." }, 403);
    if (request.method === "GET") return json({ publicKey: env.SITE_PUSH_PUBLIC });
    if (request.headers.get("Origin") !== url.origin) return json({ error: "Acceso restringido." }, 403);
    if (request.method !== "POST" && request.method !== "DELETE") return json({ error: "Método no disponible." }, 405);
    const data = await readJson(request, 4096);
    const id = data?.id;
    if (request.method === "DELETE") {
      if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) return json({ error: "Suscripción no válida." }, 400);
      await env.DB.prepare("DELETE FROM site_push_subscriptions WHERE id=?").bind(id).run();
      return json({ active: false });
    }
    const subscription = applePushSubscription(data?.subscription);
    if (!subscription) return json({ error: "Para esta prueba se necesita una suscripción de Apple Push." }, 400);
    const subscriptionId = await sitePushId(subscription.endpoint);
    await env.DB.prepare(`INSERT INTO site_push_subscriptions (id, subscription, created_at) VALUES (?,?,?)
      ON CONFLICT(id) DO UPDATE SET subscription=excluded.subscription`)
      .bind(subscriptionId, JSON.stringify(subscription), new Date().toISOString()).run();
    return json({ active: true, id: subscriptionId });
  } catch (error) {
    console.error("Independent push request failed", error instanceof Error ? error.name : "Unknown");
    return json({ error: "No se pudo registrar la suscripción." }, 503);
  }
}
