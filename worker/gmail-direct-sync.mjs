const directBatchSize=20;
const directHistoryId=value=>typeof value==="string"&&/^\d{1,32}$/.test(value);
const directMetadataQuery="format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Content-Type&fields=id,internalDate,labelIds,payload(mimeType,headers,parts(mimeType,filename,body(size,attachmentId)))";

async function directSyncState(env,generation) {
  return env.DB.prepare("SELECT generation,revision,cursor,synced_at,job FROM gmail_direct_sync WHERE owner=? AND generation=?")
    .bind(env.GMAIL_COUNTS_OWNER,generation).first();
}

async function directSyncRow(env,generation) {
  const local=await directSyncState(env,generation);
  if(local) return local;
  await env.DB.prepare(`INSERT INTO gmail_direct_sync(owner,generation,revision) SELECT ?,?,?
    FROM gmail_direct_connection WHERE owner=? AND generation=? AND tokens IS NOT NULL
    ON CONFLICT(owner) DO UPDATE SET generation=excluded.generation,revision=excluded.revision,
      cursor=NULL,synced_at=NULL,job=NULL WHERE gmail_direct_sync.generation<>excluded.generation`)
    .bind(env.GMAIL_COUNTS_OWNER,generation,crypto.randomUUID(),env.GMAIL_COUNTS_OWNER,generation).run();
  const state=await directSyncState(env,generation);
  if(!state) throw new DirectGmailError(409,"not_connected");
  return state;
}

function directMailRecord(account,message,snapshot) {
  if(message.labelIds?.some(label=>mailboxExcluded.has(label))) return null;
  const url=new URL("https://mail.google.com/mail/u/");
  url.searchParams.set("authuser",account);
  url.hash="all/"+message.id;
  const date=new Date(Number(message.internalDate));
  if(!Number.isFinite(+date)) throw new DirectGmailError(502,"provider_error");
  function hasAttachment(p) {
    return !!p?.filename||!!p?.body?.attachmentId||(p?.parts??[]).some(hasAttachment);
  }
  const row=mailboxRecord({id:message.id,date:date.toISOString(),labels:message.labelIds??[],url:url.href,
    sender:directDecodedHeader(message.payload,"from"),subject:directDecodedHeader(message.payload,"subject"),
    attached:hasAttachment(message.payload)||/^multipart\/mixed/i.test(directHeader(message.payload,"content-type"))},snapshot);
  if(!row) throw new DirectGmailError(502,"provider_error");
  return row;
}

async function directIndividualMetadata(gmail,ids) {
  const result=[];
  for(let offset=0;offset<ids.length;offset+=6) {
    result.push(...await Promise.all(ids.slice(offset,offset+6).map(async id=>{
      try { return await gmail("messages/"+id+"?"+directMetadataQuery); }
      catch(error) { if(error.status===404) return null;throw error; }
    })));
  }
  return result;
}

async function directBatchMetadata(gmail,token,ids) {
  if(!ids.length) return [];
  const boundary="gmail_"+crypto.randomUUID();
  const payload=ids.map((id,i)=>"--"+boundary+"\r\nContent-Type: application/http\r\nContent-ID: <g"+i+">\r\n\r\n"+
    "GET /gmail/v1/users/me/messages/"+id+"?"+directMetadataQuery+" HTTP/1.1\r\n\r\n").join("")+"--"+boundary+"--\r\n";
  const response=await fetch("https://gmail.googleapis.com/batch/gmail/v1",{method:"POST",
    headers:{...directGoogleOptions(token).headers,"Content-Type":"multipart/mixed; boundary="+boundary},
    body:payload,redirect:"error",cache:"no-store",signal:AbortSignal.timeout(8500)});
  if([400,404,415].includes(response.status)) return directIndividualMetadata(gmail,ids);
  if(!response.ok) throw new DirectGmailError(response.status,"provider_error");
  const marker=response.headers.get("Content-Type")?.match(/boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i);
  if(!marker) throw new DirectGmailError(502,"provider_error");
  const raw=await response.text();
  const result=raw.split("--"+(marker[1]||marker[2])).slice(1,-1).map(piece=>{
    const code=Number(piece.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/m)?.[1]);
    if(code===404) return null;
    if(code!==200) throw new DirectGmailError(code||502,"provider_error");
    const http=piece.slice(piece.search(/^HTTP\//m));
    const split=http.match(/\r?\n\r?\n/);
    if(!split) throw new DirectGmailError(502,"provider_error");
    return JSON.parse(http.slice(split.index+split[0].length).trim());
  });
  if(result.length!==ids.length||result.some((message,index)=>message&&message.id!==ids[index])) {
    throw new DirectGmailError(502,"provider_error");
  }
  return result;
}

function directHistoryIds(history) {
  const ids=new Set();
  for(const entry of history??[]) {
    for(const category of ["messagesAdded","messagesDeleted","labelsAdded","labelsRemoved"]) {
      for(const row of entry[category]??[]) if(mailboxId.test(row.message?.id??"")) ids.add(row.message.id);
    }
    for(const row of entry.messages??[]) if(mailboxId.test(row.id??"")) ids.add(row.id);
  }
  return [...ids];
}

function directStoreIndex(db,snapshot,data,gate,bindGate) {
  return db.prepare(`INSERT INTO mailbox_index(snapshot,id,sender,address,subject,date,day,url,labels,attached)
    SELECT ?,json_extract(value,'$.id'),json_extract(value,'$.sender'),json_extract(value,'$.address'),
      json_extract(value,'$.subject'),json_extract(value,'$.date'),json_extract(value,'$.day'),
      json_extract(value,'$.url'),json_extract(value,'$.labels'),json_extract(value,'$.attached')
    FROM json_each(?) WHERE ${gate}
    ON CONFLICT(snapshot,id) DO UPDATE SET sender=excluded.sender,address=excluded.address,subject=excluded.subject,
      date=excluded.date,day=excluded.day,url=excluded.url,labels=excluded.labels,attached=excluded.attached`)
    .bind(snapshot,JSON.stringify(data),...bindGate);
}

async function directCommitStep(env,state,job,{data=[],excluded=[],finish=null,discard=null}={}) {
  const owner=env.GMAIL_COUNTS_OWNER;
  const revision=crypto.randomUUID();
  const gate="EXISTS(SELECT 1 FROM gmail_direct_sync WHERE owner=? AND revision=?)";
  const guard=[owner,revision];
  const statements=[
    env.DB.prepare(`UPDATE gmail_direct_sync SET revision=?,job=?,cursor=?,synced_at=? WHERE owner=? AND generation=? AND revision=?
      AND EXISTS(SELECT 1 FROM gmail_direct_connection WHERE owner=? AND generation=? AND tokens IS NOT NULL)`)
      .bind(revision,finish?null:JSON.stringify(job),finish?.cursor??state.cursor,finish?.time??state.synced_at,
        owner,state.generation,state.revision,owner,state.generation),
  ];
  if(discard) {
    if(discard.full) statements.push(env.DB.prepare(`DELETE FROM mailbox_index WHERE snapshot=? AND ${gate}
      AND NOT EXISTS(SELECT 1 FROM mailbox_catalog WHERE snapshot=?)`).bind(discard.target,...guard,discard.target));
    else statements.push(env.DB.prepare(`DELETE FROM gmail_direct_changes WHERE batch=? AND ${gate}`).bind(discard.batch,...guard));
  }
  if(data.length||excluded.length) {
    if(job.full) {
      statements.push(directStoreIndex(env.DB,job.target,data,gate,guard));
      if(excluded.length) statements.push(env.DB.prepare(`DELETE FROM mailbox_index WHERE snapshot=?
        AND id IN(SELECT value FROM json_each(?)) AND ${gate}`).bind(job.target,JSON.stringify(excluded),...guard));
    } else {
      const changed=data.map(row=>({id:row.id,metadata:JSON.stringify(row)})).concat(excluded.map(id=>({id,metadata:null})));
      statements.push(env.DB.prepare(`INSERT INTO gmail_direct_changes(batch,id,metadata)
        SELECT ?,json_extract(value,'$.id'),json_extract(value,'$.metadata') FROM json_each(?) WHERE ${gate}
        ON CONFLICT(batch,id) DO UPDATE SET metadata=excluded.metadata`).bind(job.batch,JSON.stringify(changed),...guard));
    }
  }
  if(finish) {
    if(!job.full) {
      statements.push(env.DB.prepare(`INSERT INTO mailbox_index(snapshot,id,sender,address,subject,date,day,url,labels,attached)
        SELECT ?,id,json_extract(metadata,'$.sender'),json_extract(metadata,'$.address'),json_extract(metadata,'$.subject'),
          json_extract(metadata,'$.date'),json_extract(metadata,'$.day'),json_extract(metadata,'$.url'),
          json_extract(metadata,'$.labels'),json_extract(metadata,'$.attached')
        FROM gmail_direct_changes WHERE batch=? AND metadata IS NOT NULL AND ${gate}
        ON CONFLICT(snapshot,id) DO UPDATE SET sender=excluded.sender,address=excluded.address,subject=excluded.subject,
          date=excluded.date,day=excluded.day,url=excluded.url,labels=excluded.labels,attached=excluded.attached`)
        .bind(job.target,job.batch,...guard));
      statements.push(env.DB.prepare(`DELETE FROM mailbox_index WHERE snapshot=? AND id IN
        (SELECT id FROM gmail_direct_changes WHERE batch=? AND metadata IS NULL) AND ${gate}`)
        .bind(job.target,job.batch,...guard));
      statements.push(env.DB.prepare(`DELETE FROM gmail_direct_changes WHERE batch=? AND ${gate}`).bind(job.batch,...guard));
    }
    statements.push(env.DB.prepare(`INSERT INTO mailbox_catalog(id,snapshot,observed_at,complete,indexed,labels)
      SELECT 1,?,?,1,(SELECT COUNT(*) FROM mailbox_index WHERE snapshot=?),? WHERE ${gate}
      ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot,observed_at=excluded.observed_at,complete=1,
        indexed=excluded.indexed,labels=excluded.labels`).bind(job.target,finish.time,job.target,JSON.stringify(finish.labels),...guard));
    const counts=finish.counts;
    statements.push(env.DB.prepare(`INSERT INTO gmail_counts(id,inbox,inbox_unread,unread,observed_at,source)
      SELECT 1,?,?,?,?,'gmail' WHERE ${gate}
      ON CONFLICT(id) DO UPDATE SET inbox=excluded.inbox,inbox_unread=excluded.inbox_unread,unread=excluded.unread,
        observed_at=excluded.observed_at,source='gmail' WHERE excluded.observed_at>=gmail_counts.observed_at`)
      .bind(counts.inbox,counts.inboxUnread,counts.unread,counts.observedAt,...guard));
  }
  const output=await env.DB.batch(statements);
  return !!output[0].meta.changes;
}

async function directStartSync(gmail,catalog,cursor,reset=false) {
  const full=reset||!catalog||!directHistoryId(cursor);
  const start=full?(await gmail("profile?fields=historyId")).historyId:cursor;
  if(!directHistoryId(start)) throw new DirectGmailError(502,"provider_error");
  const batch=crypto.randomUUID();
  return {full,target:full?"gmail-"+batch:catalog.snapshot,batch,start,phase:full?"baseline":"history",processed:0};
}

async function directSyncEndpoint(env) {
  return directWithGmail(env,async access=>{
    const gmail=path=>directGoogle(directRoot+path,directGoogleOptions(access.access));
    const state=await directSyncRow(env,access.generation);
    const catalog=await mailboxCurrent(env.DB);
    let job=state.job?JSON.parse(state.job):await directStartSync(gmail,catalog,state.cursor);
    if(!job.full && job.target!==catalog?.snapshot) {
      const next=await directStartSync(gmail,catalog,null,true);
      const committed=await directCommitStep(env,state,next,{discard:job});
      return json({done:false,full:true,processed:0,waiting:!committed});
    }
    if(job.phase==="finish") {
      const [inbox,unread,labels]=await Promise.all([
        gmail("labels/INBOX?fields=messagesTotal,messagesUnread"),gmail("labels/UNREAD?fields=messagesTotal"),
        gmail("labels?fields=labels(id,name)"),
      ]);
      const list=labels.labels??[];
      const time=new Date().toISOString();
      const counts={inbox:inbox.messagesTotal,inboxUnread:inbox.messagesUnread,unread:unread.messagesTotal,observedAt:time};
      if(!validCounts(counts)||!directHistoryId(job.head)) throw new DirectGmailError(502,"provider_error");
      const finish={cursor:job.head,time,counts,labels:list.filter(label=>!mailboxExcluded.has(label.id))};
      const committed=await directCommitStep(env,state,job,{finish});
      return json({done:committed,waiting:!committed,full:job.full,processed:job.processed,lastSync:committed?time:null});
    }
    if(!job.pending) {
      const page=job.nextPage?"&pageToken="+encodeURIComponent(job.nextPage):"";
      if(job.phase==="baseline") {
        const response=await gmail("messages?maxResults=80&q="+encodeURIComponent("-in:sent -in:drafts -in:spam -in:trash")+
          "&fields=nextPageToken,messages(id)"+page);
        job.pending=(response.messages??[]).map(row=>row.id).filter(id=>mailboxId.test(id));
        job.afterPage=response.nextPageToken??null;
      } else {
        try {
          const response=await gmail("history?maxResults=20&startHistoryId="+encodeURIComponent(job.start)+page);
          job.pending=directHistoryIds(response.history);
          job.afterPage=response.nextPageToken??null;
          job.head=response.historyId;
        } catch(error) {
          if(error.status!==404) throw error;
          const reset=await directStartSync(gmail,catalog,null,true);
          const committed=await directCommitStep(env,state,reset,{discard:job});
          return json({done:false,full:true,recovering:true,processed:0,waiting:!committed});
        }
      }
    }
    const ids=job.pending.splice(0,directBatchSize);
    const records=await directBatchMetadata(gmail,access.access,ids);
    const conf=await directCrypt(env,"configuration",access.configuration,true);
    const data=[],excluded=[];
    for(const [index,id] of ids.entries()) {
      const record=records[index];
      if(record&&record.id!==id) throw new DirectGmailError(502,"provider_error");
      const row=record?directMailRecord(conf.account,record,job.target):null;
      if(row) data.push(row);
      else excluded.push(id);
    }
    job.processed+=ids.length;
    if(!job.pending.length) {
      delete job.pending;
      job.nextPage=job.afterPage;
      delete job.afterPage;
      if(!job.nextPage) job.phase=job.phase==="baseline"?"history":"finish";
    }
    const committed=await directCommitStep(env,state,job,{data,excluded});
    return json({done:false,waiting:!committed,full:job.full,processed:job.processed});
  });
}
