const directHtmlTags=new Set(["p","div","span","br","hr","b","strong","i","em","u","s","code","pre","blockquote",
  "ul","ol","li","table","thead","tbody","tr","td","th","h1","h2","h3","h4","a"]);
const directHtmlExcluded=new Set(["script","style","iframe","frame","object","embed","svg","math","head","template",
  "img","picture","source","video","audio","form","input","button","textarea","select"]);
const directMaxAttachment=8*1024*1024;

function directSafeLink(value) {
  try {
    const url=new URL(value);
    return ["https:","http:","mailto:"].includes(url.protocol)&&!url.username&&!url.password?url.href:null;
  } catch { return null; }
}

function directSafeHtml(html) {
  let remaining=6000;
  let truncated=false;
  function convert(item,depth) {
    if(--remaining<0||depth>45) {truncated=true;return [];}
    if(item.nodeName==="#text") return item.value?[item.value]:[];
    const tag=item.tagName;
    if(directHtmlExcluded.has(tag)||item.attrs?.some(attr=>attr.name==="hidden"||attr.name==="aria-hidden"&&attr.value==="true")) return [];
    const children=(item.childNodes??[]).flatMap(child=>convert(child,depth+1));
    if(!directHtmlTags.has(tag)) return children;
    const link=tag==="a" && directSafeLink(item.attrs?.find(attr=>attr.name==="href")?.value);
    return [{tag:tag==="a"&&!link?"span":tag,children,...(link?{href:link}:{})}];
  }
  return {nodes:convert(mailboxParseHtml(html),0),truncated};
}

function directHeader(part,name) {
  const values=part?.headers;
  return Array.isArray(values)?values.find(h=>h.name?.toLowerCase()===name)?.value??"":"";
}

function directDecodedHeader(payload,name) {
  return directHeader(payload,name).replace(/(\?=)\s+(=\?)/g,"$1$2")
    .replace(/=\?([\w.-]+)\?([QB])\?([^?]*)\?=/gi,(word,charset,encoding,encoded)=>{
      try {
        const bytes=encoding.toLowerCase()==="b"?mailboxUnb64(encoded):
          Uint8Array.from(encoded.replace(/_/g," ").replace(/=([0-9a-f]{2})/gi,(_,hex)=>String.fromCharCode(parseInt(hex,16))),c=>c.charCodeAt(0));
        return new TextDecoder(charset).decode(bytes);
      } catch { return word; }
    });
}

function directPartText(part,base64) {
  const declared=directHeader(part,"content-type").match(/charset\s*=\s*["']?([a-z0-9._-]+)/i)?.[1];
  let decoder;
  try { decoder=new TextDecoder(declared||"utf-8"); } catch { decoder=new TextDecoder(); }
  return decoder.decode(mailboxUnb64(base64));
}

function directMessageParts(payload) {
  const parts=[],attachments=[];
  let incomplete=false;
  let limit=400_000;
  function extract(part,depth) {
    if(!part||depth>24) { incomplete=true;return; }
    const mime=(part.mimeType||"").toLowerCase();
    const id=part.body?.attachmentId;
    const filename=mailboxString(part.filename,240);
    const partId=String(part.partId??"");
    const disposition=directHeader(part,"content-disposition");
    const attachment=!!filename||/^attachment\b/i.test(disposition);
    if((attachment||id&&!mime.startsWith("text/"))&&/^[\w.-]{0,80}$/.test(partId)) {
      attachments.push({partId,name:filename||"Adjunto",size:Number(part.body?.size)||0});
      return;
    }
    if(["text/plain","text/html"].includes(mime)&&typeof part.body?.data==="string") {
      const encoded=part.body.data;
      if(encoded.length>limit) {incomplete=true;return;}
      limit-=encoded.length;
      const content=directPartText(part,encoded);
      if(mime==="text/html") {
        const {nodes,truncated}=directSafeHtml(content);
        if(truncated) incomplete=true;
        parts.push({format:"html",nodes});
      } else parts.push({format:"text",text:content});
      return;
    }
    if(["text/plain","text/html"].includes(mime)&&part.body?.size) incomplete=true;
    for(const child of part.parts??[]) extract(child,depth+1);
  }
  extract(payload,0);
  return {parts,attachments,incomplete:incomplete||!parts.length};
}

async function directIndexed(env,id) {
  if(typeof id!=="string"||!mailboxId.test(id)) throw new DirectGmailError(404,"not_available");
  const catalog=await mailboxCurrent(env.DB);
  if(!catalog||!(await env.DB.prepare("SELECT id FROM mailbox_index WHERE snapshot=? AND id=?").bind(catalog.snapshot,id).first())) {
    throw new DirectGmailError(404,"not_available");
  }
}

async function directWithGmail(env,operation) {
  let access=await directAccess(env);
  try { return await operation(access); }
  catch(error) {
    if(error.status!==401) throw error;
    access=await directAccess(env,true);
    return await operation(access);
  }
}

async function directReadMessage(env,url) {
  const id=url.searchParams.get("id");
  await directIndexed(env,id);
  const started=Date.now();
  const message=await directWithGmail(env,async ({access})=>{
    const auth=directGoogleOptions(access);
    const fetched=await directGoogle(directRoot+"messages/"+id+"?format=full&fields=id,payload",auth);
    if(fetched.id!==id) throw new DirectGmailError(404,"not_available");
    const external=[];
    const examine=part=>{
      if(!part) return;
      if(external.length<2&&["text/plain","text/html"].includes(part.mimeType)&&!part.filename&&
         /^[\w-]{1,2048}$/.test(part.body?.attachmentId??"")&&part.body.size>0&&part.body.size<170000) external.push(part);
      for(const child of part.parts??[]) examine(child);
    };
    examine(fetched.payload);
    await Promise.all(external.map(async part=>{
      const response=await directGoogle(directRoot+"messages/"+id+"/attachments/"+part.body.attachmentId,auth).catch(()=>null);
      if(typeof response?.data==="string") part.body.data=response.data;
    }));
    return fetched;
  });
  if(message.id!==id) throw new DirectGmailError(404,"not_available");
  return json({...directMessageParts(message.payload),providerMs:Date.now()-started});
}

function directFindPart(payload,id) {
  if(String(payload?.partId??"")===id && (payload?.filename||payload?.body?.attachmentId||
      /^attachment\b/i.test(directHeader(payload,"content-disposition")))) return payload;
  for(const child of payload?.parts??[]) {
    const result=directFindPart(child,id);
    if(result) return result;
  }
  return null;
}

async function directReadAttachment(env,url) {
  const id=url.searchParams.get("id"), partId=url.searchParams.get("part");
  await directIndexed(env,id);
  if(typeof partId!=="string"||!/^[\w.-]{0,80}$/.test(partId)) throw new DirectGmailError(404,"not_available");
  return directWithGmail(env,async ({access})=>{
    const auth=directGoogleOptions(access);
    const message=await directGoogle(directRoot+"messages/"+id+"?format=full&fields=id,payload",auth);
    const part=message.id===id?directFindPart(message.payload,partId):null;
    if(!part||!part.body) throw new DirectGmailError(404,"not_available");
    if(part.body.size>directMaxAttachment) throw new DirectGmailError(413,"too_large");
    const attachmentId=part.body.attachmentId;
    let data=part.body.data;
    if(attachmentId&&/^[\w-]{1,2048}$/.test(attachmentId)) {
      data=(await directGoogle(directRoot+"messages/"+id+"/attachments/"+attachmentId,auth)).data;
    }
    if(typeof data!=="string") throw new DirectGmailError(404,"not_available");
    if(data.length>Math.ceil(directMaxAttachment*4/3)+4) throw new DirectGmailError(413,"too_large");
    const name=mailboxString(part.filename,200)||"adjunto";
    return new Response(mailboxUnb64(data),{headers:{...PRIVATE_HEADERS,"Content-Type":"application/octet-stream",
      "Content-Disposition":"attachment; filename*=UTF-8''"+encodeURIComponent(name).replace(/['()*]/g,char=>"%"+char.charCodeAt(0).toString(16)),
      "Content-Security-Policy":"default-src 'none'; sandbox"}});
  });
}
