const directCookieName = "__Host-GmailDirect";
const directRoot = "https://gmail.googleapis.com/gmail/v1/users/me/";
const googleTokenEndpoint = "https://oauth2.googleapis.com/token";
const directRefreshes = new Map();

class DirectGmailError extends Error {
  constructor(status, code) { super(code); this.status=status; this.code=code; }
}

function directReady(env) {
  return typeof env.GMAIL_VAULT_KEY==="string" && /^[a-f0-9]{64}$/i.test(env.GMAIL_VAULT_KEY);
}

async function directCrypt(env, purpose, value, open=false) {
  const material=Uint8Array.from(env.GMAIL_VAULT_KEY.match(/../g), byte=>parseInt(byte,16));
  const key=await crypto.subtle.importKey("raw",material,"AES-GCM",false,[open?"decrypt":"encrypt"]);
  const additionalData=new TextEncoder().encode("gmail-direct:"+env.GMAIL_COUNTS_OWNER+":"+purpose);
  if(open) {
    const [nonce,cipher]=value.split(".").map(mailboxUnb64);
    const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:nonce,additionalData},key,cipher);
    return JSON.parse(new TextDecoder().decode(plain));
  }
  const nonce=crypto.getRandomValues(new Uint8Array(12));
  const cipher=await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,additionalData},key,new TextEncoder().encode(JSON.stringify(value)));
  return mailboxB64(nonce)+"."+mailboxB64(new Uint8Array(cipher));
}

function directRedirect(env,url) {
  const configured=env.GMAIL_DIRECT_REDIRECT;
  if(configured && configured!==url.origin+GMAIL_CALLBACK) return null;
  return configured||url.origin+GMAIL_CALLBACK;
}

function directCookie(value="",age=0) {
  return directCookieName+"="+value+"; Path=/; Max-Age="+age+"; Secure; HttpOnly; SameSite=Lax";
}

function directCookieValue(request) {
  return request.headers.get("Cookie")?.split(";").map(value=>value.trim())
    .find(value=>value.startsWith(directCookieName+"="))?.slice(directCookieName.length+1);
}

async function directConnection(env) {
  return env.DB.prepare("SELECT generation,configuration,tokens FROM gmail_direct_connection WHERE owner=?")
    .bind(env.GMAIL_COUNTS_OWNER).first();
}

async function directGoogle(url,parameters={}) {
  const result=await fetch(url,{...parameters,redirect:"error",cache:"no-store",signal:AbortSignal.timeout(8500)});
  if(result.ok) return result.json();
  let code="provider_error";
  if(url===googleTokenEndpoint) {
    const errored=await result.json().catch(()=>({}));
    if(errored.error==="invalid_grant") code="invalid_grant";
  }
  throw new DirectGmailError(result.status,code);
}

function directGoogleOptions(token) {
  return {headers:{Authorization:"Bearer "+token}};
}

function directAcceptTokens(response,original) {
  const scope=response.scope??original?.scope;
  if(scope?.trim()!==GMAIL_READONLY || typeof response.access_token!=="string"||
     response.token_type?.toLowerCase()!=="bearer"||typeof response.expires_in!=="number"||
     response.expires_in<=0||typeof (response.refresh_token??original?.refresh)!=="string") {
    throw new DirectGmailError(403,"scope_or_offline");
  }
  return {access:response.access_token,refresh:response.refresh_token??original.refresh,scope,
    expiresAt:Date.now()+response.expires_in*1000};
}

async function directStoreConfig(env,input) {
  const account=mailboxString(input?.account,254).toLowerCase();
  const clientId=mailboxString(input?.clientId,320);
  const secret=mailboxString(input?.secret,500);
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account)||!/^[-\w]+\.apps\.googleusercontent\.com$/.test(clientId)||
     !/^[-\w]+$/.test(secret)||secret.length<12) return json({error:"Revisa la cuenta, el ID de cliente y el secreto de Google."},400);
  const current=await directConnection(env);
  if(current?.tokens) return json({error:"Desconecta Gmail antes de cambiar el cliente."},409);
  const catalog=await mailboxCurrent(env.DB);
  const previous=catalog?await env.DB.prepare("SELECT url FROM mailbox_index WHERE snapshot=? LIMIT 1").bind(catalog.snapshot).first():null;
  const indexed=previous?new URL(previous.url).searchParams.get("authuser"):null;
  if(indexed?.includes("@")&&indexed.toLowerCase()!==account) {
    return json({error:"La cuenta debe coincidir con la del buzón privado ya indexado."},409);
  }
  const configuration=await directCrypt(env,"configuration",{account,clientId,secret});
  const result=await env.DB.prepare(`INSERT INTO gmail_direct_connection(owner,generation,configuration,tokens)
    VALUES(?,?,?,NULL) ON CONFLICT(owner) DO UPDATE SET generation=excluded.generation,configuration=excluded.configuration
    WHERE gmail_direct_connection.tokens IS NULL`).bind(env.GMAIL_COUNTS_OWNER,crypto.randomUUID(),configuration).run();
  return result.meta.changes?json({configured:true,connected:false}):json({error:"La conexión cambió. Vuelve a abrir Ajustes."},409);
}

async function directStart(request,env,url) {
  const row=await directConnection(env);
  const redirect=directRedirect(env,url);
  if(!row||row.tokens||!redirect) return json({error:"Abre los Ajustes desde la dirección principal del sitio."},409);
  const input=await readJson(request,1024);
  if(input?.consent!==true) return json({error:"Confirma primero el permiso de solo lectura."},400);
  const conf=await directCrypt(env,"configuration",row.configuration,true);
  const state=randomOauthValue();
  const verifier=randomOauthValue(48);
  const challenge=mailboxB64(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(verifier))));
  const target=new URL("https://accounts.google.com/o/oauth2/v2/auth");
  target.search=new URLSearchParams({
    response_type:"code",client_id:conf.clientId,redirect_uri:redirect,
    scope:GMAIL_READONLY,access_type:"offline",prompt:"consent",login_hint:conf.account,
    state,code_challenge:challenge,code_challenge_method:"S256",
  });
  const cookie=await directCrypt(env,"flow",{state,verifier,generation:row.generation,start:Date.now()});
  return Response.json({redirect:target.href},{headers:{...PRIVATE_HEADERS,"Set-Cookie":directCookie(cookie,600)}});
}

async function directCallback(request,env,url) {
  const finish=status=>oauthRedirect("/?conexion="+status,directCookie());
  const redirect=directRedirect(env,url);
  if(!phase3Owner(request,env)||!directReady(env)||!redirect) return finish("sesion");
  const encoded=directCookieValue(request);
  let attempt;
  try { attempt=encoded&&encoded.length<2000?await directCrypt(env,"flow",encoded,true):null; }
  catch { return finish("sesion"); }
  if(!attempt||Date.now()-attempt.start>600_000||attempt.start>Date.now()||
     !await matchesSecret(attempt.state,url.searchParams.get("state"))) return finish("sesion");
  if(url.searchParams.has("error")) return finish("cancelada");
  const code=url.searchParams.get("code");
  const row=await directConnection(env);
  if(!row||row.generation!==attempt.generation||row.tokens||!code||code.length>4096) return finish("sesion");
  try {
    const conf=await directCrypt(env,"configuration",row.configuration,true);
    const raw=await directGoogle(googleTokenEndpoint,{method:"POST",body:new URLSearchParams({
      code,redirect_uri:redirect,client_id:conf.clientId,client_secret:conf.secret,
      code_verifier:attempt.verifier,grant_type:"authorization_code",
    })});
    let token;
    try { token=directAcceptTokens(raw); }
    catch(error) {
      const guessed=raw.refresh_token??raw.access_token;
      if(typeof guessed==="string") await directRevoke(guessed);
      throw error;
    }
    const profile=await directGoogle(directRoot+"profile?fields=emailAddress",directGoogleOptions(token.access));
    if(profile.emailAddress?.toLowerCase()!==conf.account) {
      await directRevoke(token.refresh);
      return finish("cuenta");
    }
    const result=await env.DB.prepare("UPDATE gmail_direct_connection SET tokens=? WHERE owner=? AND generation=? AND tokens IS NULL")
      .bind(await directCrypt(env,"tokens",token),env.GMAIL_COUNTS_OWNER,row.generation).run();
    if(result.meta.changes) return finish("activa");
    const updated=await directConnection(env);
    if(updated?.generation===row.generation&&updated.tokens) return finish("activa");
    await directRevoke(token.refresh);
    return finish("sesion");
  } catch(error) {
    return finish(error.code==="scope_or_offline"?"permiso":"error");
  }
}

async function directRevoke(refresh) {
  try {
    const reply=await fetch("https://oauth2.googleapis.com/revoke",{method:"POST",
      body:new URLSearchParams({token:refresh}),redirect:"error",signal:AbortSignal.timeout(8500)});
    return reply.ok;
  } catch { return false; }
}

async function directDisconnect(env) {
  const row=await directConnection(env);
  if(!row?.tokens) return json({connected:false,revoked:true});
  const tokens=await directCrypt(env,"tokens",row.tokens,true);
  const result=await env.DB.prepare("UPDATE gmail_direct_connection SET tokens=NULL,generation=? WHERE owner=? AND generation=?")
    .bind(crypto.randomUUID(),env.GMAIL_COUNTS_OWNER,row.generation).run();
  if(!result.meta.changes) return json({error:"La conexión cambió. Vuelve a abrir Ajustes."},409);
  return json({connected:false,revoked:await directRevoke(tokens.refresh)});
}

async function directRefresh(env,row,saved) {
  try {
    const conf=await directCrypt(env,"configuration",row.configuration,true);
    const token=directAcceptTokens(await directGoogle(googleTokenEndpoint,{method:"POST",body:new URLSearchParams({
      grant_type:"refresh_token",client_id:conf.clientId,client_secret:conf.secret,refresh_token:saved.refresh,
    })}),saved);
    const changed=await env.DB.prepare("UPDATE gmail_direct_connection SET tokens=? WHERE owner=? AND generation=? AND tokens=?")
      .bind(await directCrypt(env,"tokens",token),env.GMAIL_COUNTS_OWNER,row.generation,row.tokens).run();
    if(changed.meta.changes) return token.access;
    const updated=await directConnection(env);
    if(updated?.generation===row.generation&&updated.tokens) return (await directCrypt(env,"tokens",updated.tokens,true)).access;
    throw new DirectGmailError(409,"not_connected");
  } catch(error) {
    if(error.code==="invalid_grant") {
      const current=await directConnection(env);
      if(current?.generation===row.generation&&current.tokens&&current.tokens!==row.tokens) {
        return (await directCrypt(env,"tokens",current.tokens,true)).access;
      }
      await env.DB.prepare("UPDATE gmail_direct_connection SET tokens=NULL,generation=? WHERE owner=? AND generation=? AND tokens=?")
        .bind(crypto.randomUUID(),env.GMAIL_COUNTS_OWNER,row.generation,row.tokens).run();
      throw new DirectGmailError(409,"not_connected");
    }
    throw error;
  }
}

async function directAccess(env,force=false) {
  const row=await directConnection(env);
  if(!row?.tokens) throw new DirectGmailError(409,"not_connected");
  const tokens=await directCrypt(env,"tokens",row.tokens,true);
  let access=tokens.access;
  if(force||tokens.expiresAt<=Date.now()+60_000) {
    const inflight=directRefreshes.get(row.generation);
    if(inflight) access=await inflight;
    else {
      const refreshing=directRefresh(env,row,tokens);
      directRefreshes.set(row.generation,refreshing);
      try { access=await refreshing; } finally { directRefreshes.delete(row.generation); }
    }
  }
  return {access,generation:row.generation,configuration:row.configuration};
}

const directMessages = {
  not_connected:"Conecta Gmail desde Ajustes para leer el correo aquí.",
  provider_error:"Gmail no respondió a tiempo o no autorizó la lectura. Puedes reintentar.",
  invalid_grant:"La conexión con Google ha caducado. Vuelve a conectarla.",
  scope_or_offline:"Google debe conceder solo lectura y acceso para renovar la sesión.",
  too_large:"El adjunto supera el límite de descarga del panel. Ábrelo en Gmail.",
  not_available:"El mensaje o adjunto ya no está disponible en el panel.",
};

async function handleGmailDirect(request,env,url) {
  if(!phase3Owner(request,env)) return json({error:"Acceso restringido al titular."},403);
  const path=url.pathname.slice("/api/gmail/direct/".length);
  if(!directReady(env)) return path==="status"?json({available:false}):json({error:"La conexión todavía no está preparada."},503);
  const method=request.method;
  if(method==="POST"&&request.headers.get("Origin")!==url.origin) return json({error:"Solicitud fuera del panel."},403);
  try {
    if(path==="status"&&method==="GET") {
      const connection=await directConnection(env);
      const sync=connection?.tokens?await directSyncState(env,connection.generation):null;
      return json({available:true,configured:!!connection,connected:!!connection?.tokens,
        lastSync:sync?.synced_at??null,syncPending:!!sync?.job,callback:env.GMAIL_DIRECT_REDIRECT||url.origin+GMAIL_CALLBACK});
    }
    if(path==="settings"&&method==="POST") return await directStoreConfig(env,await readJson(request,4096));
    if(path==="connect"&&method==="POST") return await directStart(request,env,url);
    if(path==="disconnect"&&method==="POST") return await directDisconnect(env);
    if(path==="message"&&method==="GET") return await directReadMessage(env,url);
    if(path==="attachment"&&method==="GET") return await directReadAttachment(env,url);
    if(path==="sync"&&method==="POST") return await directSyncEndpoint(env);
    return json({error:"Operación no disponible."},405);
  } catch(error) {
    const message=directMessages[error.code] ?? "No se pudo completar la consulta a Gmail. Puedes volver a intentarlo.";
    const status=error.status===404?404:error.status===409?409:error.status===413?413:error.status===429?429:503;
    return json({error:message,code:error.code??"unavailable"},status);
  }
}
