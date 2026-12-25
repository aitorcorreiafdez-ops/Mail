const mailboxKeyFormat = /^[a-zA-Z0-9_-]{87}$/;

async function mailboxOperatorAuthenticated(request,env) {
  const value=request.headers.get("X-Mailbox-Operator");
  if (!value || value.length!==64 || !env.MAILBOX_OPERATOR_DIGEST) return false;
  const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value)));
  return matchesSecret(Array.from(digest,byte=>byte.toString(16).padStart(2,"0")).join(""),env.MAILBOX_OPERATOR_DIGEST);
}

function mailboxB64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x4000) binary += String.fromCharCode(...bytes.slice(i, i + 0x4000));
  return btoa(binary).replaceAll("+","-").replaceAll("/","_").replace(/=+$/, "");
}

function mailboxUnb64(value) {
  return Uint8Array.from(atob(value.replaceAll("-","+").replaceAll("_","/")), char => char.charCodeAt(0));
}

function mailboxHtmlText(html) {
  const excluded = new Set(["script","style","iframe","object","embed","svg","head","template","noscript","img","video","audio"]);
  const breaks = new Set(["p","div","li","tr","table","hr","br","section","blockquote","h1","h2","h3","h4","td","th"]);
  const pieces = [];
  const stack = [{ node: mailboxParseHtml(html) }];
  while (stack.length) {
    const part = stack.pop();
    if (part.break) { pieces.push("\n"); continue; }
    const item = part.node;
    if (!item || excluded.has(item.tagName)) continue;
    if (item.nodeName === "#text") pieces.push(item.value ?? "");
    if (breaks.has(item.tagName)) { pieces.push("\n"); stack.push({ break: true }); }
    for (const child of [...(item.childNodes ?? [])].reverse()) stack.push({ node: child });
  }
  return pieces.join("").replace(/[ \t]*\n[ \t]*/g,"\n").replace(/\n{3,}/g,"\n\n").trim();
}

async function mailboxPurgeBodyRequests(db) {
  await db.prepare("DELETE FROM mailbox_body_requests WHERE expires_at < ?").bind(new Date().toISOString()).run();
}

async function mailboxBodyQueue(env) {
  await mailboxPurgeBodyRequests(env.DB);
  const { results } = await env.DB.prepare(`
    SELECT id AS requestId,message_id AS messageId,expires_at AS expiresAt
    FROM mailbox_body_requests WHERE answer IS NULL ORDER BY expires_at LIMIT 4
  `).all();
  return { requests: results };
}

async function mailboxBodyAnswer(env, input) {
  if (!input || typeof input.requestId !== "string" || !mailboxId.test(input.requestId)
    || !Array.isArray(input.parts) || input.parts.length > 12
    || !Array.isArray(input.missing) || input.missing.length > 30
    || input.parts.some(part=>!part || !["text/plain","text/html"].includes(part.mime) ||
      typeof part.content!=="string" || part.content.length>220000)) return null;
  await mailboxPurgeBodyRequests(env.DB);
  const row = await env.DB.prepare("SELECT client_key,answer,message_id FROM mailbox_body_requests WHERE id=?")
    .bind(input.requestId).first();
  if (!row) return { saved: false, status: "expired" };
  if (row.answer) return { saved: false, status: "already_ready" };
  const missing = input.missing.map(part=>mailboxString(part,230)).filter(Boolean);
  const parts = input.parts.map(part=>({ mime:part.mime, text:part.mime==="text/html" ?
    mailboxHtmlText(part.content) : part.content }));
  const complete = input.complete===true && parts.length>0 && !missing.length;
  const plaintext = new TextEncoder().encode(JSON.stringify({ parts,missing,complete }));
  if (plaintext.length>270000) return null;
  const browserKey = await crypto.subtle.importKey("raw",mailboxUnb64(row.client_key),
    {name:"ECDH",namedCurve:"P-256"},false,[]);
  const workerKeys = await crypto.subtle.generateKey({name:"ECDH",namedCurve:"P-256"},false,["deriveBits"]);
  const secret = await crypto.subtle.deriveBits({name:"ECDH",public:browserKey},workerKeys.privateKey,256);
  const aes = await crypto.subtle.importKey("raw",await crypto.subtle.digest("SHA-256",secret),"AES-GCM",false,["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = await crypto.subtle.encrypt({name:"AES-GCM",iv},aes,plaintext);
  const answer = {
    iv:mailboxB64(iv), data:mailboxB64(new Uint8Array(body)),
    publicKey:mailboxB64(new Uint8Array(await crypto.subtle.exportKey("raw",workerKeys.publicKey))),
  };
  const expires = new Date(Date.now()+10*60*1000).toISOString();
  const updated = await env.DB.prepare("UPDATE mailbox_body_requests SET answer=?,expires_at=? WHERE id=? AND answer IS NULL")
    .bind(JSON.stringify(answer),expires,input.requestId).run();
  if (updated.meta.changes) await mailboxProfileFromBody(env,row.message_id,parts,complete);
  return { saved:!!updated.meta.changes, status:"ready", complete, mimeParts:parts.length, missing:missing.length };
}

async function mailboxProfileFromBody(env,id,parts,complete) {
  const catalog = await mailboxCurrent(env.DB);
  if (!catalog || !parts.length) return;
  const [message] = await mailboxByIds(env.DB,[id],catalog.snapshot);
  if (!message || message.profile?.complete) return;
  const { rules, version } = await phase3Rules(env.DB);
  const domain = message.address.split("@").at(-1);
  const matches = message.address ? rules.filter(rule => rule.addresses.includes(message.address) ||
    rule.domains.includes(domain)) : [];
  const focus = parts.find(part=>part.mime==="text/plain" && part.text.trim()) ?? parts[0];
  const result = classifyMailboxMessage({ ...message, body:focus.text, full:parts.map(part=>part.text).join("\n"),
    missing:complete ? [] : ["Contenido no verificado"] }, matches.length===1 ? matches[0] : null, Date.now());
  const reason = complete ? "Contenido leído bajo demanda. La seguridad para una eliminación colectiva requiere una revisión adicional." :
    "El conector indicó que faltan partes del mensaje. Se conserva por precaución.";
  const profile = { id, reason, priority:result.priority, complete:complete && result.integrity==="Completo", safe:false,
    kind:result.kind, series:result.series, validity:result.validity, evidence:result.series ?
      "Tipo de mensaje y remitente exacto, contrastados con el cuerpo disponible." : reason,
    origin:"Lectura bajo demanda · clasificador v4", ruleVersion:version };
  await env.DB.prepare(`INSERT INTO mailbox_profiles (id,profile) VALUES (?,?)
    ON CONFLICT(id) DO UPDATE SET profile=excluded.profile WHERE json_extract(mailbox_profiles.profile,'$.complete')=0
      AND json_extract(excluded.profile,'$.complete')=1`).bind(id,JSON.stringify(profile)).run();
}

async function mailboxBodyRequest(env, input) {
  if (typeof input?.messageId !== "string" || !mailboxId.test(input.messageId) ||
      typeof input.publicKey !== "string" || !mailboxKeyFormat.test(input.publicKey)) return null;
  const catalog = await mailboxCurrent(env.DB);
  if (!catalog || !(await mailboxByIds(env.DB,[input.messageId],catalog.snapshot)).length) return null;
  await mailboxPurgeBodyRequests(env.DB);
  const waiting = await env.DB.prepare("SELECT COUNT(*) AS count FROM mailbox_body_requests").first();
  if (waiting.count>=10) return { error:"Hay varias consultas pendientes. Espera a que se procesen o caduquen." };
  const id = crypto.randomUUID();
  const expires = new Date(Date.now()+30*60*1000).toISOString();
  await env.DB.prepare("INSERT INTO mailbox_body_requests(id,message_id,client_key,expires_at) VALUES(?,?,?,?)")
    .bind(id,input.messageId,input.publicKey,expires).run();
  return { requestId:id, expiresAt:expires };
}

async function mailboxBodyTake(env,input) {
  if (typeof input?.requestId !== "string" || !mailboxId.test(input.requestId)) return null;
  await mailboxPurgeBodyRequests(env.DB);
  const claimed = await env.DB.prepare(`DELETE FROM mailbox_body_requests WHERE id=? AND answer IS NOT NULL
    RETURNING answer`).bind(input.requestId).first();
  if (claimed) return { status:"ready", answer:JSON.parse(claimed.answer) };
  const waiting=await env.DB.prepare("SELECT id FROM mailbox_body_requests WHERE id=?").bind(input.requestId).first();
  return { status:waiting?"waiting":"expired" };
}

async function handleMailbox(request,env,url) {
  const path=url.pathname.slice("/api/mailbox/".length);
  const owner=phase3Owner(request,env);
  const service=!owner&&!request.headers.get("oai-authenticated-user-id")&&
    ((path==="sync"&&await mailboxSyncPilotAuthenticated(request,env))||
      await mailboxOperatorAuthenticated(request,env)||await siteServiceAuthenticated(request,env));
  if (!owner&&!service) return json({error:"Acceso restringido."},403);
  const method=request.method;
  try {
    let result;
    if (service) {
      if(path==="sync"&&method==="GET") result=await mailboxSyncContext(env);
      else if(path==="sync"&&method==="POST") result=await mailboxSyncApply(env,await readJson(request,310000));
      else if (path==="import"&&method==="POST") result=await mailboxImport(env,await readJson(request,500000));
      else if(path==="simulation"&&method==="GET") result=await mailboxSimulation(env);
      else if(path==="body-queue"&&method==="GET") result=await mailboxBodyQueue(env);
      else if(path==="body-answer"&&method==="POST") result=await mailboxBodyAnswer(env,await readJson(request,310000));
      else if(path==="counts"&&method==="GET") {
        const catalog=await mailboxCurrent(env.DB);
        result={catalog:catalog?{indexed:catalog.indexed,complete:!!catalog.complete,observed:catalog.observed_at}:null};
      } else return json({error:"Operación de servicio no autorizada."},403);
    } else if(method==="GET") {
      if(path==="list") result=await mailboxList(env,url);
      else if(path==="sync") result=await mailboxSyncContext(env);
      else if(path==="rules") result=await mailboxRules(env.DB);
      else if(path==="simulation") result=await mailboxSimulation(env);
      else if(path==="activity") {
        const day=url.searchParams.get("date");
        if(day&&(!/^\d{4}-\d{2}-\d{2}$/.test(day)||!Number.isFinite(Date.parse(day)))) return json({error:"Fecha no válida."},400);
        const prefix=day?new Date(day+"T00:00:00Z").toISOString().slice(0,10):null;
        const rows=prefix?await env.DB.prepare(`SELECT id,at,action,mode,count FROM mailbox_actions
          WHERE at>=datetime(?,'-1 day') AND at<=datetime(?,'+2 days') ORDER BY at DESC LIMIT 250`).bind(prefix,prefix).all():
          await env.DB.prepare("SELECT id,at,action,mode,count FROM mailbox_actions ORDER BY at DESC LIMIT 50").all();
        result={actions:rows.results.filter(row=>!day||mailboxMadrid.format(new Date(row.at))===day)};
      }
      else if(path==="message") {
        const id=url.searchParams.get("id");
        const catalog=await mailboxCurrent(env.DB);
        if(!catalog||!id||!mailboxId.test(id)) return json({error:"Mensaje no disponible."},404);
        [result]=await mailboxByIds(env.DB,[id],catalog.snapshot);
        if(!result) return json({error:"Mensaje no disponible."},404);
        result.review=await mailboxMessageReview(env.DB,id);
        result.priority=result.savedPriority??mailboxCurrentPriority(result.profile,result.review);
        const {rules}=await phase3Rules(env.DB);
        result.displaySender=mailboxSenderName(result.sender,result.address,rules);
      } else return json({error:"Operación no disponible."},405);
    } else if(method==="POST"&&request.headers.get("Origin")===url.origin) {
      const input=await readJson(request,480000);
      if(path==="preview") result=await mailboxPlan(env,input);
      else if(path==="confirm") result=await mailboxConfirm(env,input);
      else if(path==="rule") result=await mailboxChangeRule(env,input);
      else if(path==="body-request") result=await mailboxBodyRequest(env,input);
      else if(path==="body-take") result=await mailboxBodyTake(env,input);
      else return json({error:"Operación no disponible."},405);
    } else return json({error:"Solicitud fuera del panel."},403);
    return result&&!result.error?json(result):json(result||{error:"Solicitud no válida o demasiado amplia."},400);
  } catch (error) {
    console.error("Mailbox request failed",error instanceof Error?error.name:"Unknown");
    return json({error:"No se pudo completar la operación en el buzón."},503);
  }
}
