const GMAIL_READONLY = "https://www.googleapis.com/auth/gmail.readonly";
const GMAIL_CALLBACK = "/gmail/oauth/callback";
const QUERY_COOKIE = "__Host-GmailQuery";
const QUERY_LIFETIME = 10 * 60 * 1000;
const oauthText = new TextEncoder();

function gmailSettings(env, url) {
  const { GMAIL_OAUTH_CLIENT_ID: clientId, GMAIL_OAUTH_CLIENT_SECRET: secret,
    GMAIL_OAUTH_ACCOUNT: account, GMAIL_OAUTH_REDIRECT_URI: redirect } = env;
  if (![clientId, secret, account, redirect].every(value => typeof value === "string" && value.trim())) return null;
  try {
    const parsed = new URL(redirect);
    if (parsed.protocol !== "https:" || parsed.origin !== url.origin
        || parsed.href !== parsed.origin + GMAIL_CALLBACK) return null;
  } catch {
    return null;
  }
  return { clientId, secret, account: account.trim().toLowerCase(), redirect };
}

function oauthBase64(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function oauthBytes(value) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
}

function randomOauthValue(size = 32) {
  return oauthBase64(crypto.getRandomValues(new Uint8Array(size)));
}

async function cookieKey(secret) {
  const material = await crypto.subtle.digest("SHA-256", oauthText.encode("sites-gmail-cookie-v1\n" + secret));
  return crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function sealOauth(value, secret) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv },
    await cookieKey(secret), oauthText.encode(JSON.stringify(value)));
  return oauthBase64(iv) + "." + oauthBase64(new Uint8Array(encrypted));
}

async function openOauth(encoded, secret) {
  if (!encoded || encoded.length > 2048 || !/^[\w-]+\.[\w-]+$/.test(encoded)) return null;
  try {
    const [iv, data] = encoded.split(".").map(oauthBytes);
    const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await cookieKey(secret), data);
    return JSON.parse(new TextDecoder().decode(decrypted));
  } catch {
    return null;
  }
}

function oauthCookie(value, maxAge) {
  return QUERY_COOKIE + "=" + value + "; Path=/; Max-Age=" + maxAge + "; Secure; HttpOnly; SameSite=Lax";
}

function oauthRedirect(target, cookie) {
  return new Response(null, { status: 303, headers: {
    ...PRIVATE_HEADERS, "Location": target, "Set-Cookie": cookie, "Referrer-Policy": "no-referrer",
  } });
}

async function googleJson(url, init = {}) {
  const response = await fetch(url, {
    ...init, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8500),
  });
  if (!response.ok) throw new Error("Google read failed");
  return response.json();
}

async function handleGmailOAuth(request, env, url) {
  const viewer = request.headers.get("oai-authenticated-user-id");
  if (!viewer) return json({ error: "Inicia sesión con ChatGPT." }, 401);
  if (viewer !== env.GMAIL_COUNTS_OWNER) return json({ error: "Acceso restringido al titular." }, 403);
  if (request.method !== "GET") {
    return new Response(null, { status: 405, headers: { ...PRIVATE_HEADERS, Allow: "GET" } });
  }
  const end = status => oauthRedirect("/?gmail=" + status, oauthCookie("", 0));
  const settings = gmailSettings(env, url);
  if (!settings) return end("unavailable");

  if (url.pathname === "/gmail/authorize") {
    const state = randomOauthValue();
    const verifier = randomOauthValue(48);
    const challenge = await crypto.subtle.digest("SHA-256", oauthText.encode(verifier));
    const destination = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    destination.search = new URLSearchParams({
      response_type: "code", client_id: settings.clientId, redirect_uri: settings.redirect,
      scope: GMAIL_READONLY, access_type: "online", login_hint: settings.account, state,
      code_challenge: oauthBase64(new Uint8Array(challenge)), code_challenge_method: "S256",
    }).toString();
    const sealed = await sealOauth({ state, verifier, viewer, started: Date.now() }, settings.secret);
    return oauthRedirect(destination.href, oauthCookie(sealed, QUERY_LIFETIME / 1000));
  }

  const cookie = request.headers.get("Cookie")?.split(";").map(value => value.trim())
    .find(value => value.startsWith(QUERY_COOKIE + "="));
  const saved = await openOauth(cookie?.slice(QUERY_COOKIE.length + 1), settings.secret);
  const age = Date.now() - (saved?.started ?? 0);
  if (!saved || !Number.isFinite(age) || age < 0 || age > QUERY_LIFETIME || saved.viewer !== viewer
      || !saved.state || saved.state !== url.searchParams.get("state")) return end("retry");
  if (url.searchParams.has("error")) return end("denied");
  const code = url.searchParams.get("code");
  if (!code || code.length > 4096) return end("retry");

  try {
    const token = await googleJson("https://oauth2.googleapis.com/token", {
      method: "POST", body: new URLSearchParams({
        code, client_id: settings.clientId, client_secret: settings.secret, redirect_uri: settings.redirect,
        code_verifier: saved.verifier, grant_type: "authorization_code",
      }),
    });
    if (typeof token.access_token !== "string" || typeof token.scope !== "string"
        || token.scope.trim() !== GMAIL_READONLY || token.token_type?.toLowerCase() !== "bearer") return end("denied");
    const gmail = path => googleJson("https://gmail.googleapis.com/gmail/v1/users/me/" + path, {
      headers: { Authorization: "Bearer " + token.access_token },
    });
    const profile = await gmail("profile?fields=emailAddress");
    if (profile.emailAddress?.toLowerCase() !== settings.account) return end("account");

    const [inbox, unread, priority] = await Promise.all([
      gmail("labels/INBOX?fields=messagesTotal,messagesUnread"),
      gmail("labels/UNREAD?fields=messagesTotal"),
      findPriorityMail(token.access_token, settings.account).catch(() => null),
    ]);
    const counts = {
      inbox: inbox.messagesTotal, inboxUnread: inbox.messagesUnread, unread: unread.messagesTotal,
      observedAt: new Date().toISOString(),
    };
    if (!validCounts(counts)) return end("failed");
    const updates = [prepareCountsUpdate(env.DB, counts, "gmail")];
    if (priority) {
      updates.push(env.DB.prepare(`UPDATE gmail_counts SET priority_payload = ?, priority_at = ?
        WHERE id = 1 AND (priority_at IS NULL OR priority_at < ?)`)
        .bind(JSON.stringify(priority), counts.observedAt, counts.observedAt));
    }
    await env.DB.batch(updates);
    return end(priority ? "updated" : "partial");
  } catch (error) {
    console.error("Direct Gmail query failed", error instanceof Error ? error.name : "UnknownError");
    return end("failed");
  }
}
