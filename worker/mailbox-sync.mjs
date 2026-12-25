const mailboxSyncModes = ["arrivals","reconciliation_sample"];
const mailboxArrivalOverlap = 10 * 60_000;

async function mailboxSyncPilotAuthenticated(request,env) {
  const credential=request.headers.get("X-Mailbox-Sync-Pilot");
  const [expires,digest]=String(env.MAILBOX_SYNC_PILOT||"").split(":");
  if(!credential||!/^[a-f0-9]{64}$/.test(credential)||!/^[a-f0-9]{64}$/.test(digest||"")||
    !Number.isSafeInteger(Number(expires))||Number(expires)<=Date.now()) return false;
  const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(credential)));
  return matchesSecret(Array.from(bytes,byte=>byte.toString(16).padStart(2,"0")).join(""),digest);
}

async function mailboxSyncContext(env) {
  const catalog=await mailboxCurrent(env.DB);
  if(!catalog) return {available:false};
  const row=await env.DB.prepare(
    "SELECT revision,arrivals_at,observed_at,mode,receipt FROM mailbox_sync_state WHERE snapshot=?"
  ).bind(catalog.snapshot).first();
  return {
    available:true,snapshot:catalog.snapshot,revision:row?.revision??0,
    baselineAt:catalog.observed_at,baselineComplete:!!catalog.complete,
    indexed:catalog.indexed,lastObservationAt:row?.observed_at??null,
    lastArrivalsAt:row?.arrivals_at??null,coverage:row?.mode??null,
    lastRun:row?JSON.parse(row.receipt):null,
    nextArrivalStart:new Date(Date.parse(row?.arrivals_at||catalog.observed_at)-mailboxArrivalOverlap).toISOString(),
    historicalChangesCovered:false,
  };
}

function mailboxSyncAnalysis(id,input) {
  if(input==null) return null;
  if(!mailboxPriorities.has(input.priority)||typeof input.complete!=="boolean"||
      typeof input.reason!=="string"||!mailboxString(input.reason,220)) return false;
  const priority=input.priority==="Urgente"&&!input.complete?"Importante":input.priority;
  return {id,priority,complete:input.complete,safe:false,reason:mailboxString(input.reason,220),
    possibleUrgency:priority==="Importante"&&input.priority==="Urgente",
    kind:"revisión-incremental",series:null,validity:"No aplicable",origin:"Revisión incremental de solo lectura"};
}

function mailboxSyncEntry(row,snapshot) {
  if(!row||typeof row.id!=="string"||!mailboxId.test(row.id)||!Array.isArray(row.labels)||
    row.labels.length>100||row.labels.some(label=>typeof label!=="string"||!label||label.length>128)) return null;
  if(row.labels.some(label=>mailboxExcluded.has(label))) return {id:row.id,labels:[...new Set(row.labels)],excluded:true};
  const entered=mailboxRecord({...row,labels:[...new Set(row.labels)]},snapshot);
  const analysis=mailboxSyncAnalysis(row.id,row.analysis);
  return entered && analysis!==false && new URL(entered.url).hash.slice(5)===entered.id ? {...entered,analysis} : null;
}

async function mailboxSyncApply(env,body) {
  const {runId,snapshot,baseRevision,mode,observedAt,windowStart,records,counts}=body||{};
  if(typeof runId!=="string"||!mailboxId.test(runId)||typeof snapshot!=="string"||!mailboxId.test(snapshot)||
      !Number.isSafeInteger(baseRevision)||baseRevision<0||!mailboxSyncModes.includes(mode)||
      !Array.isArray(records)||records.length>250||!validCounts(counts)) return null;
  const observed=Date.parse(observedAt);
  if(!Number.isFinite(observed)||observed>Date.now()+120_000||Math.abs(Date.parse(counts.observedAt)-observed)>300_000) return null;
  const entries=records.map(record=>mailboxSyncEntry(record,snapshot));
  if(entries.some(entry=>!entry)||new Set(entries.map(entry=>entry.id)).size!==entries.length) return null;
  const arrived=mode==="arrivals";
  if(arrived&&(body.pagesComplete!==true||!Number.isFinite(Date.parse(windowStart)))) return null;
  const at=new Date(observed).toISOString();
  const normalizedCounts={...counts,observedAt:new Date(counts.observedAt).toISOString()};
  const digest=await mailboxDigest({snapshot,baseRevision,mode,at,windowStart:windowStart??null,entries,counts:normalizedCounts});
  const previous=await env.DB.prepare("SELECT digest,receipt FROM mailbox_sync_runs WHERE id=?").bind(runId).first();
  if(previous) return previous.digest===digest?{...JSON.parse(previous.receipt),duplicate:true}:{error:"El identificador ya se usó para otro resultado."};
  const ctx=await mailboxSyncContext(env);
  if(!ctx.available||ctx.snapshot!==snapshot||ctx.revision!==baseRevision||
      observed<=Date.parse(ctx.lastObservationAt||ctx.baselineAt)||
      (arrived&&(Date.parse(windowStart)>Date.parse(ctx.nextArrivalStart)||Date.parse(windowStart)>=observed))) {
    return {error:"El punto de sincronización cambió. Vuelve a consultar el contexto y reintenta."};
  }
  const old=await mailboxByIds(env.DB,entries.map(item=>item.id),snapshot);
  const oldById=new Map(old.map(item=>[item.id,item]));
  const received=entries.filter(item=>!item.excluded);
  const removed=entries.filter(item=>item.excluded&&oldById.has(item.id));
  const profiles=received.flatMap(item=>item.analysis?[item.analysis]:[]);
  const labelsChanged=(before,after)=>before.some(l=>!after.includes(l))||after.some(l=>!before.includes(l));
  const receipt={runId,snapshot,mode,observedAt:at,revision:baseRevision+1,observed:entries.length,
    added:received.filter(item=>!oldById.has(item.id)).length,
    labelChanges:received.filter(item=>oldById.has(item.id)&&labelsChanged(oldById.get(item.id).labels,item.labels)).length,
    archived:received.filter(item=>oldById.get(item.id)?.labels.includes("INBOX")&&!item.labels.includes("INBOX")).length,
    readingChanges:received.filter(item=>oldById.has(item.id)&&oldById.get(item.id).labels.includes("UNREAD")!==item.labels.includes("UNREAD")).length,
    trashObserved:removed.filter(item=>item.labels.includes("TRASH")).length,
    excluded:removed.length,classifications:profiles.length,gmailChanges:0,historicalChangesCovered:false};
  const attempt=crypto.randomUUID();
  const gate="EXISTS(SELECT 1 FROM mailbox_sync_runs WHERE id=? AND claim=?)";
  const {inbox,inboxUnread,unread,observedAt:countsAt}=normalizedCounts;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO mailbox_sync_runs(id,snapshot,digest,claim,receipt)
      SELECT ?,?,?,?,? FROM mailbox_catalog WHERE id=1 AND snapshot=?
      AND COALESCE((SELECT revision FROM mailbox_sync_state WHERE snapshot=?),0)=?
      ON CONFLICT(id) DO NOTHING`)
      .bind(runId,snapshot,digest,attempt,JSON.stringify(receipt),snapshot,snapshot,baseRevision),
    env.DB.prepare(`INSERT INTO mailbox_index(snapshot,id,sender,address,subject,date,day,url,labels,attached)
      SELECT ?,json_extract(value,'$.id'),json_extract(value,'$.sender'),json_extract(value,'$.address'),
      json_extract(value,'$.subject'),json_extract(value,'$.date'),json_extract(value,'$.day'),
      json_extract(value,'$.url'),json_extract(value,'$.labels'),json_extract(value,'$.attached')
      FROM json_each(?) WHERE ${gate}
      ON CONFLICT(snapshot,id) DO UPDATE SET sender=excluded.sender,address=excluded.address,
        subject=excluded.subject,date=excluded.date,day=excluded.day,url=excluded.url,
        labels=excluded.labels,attached=excluded.attached`).bind(snapshot,JSON.stringify(received),runId,attempt),
    env.DB.prepare(`INSERT INTO mailbox_profiles(id,profile)
      SELECT json_extract(value,'$.id'),value FROM json_each(?) WHERE ${gate}
      ON CONFLICT(id) DO UPDATE SET profile=excluded.profile
      WHERE json_extract(mailbox_profiles.profile,'$.origin')='Revisión incremental de solo lectura'`)
      .bind(JSON.stringify(profiles),runId,attempt),
    env.DB.prepare(`DELETE FROM mailbox_index WHERE snapshot=? AND id IN(SELECT value FROM json_each(?)) AND ${gate}`)
      .bind(snapshot,JSON.stringify(removed.map(item=>item.id)),runId,attempt),
    env.DB.prepare(`UPDATE mailbox_catalog SET indexed=(SELECT COUNT(*) FROM mailbox_index WHERE snapshot=?)
      WHERE id=1 AND snapshot=? AND ${gate}`).bind(snapshot,snapshot,runId,attempt),
    env.DB.prepare(`INSERT INTO gmail_counts(id,inbox,inbox_unread,unread,observed_at,source)
      SELECT 1,?,?,?,?,'work' WHERE ${gate}
      ON CONFLICT(id) DO UPDATE SET inbox=excluded.inbox,inbox_unread=excluded.inbox_unread,unread=excluded.unread,
      observed_at=excluded.observed_at,source=excluded.source WHERE excluded.observed_at>gmail_counts.observed_at`)
      .bind(inbox,inboxUnread,unread,countsAt,runId,attempt),
    env.DB.prepare(`INSERT INTO mailbox_sync_state(snapshot,revision,arrivals_at,observed_at,mode,receipt)
      SELECT ?,?,?,?,?,? WHERE ${gate} ON CONFLICT(snapshot) DO UPDATE SET revision=excluded.revision,
      arrivals_at=excluded.arrivals_at,observed_at=excluded.observed_at,mode=excluded.mode,receipt=excluded.receipt`)
      .bind(snapshot,receipt.revision,arrived?at:ctx.lastArrivalsAt,at,mode,JSON.stringify(receipt),runId,attempt),
  ]);
  const saved=await env.DB.prepare("SELECT digest,claim,receipt FROM mailbox_sync_runs WHERE id=?").bind(runId).first();
  if(!saved||saved.digest!==digest) return {error:"Otro resultado cambió el punto de sincronización. Vuelve a consultar el contexto."};
  return {...JSON.parse(saved.receipt),duplicate:saved.claim!==attempt};
}

const mailboxSyncTools=[{
  name:"read_phase4c_sync_context",description:"Lee el punto de sincronización privada de Gmail. La búsqueda de entradas lleva diez minutos de solape y no cubre cambios históricos de todo el buzón.",
  annotations:{readOnlyHint:true},
  inputSchema:{type:"object",additionalProperties:false},
},{
  name:"save_phase4c_sync",description:"Registra una observación de Gmail en solo lectura. En arrivals, agota todas las páginas desde nextArrivalStart y envía el estado real de las etiquetas y contadores de mensajes. reconciliation_sample prueba solo mensajes concretos. Nunca modifica Gmail.",
  annotations:{destructiveHint:false,idempotentHint:true,openWorldHint:false},
  inputSchema:{type:"object",additionalProperties:false,
    required:["runId","snapshot","baseRevision","mode","observedAt","records","counts"],
    properties:{runId:{type:"string"},snapshot:{type:"string"},baseRevision:{type:"integer",minimum:0},
      mode:{enum:mailboxSyncModes},observedAt:{type:"string"},windowStart:{type:"string"},pagesComplete:{type:"boolean"},
      records:{type:"array",maxItems:250,items:{type:"object",additionalProperties:false,required:["id","labels"],
        properties:{id:{type:"string"},labels:{type:"array",items:{type:"string"}},sender:{type:"string"},subject:{type:"string"},
          date:{type:"string"},url:{type:"string"},attached:{type:"boolean"},
          analysis:{type:"object",additionalProperties:false,required:["priority","complete","reason"],
            properties:{priority:{enum:["Urgente","Importante","Normal"]},complete:{type:"boolean"},reason:{type:"string",maxLength:220}}}}}},
      counts:{type:"object",additionalProperties:false,required:["inbox","inboxUnread","unread","observedAt"],properties:{
        inbox:{type:"integer"},inboxUnread:{type:"integer"},unread:{type:"integer"},observedAt:{type:"string"}}},
    }},
}];
