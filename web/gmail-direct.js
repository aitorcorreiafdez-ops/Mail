"use strict";

const directPanel = document.getElementById("gmail-direct-panel");
const directForm = document.getElementById("gmail-direct-setup");
const directConsent = document.getElementById("gmail-direct-consent");
const directConnectButton = document.getElementById("gmail-direct-connect");
const directControls = document.getElementById("gmail-direct-controls");
const directStatus = document.getElementById("gmail-direct-status");
const directSyncButtons = [...document.querySelectorAll("[data-gmail-refresh]")];
let directBrowserState;
let directStatusRequest;
let directSyncRun;

async function directApi(path,data,signal) {
  const response=await fetch("/api/gmail/direct/"+path,{cache:"no-store",signal,
    ...(data===undefined?{}:{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data)})});
  const result=await response.json().catch(()=>null);
  if(!response.ok||!result) {
    const error=new Error(result?.error||"La consulta a Gmail no está disponible.");
    error.code=result?.code;
    throw error;
  }
  return result;
}

function renderDirectState(value) {
  directBrowserState=value;
  directForm.hidden=!value.available||value.configured;
  directConsent.hidden=!value.available||!value.configured||value.connected;
  document.getElementById("gmail-direct-edit").hidden=!value.configured||value.connected;
  directControls.hidden=!value.connected;
  document.getElementById("gmail-direct-uri").textContent=value.callback||"";
  directStatus.textContent=!value.available?"La configuración segura todavía no está disponible.":
    value.connected?"Gmail conectado en solo lectura.":
    value.configured?"Revisa el permiso y autoriza la cuenta en Google.":
    "Añade las credenciales de tu cliente OAuth para conectar tu buzón.";
  for(const button of directSyncButtons) button.hidden=!value.connected;
}

function refreshDirectState() {
  if(!directStatusRequest) directStatusRequest=directApi("status").then(value=>{
    renderDirectState(value);
    return value;
  }).finally(()=>{directStatusRequest=null;});
  return directStatusRequest;
}

directForm.addEventListener("submit",async event=>{
  event.preventDefault();
  const button=directForm.querySelector("button");
  const values=Object.fromEntries(new FormData(directForm));
  button.disabled=true;
  try {
    await directApi("settings",values);
    directForm.reset();
    await refreshDirectState();
  } catch(error) {
    directForm.elements.namedItem("secret").value="";
    directStatus.textContent=error.message;
  } finally { button.disabled=false; }
});

document.getElementById("gmail-direct-edit").addEventListener("click",()=>{
  directForm.hidden=false;
  directForm.querySelector("input").focus();
});
directConsent.addEventListener("submit",async event=>{
  event.preventDefault();
  directConnectButton.disabled=true;
  try {
    const result=await directApi("connect",{consent:directConsent.querySelector("input").checked});
    const redirect=new URL(result.redirect);
    if(redirect.origin!=="https://accounts.google.com") throw new Error("No se pudo verificar el destino de Google.");
    location.assign(redirect.href);
  } catch(error) {
    directStatus.textContent=error.message;
    directConnectButton.disabled=false;
  }
});
document.getElementById("gmail-direct-disconnect").addEventListener("click",async event=>{
  if(!window.confirm("¿Desconectar Gmail y revocar el permiso de lectura?"))return;
  event.currentTarget.disabled=true;
  try {
    const outcome=await directApi("disconnect",{});
    await refreshDirectState();
    if(!outcome.revoked) directStatus.textContent="Gmail se ha desconectado del panel. Google no confirmó la revocación. Puedes quitar el acceso desde tu cuenta de Google.";
  } catch(error) { directStatus.textContent=error.message; }
  finally { document.getElementById("gmail-direct-disconnect").disabled=false; }
});

async function syncDirectMailbox(manual=false) {
  if(directSyncRun) return directSyncRun;
  directSyncRun=(async()=>{
    const connection=await refreshDirectState();
    if(!connection.connected||(!manual&&!connection.syncPending&&connection.lastSync&&Date.now()-Date.parse(connection.lastSync)<300_000))return;
    if(manual) for(const button of directSyncButtons) button.disabled=true;
    const hint=document.getElementById("gmail-direct-sync-status");
    const mailboxHint=document.getElementById("mailbox-sync-coverage");
    const say=text=>{hint.textContent=text;mailboxHint.textContent=text;};
    say("Actualizando correo…");
    for(let page=0;page<250;page++) {
      if(document.hidden&&page>0) return;
      const result=await directApi("sync",{});
      if(result.done) {
        directBrowserState.lastSync=result.lastSync;
        directBrowserState.syncPending=false;
        say("Correo actualizado.");
        if(typeof loadMailbox==="function"&&typeof mailboxViewState!=="undefined"&&mailboxViewState.loaded) await loadMailbox(0);
        await showGmailCounts();
        return;
      }
      if(result.full) say(result.processed?"Preparando el índice · "+spanishInteger.format(result.processed)+" revisados":"Preparando el índice…");
      if(result.waiting) await new Promise(resolve=>setTimeout(resolve,300));
    }
    say("La actualización sigue pendiente. Puedes continuarla al volver al panel.");
  })().catch(error=>{
    document.getElementById("gmail-direct-sync-status").textContent=error.message;
    document.getElementById("mailbox-sync-coverage").textContent="Actualización pendiente.";
    if(error.code==="not_connected") void refreshDirectState().catch(()=>{});
  }).finally(()=>{
    directSyncRun=null;
    for(const button of directSyncButtons) button.disabled=false;
  });
  return directSyncRun;
}
for(const button of directSyncButtons) button.addEventListener("click",()=>void syncDirectMailbox(true));

const directRenderingTags=new Set(["p","div","span","br","hr","b","strong","i","em","u","s","code","pre","blockquote",
  "ul","ol","li","table","thead","tbody","tr","td","th","h1","h2","h3","h4","a"]);
function renderedDirectNodes(nodes) {
  const result=document.createDocumentFragment();
  for(const item of nodes??[]) {
    if(typeof item==="string") { result.append(document.createTextNode(item));continue; }
    if(!directRenderingTags.has(item?.tag)) continue;
    const child=document.createElement(item.tag);
    if(item.tag==="a" && typeof item.href==="string" && /^(https?:\/\/|mailto:)/i.test(item.href)) {
      child.href=item.href;
      child.target="_blank";
      child.rel="noopener noreferrer";
    }
    child.append(renderedDirectNodes(item.children));
    result.append(child);
  }
  return result;
}

async function renderDirectMail(item,details,started,isCurrent,signal) {
  try {
    const reply=await directApi("message?id="+encodeURIComponent(item.id),undefined,signal);
    if(!isCurrent()) return true;
    const display=node("div","","gmail-body");
    const html=reply.parts.find(part=>part.format==="html"&&part.nodes.length);
    const plain=reply.parts.find(part=>part.format==="text"&&part.text.trim());
    if(html) display.append(renderedDirectNodes(html.nodes));
    else if(plain) display.append(node("pre",plain.text));
    if(html&&plain) {
      const alternative=node("details");
      alternative.append(node("summary","Versión en texto"),node("pre",plain.text));
      display.append(alternative);
    }
    for(const part of reply.parts.filter(part=>part!==html&&part!==plain)) {
      const alternative=node("details");
      alternative.append(node("summary","Otra parte del mensaje"));
      alternative.append(part.format==="html"?renderedDirectNodes(part.nodes):node("pre",part.text));
      display.append(alternative);
    }
    if(reply.incomplete) display.append(node("p","Algunas partes no están disponibles en el panel.","quiet"));
    if(reply.attachments.length) {
      const attachments=node("div","","gmail-attachments");
      for(const file of reply.attachments) {
        const link=node("a",file.name,"btn neutral");
        link.href="/api/gmail/direct/attachment?"+new URLSearchParams({id:item.id,part:file.partId});
        link.setAttribute("download","");
        attachments.append(link);
      }
      display.append(attachments);
    }
    const metric=node("span","","quiet gmail-reading-time");
    metric.hidden=!html&&!plain;
    display.append(metric);
    details.replaceChildren(display);
    requestAnimationFrame(()=>requestAnimationFrame(()=>{
      if(isCurrent()) metric.textContent="Tiempo de apertura · "+
        new Intl.NumberFormat("es-ES",{maximumFractionDigits:2}).format((performance.now()-started)/1000)+" s";
    }));
    return true;
  } catch(error) {
    if(error.code==="not_connected") {
      const link=node("button","Ir a Ajustes","btn neutral");
      link.type="button";
      link.addEventListener("click",()=>{mailboxMessageDialog.close();changeView("status");directPanel.scrollIntoView({block:"start"});});
      if(isCurrent()) {
        const assisted=node("details");
        const tryAssisted=node("button","Solicitar lectura asistida","btn neutral");
        tryAssisted.type="button";
        tryAssisted.addEventListener("click",()=>void readMailboxBody(item,mailboxMessageDisplay,details));
        assisted.append(node("summary","Lectura asistida temporal"),node("p","Requiere que se atienda la solicitud.","quiet"),tryAssisted);
        details.replaceChildren(node("p","Conecta Gmail para leer el texto aquí.","quiet"),link,assisted);
      }
      return false;
    }
    if(isCurrent()&&!signal.aborted) details.replaceChildren(node("p",error.message,"quiet"));
    return true;
  }
}

const directLocation=new URLSearchParams(location.search);
const directReturn=directLocation.get("conexion");
if(directReturn) {
  changeView("status");
  history.replaceState(null,"","/");
}
refreshDirectState().then(value=>{
  const resultText={
    activa:"Gmail conectado. Puedes abrir correos desde el panel.",
    cancelada:"La autorización se canceló.",
    cuenta:"Google devolvió una cuenta distinta de la indicada.",
    permiso:"Google no concedió solo lectura con renovación.",
    sesion:"La sesión de autorización venció. Vuelve a conectar Gmail desde aquí.",
    error:"No se pudo completar la conexión con Google.",
  };
  if(directReturn&&resultText[directReturn]) directStatus.textContent=resultText[directReturn];
  if(value.connected&&!document.hidden) void syncDirectMailbox();
}).catch(error=>{directStatus.textContent=error.message;});
document.addEventListener("visibilitychange",()=>{
  if(!document.hidden&&directBrowserState?.connected) void syncDirectMailbox();
});
