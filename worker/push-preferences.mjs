const pushDefaults = {
  urgent:true, important:true, reminder:true, daily:false,
  quiet:false, quietStart:"22:00", quietEnd:"08:00", quietUrgent:false, dailyAt:"19:00", repeat:0, privacy:"generic",
};
const pushLevel = {
  urgent: { title:"🔴 CORREO URGENTE", body:"Hay un correo que requiere atención inmediata. Toca para consultarlo.", urgency:"high" },
  important: { title:"⭐ CORREO IMPORTANTE", body:"Tienes un correo importante pendiente de revisar.", urgency:"normal" },
  reminder: { title:"⏰ RECORDATORIO PENDIENTE", body:"Hay una gestión pendiente que debes revisar.", urgency:"normal" },
  daily: { title:"Resumen de Asistente Gmail", body:"Tienes asuntos pendientes en tu panel.", urgency:"low" },
};
const pushHours = new Intl.DateTimeFormat("es-ES",{
  timeZone:"Europe/Madrid",hour:"2-digit",minute:"2-digit",hourCycle:"h23",
});

async function pushPreferencesFor(env) {
  const row=await env.DB.prepare("SELECT preferences FROM push_preferences WHERE owner=?").bind(env.GMAIL_COUNTS_OWNER).first();
  return {...pushDefaults,...(row?JSON.parse(row.preferences):{})};
}
function validatePushPreferences(input) {
  if(!input || typeof input!=="object") return null;
  const result={};
  for(const key of ["urgent","important","reminder","daily","quiet"]) {
    if(typeof input[key]!=="boolean") return null;
    result[key]=input[key];
  }
  result.quietUrgent=input.quietUrgent??pushDefaults.quietUrgent;
  if(typeof result.quietUrgent!=="boolean") return null;
  input={...input,dailyAt:input.dailyAt??pushDefaults.dailyAt};
  for(const key of ["quietStart","quietEnd","dailyAt"]) {
    if(typeof input[key]!=="string"||!/^([01]\d|2[0-3]):[0-5]\d$/.test(input[key])) return null;
    result[key]=input[key];
  }
  if(result.quiet && result.quietStart===result.quietEnd) return null;
  if(![0,15,30,60,120].includes(input.repeat)||!["generic","minimal","sender_subject","summary"].includes(input.privacy)) return null;
  return {...result,repeat:input.repeat,privacy:input.privacy};
}

function pushQuietNow(prefs,now) {
  if(!prefs.quiet) return false;
  const hour=pushHours.format(now);
  const {quietStart:start,quietEnd:end}=prefs;
  return start<end ? start<=hour&&hour<end : hour>=start||hour<end;
}

async function pushRegisteredDevice(env,provided) {
  const subscription=applePushSubscription(provided);
  if(!subscription) return null;
  const id=await sitePushId(subscription.endpoint);
  return env.DB.prepare("SELECT id,subscription FROM site_push_subscriptions WHERE id=?").bind(id).first();
}

async function ownerPushTest(env,url,record) {
  const now=Date.now();
  const claim=await env.DB.prepare(`INSERT INTO push_test_slots(subscription_id,last_test) VALUES(?,?)
    ON CONFLICT(subscription_id) DO UPDATE SET last_test=excluded.last_test
    WHERE push_test_slots.last_test<=?`).bind(record.id,now,now-300_000).run();
  if(!claim.meta.changes) return json({error:"Espera cinco minutos antes de repetir la prueba."},429);
  const catalog=await mailboxCurrent(env.DB);
  const item=catalog?await env.DB.prepare(`SELECT id FROM mailbox_index WHERE snapshot=?
    ORDER BY date DESC,id LIMIT 1`).bind(catalog.snapshot).first():null;
  const notice={
    ...pushLevel.urgent, id:"test-"+crypto.randomUUID(),
    title:"🔴 CORREO URGENTE · PRUEBA",body:"Aviso simulado de Asistente Gmail. Toca para ver la prueba.",
    path:"/?aviso=prueba04b"+(item?"&correo="+encodeURIComponent(item.id):""),ttl:1200,
  };
  return json(await dispatchTestPush(env,url,record,notice));
}

async function livePushDispatch(env,url,input) {
  const names=new Set(["urgent","important","reminder","daily"]);
  if(!names.has(input?.level)) return json({error:"Nivel de aviso no permitido."},400);
  const {level,messageId,repeat=false}=input;
  const prefs=await pushPreferencesFor(env);
  const now=new Date();
  if(!prefs[level] || (pushQuietNow(prefs,now)&&!(level==="urgent"&&prefs.quietUrgent))) return json({state:"suppressed"});
  if(level==="daily"&&pushHours.format(now)<prefs.dailyAt) return json({state:"not_due"});
  let reference=mailboxMadrid.format(now);
  let path="/?vista=revision";
  let firstKey;
  let badge;
  let body;
  if(level!=="daily") {
    const catalog=await mailboxCurrent(env.DB);
    if(typeof messageId!=="string"||!mailboxId.test(messageId)||!catalog) return json({error:"Mensaje no disponible."},400);
    const [message]=await mailboxByIds(env.DB,[messageId],catalog.snapshot);
    if(!message) return json({error:"Mensaje no disponible."},404);
    const review=await mailboxMessageReview(env.DB,messageId);
    const saved=(await phase3DecisionRows(env.DB)).filter(row=>row.messageId===messageId&&
      (!message.manualDates[row.kind]||row.at>message.manualDates[row.kind]));
    const actions=new Map(saved.map(row=>[row.kind,row.value]));
    const attention=actions.get("attention")||message.attention;
    if(["Atendido","Aplazado","No requiere atención"].includes(attention)||
       message.decision?.startsWith("Traslado")||actions.get("decision")==="Autorizar su traslado a Papelera") return json({state:"resolved_or_snoozed"});
    const age=+now-Date.parse(message.date);
    const withinTwoDays=review?.deadline && review.deadline>=mailboxMadrid.format(now) &&
      review.deadline<=mailboxMadrid.format(new Date(+now+48*3600_000));
    const eligible=level==="reminder"
      ? withinTwoDays || !!message.snoozeUntil && message.attention==="Pendiente"
      : message.profile?.complete===true &&
        (actions.get("priority")||message.savedPriority||mailboxCurrentPriority(message.profile,review))===(level==="urgent"?"Urgente":"Importante") &&
        (level!=="urgent"||(review?.possibleUrgency!==true&&message.profile?.possibleUrgency!==true)) &&
        age>=0 && age<(level==="urgent"?86400_000:7*86400_000);
    if(!eligible) return json({state:"not_eligible"});
    reference=level==="reminder" ? message.id+":"+(message.snoozeUntil || review.deadline) : message.id;
    path="/?aviso=correo&correo="+encodeURIComponent(message.id);
    if(["sender_subject","summary"].includes(prefs.privacy)) {
      const {rules}=await phase3Rules(env.DB);
      const sender=mailboxSenderName(message.sender,message.address,rules);
      const subject=message.subject;
      const explanation=prefs.privacy==="summary"?message.profile?.priorityReason||review?.action||review?.reason:null;
      body=mailboxString([sender,subject,explanation].filter(Boolean).join(" · ").replace(/\s+/g," "),220);
    }
    if(level==="urgent") {
      const cases=await mailboxPanelCases(env,await dbPhase3Records(env.DB));
      badge=cases.filter(row=>row.priority==="Urgente"&&row.attention==="Pendiente").length;
    }
  } else {
    const cases=await mailboxPanelCases(env,await dbPhase3Records(env.DB));
    const important=cases.filter(row=>row.attention==="Pendiente"&&row.priority==="Importante").length;
    const pending=cases.filter(row=>row.conservation==="Pendiente de decisión").length;
    const deleted=await env.DB.prepare("SELECT COUNT(*) AS n FROM automatic_trash_events WHERE viewer=? AND trashed_on=?")
      .bind(env.GMAIL_COUNTS_OWNER,reference).first();
    if(important||pending||deleted.n) body=deleted.n+" en Papelera · "+important+" importantes · "+pending+" por decidir.";
    if(!body) {
      return json({state:"not_eligible"});
    }
  }
  firstKey="alert-"+(await mailboxDigest([level,reference])).slice(0,24);
  if(repeat && (level!=="urgent"||!prefs.repeat)) return json({state:"suppressed"});
  const {results:devices}=await env.DB.prepare("SELECT id,subscription FROM site_push_subscriptions ORDER BY created_at").all();
  const notice={...pushLevel[level],...(body&&{body}),id:repeat?firstKey+"-r":firstKey,path,badge,ttl:level==="urgent"?1200:3600};
  if(prefs.privacy==="minimal") { notice.title="Asistente Gmail";notice.body="Tienes un aviso pendiente. Toca para abrirlo."; }
  const deliveries=[];
  for(const device of devices) {
    if(repeat) {
      const first=await env.DB.prepare(`SELECT at,status FROM site_push_delivery WHERE event_id=? AND subscription_id=?`)
        .bind(firstKey,device.id).first();
      if(first?.status!=="accepted"||+now-Date.parse(first.at)<prefs.repeat*60_000) continue;
    }
    deliveries.push(await dispatchTestPush(env,url,device,notice));
  }
  return json({state:"processed",deliveries});
}

async function handleNotificationPreferences(request,env,url) {
  if(url.pathname==="/api/push-dispatch") {
    if(request.method!=="POST" || request.headers.get("oai-authenticated-user-id") ||
       !(await mailboxOperatorAuthenticated(request,env)||await siteServiceAuthenticated(request,env))) {
      return json({error:"Acceso restringido."},403);
    }
    return livePushDispatch(env,url,await readJson(request,2000));
  }
  if(!phase3Owner(request,env)) return json({error:"Acceso restringido."},403);
  if(url.pathname==="/api/notification-preferences"&&request.method==="GET") return json(await pushPreferencesFor(env));
  if(request.method!=="POST"||request.headers.get("Origin")!==url.origin) return json({error:"Solicitud fuera del panel."},403);
  const input=await readJson(request,5000);
  if(url.pathname==="/api/notification-preferences") {
    const values=validatePushPreferences(input);
    if(!values) return json({error:"Comprueba los horarios y las opciones."},400);
    await env.DB.prepare(`INSERT INTO push_preferences(owner,preferences,updated_at) VALUES(?,?,?)
      ON CONFLICT(owner) DO UPDATE SET preferences=excluded.preferences,updated_at=excluded.updated_at`)
      .bind(env.GMAIL_COUNTS_OWNER,JSON.stringify(values),new Date().toISOString()).run();
    return json(values);
  }
  const device=await pushRegisteredDevice(env,input?.subscription);
  if(url.pathname==="/api/push-device") return json({registered:!!device,id:device?.id??null});
  if(!device) return json({error:"Activa los avisos en este dispositivo para hacer la prueba."},409);
  if(!env.SITE_PUSH_PUBLIC||!env.SITE_PUSH_PRIVATE) return json({error:"Web Push no disponible."},503);
  return ownerPushTest(env,url,device);
}
