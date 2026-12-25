"use strict";

const mailboxForm = document.querySelector("#mailbox-filters");
const mailboxMessageDialog = document.querySelector("#mailbox-message");
const mailboxActionDialog = document.querySelector("#mailbox-action");
const mailboxViewState = { offset:0,page:null,loaded:false,requestNumber:0,selection:new Map(), bodies:new Map(),applied:new URLSearchParams() };
const mailboxShortDate = new Intl.DateTimeFormat("es-ES",{day:"numeric",month:"short",timeZone:"Europe/Madrid"});
const mailboxDate = new Intl.DateTimeFormat("es-ES",{dateStyle:"medium",timeStyle:"short",timeZone:"Europe/Madrid"});

function mailboxEl(id) { return document.getElementById(id); }

async function mailboxApi(path, input) {
  const response = await fetch("/api/mailbox/"+path,{
    cache:"no-store", ...(input===undefined?{}:{
      method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify(input),
    }),
  });
  const result = await response.json().catch(()=>null);
  if (!response.ok || !result) throw new Error(result?.error || "No se pudo consultar el buzón.");
  return result;
}

function mailboxParams() {
  const data=Array.from(new FormData(mailboxForm)).filter(([,value])=>value);
  return new URLSearchParams(data);
}

function mailboxSay(message) { mailboxEl("mailbox-status").textContent=message; }

function mailboxSelectionText() {
  const items=mailboxViewState.page?.messages ?? [];
  const visible=items.filter(item=>mailboxViewState.selection.has(item.id)).length;
  const selected=mailboxViewState.selection.size;
  mailboxEl("mailbox-selection").textContent=selected
    ? selected+" seleccionados · "+visible+" visibles · "+(selected-visible)+" fuera de esta página."
    : "Ningún mensaje seleccionado.";
  mailboxEl("mailbox-selection-bar").hidden=!selected;
  for(const button of document.querySelectorAll("[data-mailbox-bulk]")) button.disabled=!selected;
}

function mailboxOpenDialog(dialog) { if(!dialog.open) dialog.showModal(); }

function mailboxMeta(item) {
  const tags=[];
  tags.push(item.labels.includes("INBOX")?"Recibidos":"Archivado");
  tags.push(item.labels.includes("UNREAD")?"Sin leer":"Leído");
  if(item.priority) tags.push(item.priority);
  if(item.attached) tags.push("Adjuntos");
  if(item.attention) tags.push(item.attention);
  return tags.join(" · ");
}

function mailboxRow(item) {
  const unread=item.labels.includes("UNREAD");
  const selected=mailboxViewState.selection.has(item.id);
  const article=node("article","", "mailbox-row"+(unread?" is-unread":"")+(selected?" is-selected":""));
  const check=node("input");
  check.type="checkbox";
  check.checked=selected;
  const checkArea=node("label","","row-select");
  checkArea.append(check);
  check.setAttribute("aria-label","Seleccionar "+item.subject);
  check.addEventListener("change",()=>{
    if(check.checked) mailboxViewState.selection.set(item.id,item);
    else mailboxViewState.selection.delete(item.id);
    article.classList.toggle("is-selected",check.checked);
    mailboxSelectionText();
  });
  const button=node("button","","mailbox-message-button");
  button.type="button";
  const sender=node("span","","mailbox-sender");
  if(unread) sender.append(node("i","","row-dot"));
  sender.append(document.createTextNode(item.displaySender||senderDisplayName(item.sender)));
  const markers=node("span","","row-markers");
  if(item.priority==="Urgente"||item.priority==="Importante") {
    const mark=interfaceIcon(item.priority==="Urgente"?"urgent":"star",item.priority);
    mark.classList.add(item.priority==="Urgente"?"mark-urgent":"mark-important");
    markers.append(mark);
  }
  if(item.attached) markers.append(interfaceIcon("clip","Adjuntos"));
  markers.append(node("span",unread?"Sin leer":"Leído","sr-only"));
  button.append(sender,node("small",mailboxShortDate.format(new Date(item.date)),"mailbox-row-date"),
    node("span",item.subject,"mailbox-subject"),markers);
  button.addEventListener("click",()=>showMailboxMessage(item.id));
  article.append(checkArea,button);
  return article;
}

function drawMailbox() {
  const data=mailboxViewState.page;
  if(!data) return;
  mailboxEl("mailbox-rows").replaceChildren(...data.messages.map(mailboxRow));
  if(data.catalog){
    mailboxEl("mailbox-freshness").textContent=spanishInteger.format(data.catalog.indexed)+(data.catalog.indexed===1?" mensaje":" mensajes");
  }
  const labels=mailboxEl("mailbox-label");
  if(labels.options.length===1 && data.catalog) {
    for(const label of data.catalog.labels) labels.add(new Option(label.name,label.id));
  }
  const groupField=mailboxEl("mailbox-group");
  groupField.replaceChildren(new Option("Elige un remitente",""));
  for(const group of data.groups) groupField.add(new Option(group.address+" · "+group.count,group.address));
  mailboxEl("mailbox-prev").disabled=data.offset<=0;
  mailboxEl("mailbox-next").disabled=data.offset+data.messages.length>=data.count;
  mailboxEl("mailbox-visible").disabled=!data.messages.length;
  mailboxEl("mailbox-all").disabled=!data.count;
  mailboxEl("mailbox-select-group").disabled=!data.groups.length;
  mailboxSay(data.count ? (data.offset+1)+"–"+(data.offset+data.messages.length)+" de "+data.count+" resultados." :
    data.catalog?"No hay correos con estos filtros.":"Todavía no se ha importado el índice.");
  mailboxSelectionText();
}

async function showMailboxSyncCoverage() {
  const hint=mailboxEl("mailbox-sync-coverage");
  if(!hint) return;
  try {
    const status=await mailboxApi("sync");
    if(!status.available) {
      hint.textContent="Todavía no hay una revisión de Gmail guardada.";
      return;
    }
    const last=status.lastArrivalsAt;
    if(typeof directBrowserState!=="undefined"&&directBrowserState?.connected&&directBrowserState.lastSync) {
      const elapsed=Date.now()-Date.parse(directBrowserState.lastSync);
      hint.textContent="Actualizado · "+mailboxDate.format(new Date(directBrowserState.lastSync))+
        (elapsed>=3600000?" · Puede estar desactualizado":"");
      return;
    }
    hint.textContent=last ? "Consulta parcial · "+mailboxDate.format(new Date(last)) : "Correo pendiente de actualizar.";
  } catch {
    hint.textContent="No se pudo comprobar la fecha de la última sincronización.";
  }
}

async function loadMailbox(offset=mailboxViewState.offset, filters=mailboxViewState.applied) {
  const serial=++mailboxViewState.requestNumber;
  mailboxSay("Cargando correo…");
  const params=new URLSearchParams(filters);
  params.set("offset",String(offset));
  try {
    const data=await mailboxApi("list?"+params);
    if(serial!==mailboxViewState.requestNumber) return;
    mailboxViewState.page=data;mailboxViewState.offset=data.offset;mailboxViewState.loaded=true;mailboxViewState.applied=new URLSearchParams(filters);
    drawMailbox();
    if(offset===0) void showMailboxSyncCoverage();
  } catch(error) {
    if(serial===mailboxViewState.requestNumber) mailboxSay(error.message);
  }
}

const mailboxFilterSheet=mailboxEl("mailbox-filter-sheet");
const mailboxSelectSheet=mailboxEl("mailbox-select-sheet");
mailboxForm.addEventListener("submit",event=>{event.preventDefault();loadMailbox(0,mailboxParams());});
mailboxEl("mailbox-open-filters").addEventListener("click",()=>mailboxOpenDialog(mailboxFilterSheet));
mailboxEl("mailbox-open-selection").addEventListener("click",()=>mailboxOpenDialog(mailboxSelectSheet));
mailboxEl("mailbox-apply-filters").addEventListener("click",()=>{mailboxFilterSheet.close();loadMailbox(0,mailboxParams());});
mailboxEl("mailbox-reset-filters").addEventListener("click",()=>{mailboxForm.reset();mailboxFilterSheet.close();loadMailbox(0,mailboxParams());});
mailboxEl("mailbox-prev").addEventListener("click",()=>loadMailbox(Math.max(0,mailboxViewState.offset-30)));
mailboxEl("mailbox-next").addEventListener("click",()=>loadMailbox(mailboxViewState.offset+30));
mailboxEl("mailbox-clear").addEventListener("click",()=>{mailboxViewState.selection.clear();drawMailbox();});
mailboxEl("mailbox-visible").addEventListener("click",()=>{
  for(const item of mailboxViewState.page.messages) mailboxViewState.selection.set(item.id,item);
  drawMailbox();
  mailboxSelectSheet.close();
});

async function selectMailboxMatches(group) {
  const params=new URLSearchParams(mailboxViewState.applied);
  params.set("selection","1");
  if(group) params.set("group",group);
  try {
    const data=await mailboxApi("list?"+params);
    for(const item of data.selection) mailboxViewState.selection.set(item.id,item);
    drawMailbox();
    mailboxSelectSheet.close();
    mailboxSay("Se añadieron "+data.count+" resultados de "+(group?"ese remitente.":"toda la búsqueda."));
  } catch(error) { mailboxSay(error.message); }
}
mailboxEl("mailbox-all").addEventListener("click",()=>selectMailboxMatches(""));
mailboxEl("mailbox-select-group").addEventListener("click",()=>{
  const group=mailboxEl("mailbox-group").value;
  if(group) selectMailboxMatches(group);
  else mailboxSay("Elige un remitente del grupo.");
});

let mailboxMessageDisplay=0;
let mailboxDirectAbort;

async function readMailboxBody(item, display, details) {
  const isVisible=()=>display===mailboxMessageDisplay && mailboxMessageDialog.open;
  const loading=node("div","","body-loading");
  loading.setAttribute("role","status");
  loading.append(node("span","","spinner"),node("span","Solicitando el cuerpo del mensaje…","quiet"));
  details.replaceChildren(loading);
  try {
    let known=mailboxViewState.bodies.get(item.id);
    if(!known) {
      if(!window.crypto?.subtle) throw new Error("Este navegador no admite la lectura cifrada.");
      known={ pending:(async()=>{
        const keys=await crypto.subtle.generateKey({name:"ECDH",namedCurve:"P-256"},false,["deriveBits"]);
        const bytes=new Uint8Array(await crypto.subtle.exportKey("raw",keys.publicKey));
        const publicKey=btoa(String.fromCharCode(...bytes)).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"");
        const request=await mailboxApi("body-request",{messageId:item.id,publicKey});
        return {key:keys.privateKey,requestId:request.requestId};
      })() };
      mailboxViewState.bodies.set(item.id,known);
    }
    if(known.pending) {
      try { known=await known.pending;mailboxViewState.bodies.set(item.id,known); }
      catch(error) { mailboxViewState.bodies.delete(item.id);throw error; }
    }
    for(let attempt=0;!known.result&&isVisible()&&attempt<6;attempt++) {
      const answer=await mailboxApi("body-take",{requestId:known.requestId});
      if(answer.status==="waiting") {
        loading.lastChild.textContent=attempt>0?"La lectura sigue pendiente…":"Solicitando el cuerpo del mensaje…";
        await new Promise(resolve=>setTimeout(resolve,2500));
        continue;
      }
      if(answer.status!=="ready") {
        mailboxViewState.bodies.delete(item.id);
        throw new Error("La solicitud venció. Puedes volver a abrir el correo.");
      }
      const decode=s=>Uint8Array.from(atob(s.replaceAll("-","+").replaceAll("_","/")),char=>char.charCodeAt(0));
      const remote=await crypto.subtle.importKey("raw",decode(answer.answer.publicKey),
        {name:"ECDH",namedCurve:"P-256"},false,[]);
      const secret=await crypto.subtle.deriveBits({name:"ECDH",public:remote},known.key,256);
      const aes=await crypto.subtle.importKey("raw",await crypto.subtle.digest("SHA-256",secret),"AES-GCM",false,["decrypt"]);
      const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:decode(answer.answer.iv)},aes,decode(answer.answer.data));
      known.result=JSON.parse(new TextDecoder().decode(plain));
      delete known.key;
      setTimeout(()=>mailboxViewState.bodies.delete(item.id),600000);
    }
    if(!isVisible()) return;
    if(!known.result) {
      const again=node("button","Comprobar lectura","btn neutral");
      again.type="button";
      again.addEventListener("click",()=>readMailboxBody(item,display,details));
      details.replaceChildren(node("p","La lectura sigue pendiente en el asistente. Puedes consultar el mensaje ahora en Gmail.","quiet"),again);
      return;
    }
    details.replaceChildren(node("p",known.result.complete?"Cuerpo del correo":"Hay partes del correo no disponibles","quiet"));
    for(const missing of known.result.missing) details.append(node("p",missing));
    const preferred=known.result.parts.find(part=>part.mime==="text/plain"&&part.text.trim()) ?? known.result.parts[0];
    if(preferred?.text) details.append(node("pre",preferred.text));
    const alternatives=known.result.parts.filter(part=>part!==preferred&&part.text.trim()!==preferred?.text.trim());
    if(alternatives.length) {
      const extra=node("details");
      extra.append(node("summary","Otras partes del mensaje"),...alternatives.map(part=>node("pre",part.text)));
      details.append(extra);
    }
  } catch(error) {
    if(isVisible()) details.replaceChildren(node("p",error.message,"quiet"));
  }
}

async function showMailboxMessage(id,fromNotice=false,fallback=null) {
  const display=++mailboxMessageDisplay;
  const started=performance.now();
  mailboxDirectAbort?.abort();
  const request=new AbortController();
  mailboxDirectAbort=request;
  const section=mailboxEl("mailbox-message-content");
  section.replaceChildren(node("p","Abriendo mensaje…","quiet"));
  mailboxOpenDialog(mailboxMessageDialog);
  try {
    const item=await mailboxApi("message?id="+encodeURIComponent(id)).catch(error=>{
      if(fallback) return {...fallback,labels:[],unindexed:true};
      throw error;
    });
    if(display!==mailboxMessageDisplay||!mailboxMessageDialog.open) return;
    section.replaceChildren();
    const heading=node("div","","message-details");
    if(fromNotice) heading.append(node("p",fromNotice==="test"?"Aviso simulado vinculado a un mensaje real.":"Aviso del asistente","kicker"));
    heading.append(node("h2",item.subject),node("p",item.sender,"quiet"));
    const facts=node("div","","message-facts");
    facts.append(node("span",mailboxDate.format(new Date(item.date))),node("strong",item.priority||"Normal"));
    if(!item.unindexed) facts.append(node("span",mailboxMeta({...item,priority:null})));
    heading.append(facts);
    const reason=item.review?.reason||item.reason||item.profile?.reason;
    if(reason) heading.append(node("p",reason,"quiet"));
    if(item.review?.possibleUrgency||item.possibleUrgency) heading.append(node("p","Posible urgencia · pendiente de revisión","mailbox-protected"));
    const action=item.review?.action||item.action;
    const deadline=item.review?.deadline||item.deadline;
    if(action||deadline) {
      const context=node("div","","card");
      if(action) context.append(node("p","Posible actuación · "+action));
      if(deadline) context.append(node("p","Fecha límite · "+deadline+" (Madrid)"));
      heading.append(context);
    }
    if(item.snoozeUntil) heading.append(node("p","Aplazado hasta "+mailboxDate.format(new Date(item.snoozeUntil)),"quiet"));
    if(item.decision&&item.decision!=="Conservar") heading.append(node("p",item.decision));
    section.append(heading);
    const toolbar=node("div","","message-toolbar");
    function actionButton(action,label,value,glyph,css="neutral") {
      const button=node("button","","btn "+css);
      button.type="button";
      button.append(interfaceIcon(glyph),document.createTextNode(label));
      button.addEventListener("click",()=>{mailboxMessageDialog.close();showMailboxAction(action,[item.id],value);});
      return button;
    }
    if(!item.unindexed) {
      const keep=actionButton("keep",item.decision==="Conservar"?"Conservado":"Conservar",null,"check");
      keep.disabled=item.decision==="Conservar";
      toolbar.append(keep,actionButton("trash","Eliminar",null,"trash","danger"),
        actionButton("attention","Atendido","Atendido","check"));
    }
    const href=gmailMessageLink(item.url);
    if(href) {
      const link=node("a","","btn neutral");
      link.append(interfaceIcon("external"),document.createTextNode("Abrir en Gmail"));
      link.href=href;link.target="_blank";link.rel="noopener noreferrer";
      toolbar.append(link);
    }
    if(!item.unindexed) {
      const more=node("details");
      more.append(node("summary","Más acciones"));
      const actions=node("div","","row");
      actions.append(actionButton("attention","Aplazar","Aplazado","clock"),
        actionButton("priority","Corregir prioridad",item.priority,"star"),
        actionButton("priority","Marcar como no importante","Normal","star"));
      more.append(actions);toolbar.append(more);
    }
    section.append(toolbar);
    const body=node("section","","message-body");
    const details=node("div");
    body.append(node("h3",item.attached?"Mensaje con adjuntos":"Cuerpo del mensaje"),details);
    section.append(body);
    if(!item.unindexed) {
      const isCurrent=()=>display===mailboxMessageDisplay&&mailboxMessageDialog.open;
      const progress=node("div","","body-loading");
      progress.append(node("span","","spinner"),node("span","Cargando mensaje…","quiet"));
      progress.setAttribute("role","status");
      details.append(progress);
      if(typeof renderDirectMail==="function") {
        void renderDirectMail(item,details,started,isCurrent,request.signal);
      } else void readMailboxBody(item,display,details);
    }
    else details.append(node("p","Este mensaje se puede consultar en Gmail.","quiet"));
  } catch(error) {
    if(display===mailboxMessageDisplay) section.replaceChildren(node("p",error.message));
  }
}

mailboxMessageDialog.addEventListener("close",()=>{if(!mailboxMessageDialog.open) mailboxDirectAbort?.abort();});

let mailboxActionContext;
const mailboxActionTitles={ trash:"Eliminar correo",keep:"Conservar",priority:"Corregir prioridad",attention:"Cambiar atención" };
const mailboxScopes=[
  ["single","Eliminar solo este correo","Afecta únicamente al mensaje seleccionado.","mail"],
  ["existing","Eliminar otros correos similares","Busca mensajes equivalentes que ya existen en el buzón.","layers"],
  ["future","Eliminar y crear una regla automática","Incluye el correo seleccionado y autoriza futuros equivalentes tras confirmar.","edit"],
  ["both","Eliminar similares y crear una regla automática","Incluye mensajes equivalentes existentes y futuros.","review"],
];
function mailboxChoiceValue() {
  return mailboxEl("mailbox-operation-scope").querySelector("input:checked")?.value || "single";
}
function renderMailboxChoices(scope,choices) {
  for(const row of scope.querySelectorAll(".scope-option")) row.remove();
  if(choices.length===1) return;
  for(const [index,[value,label,description,glyph]] of choices.entries()) {
    const option=node("label","","scope-option");
    const icon=node("span","","tile-icon");
    icon.append(interfaceIcon(glyph));
    const text=node("div");
    text.append(node("strong",label),node("p",description));
    const radio=node("input");
    radio.type="radio";radio.name="mailbox-scope";radio.value=value;radio.checked=index===0;
    radio.addEventListener("change",resetMailboxPlan);
    option.append(icon,text,radio);scope.append(option);
  }
}
function showMailboxAction(action,ids,value) {
  mailboxActionContext={action,ids:[...ids],eventId:crypto.randomUUID(),plan:null,revision:0};
  mailboxEl("mailbox-action-title").textContent=mailboxActionTitles[action];
  const scope=mailboxEl("mailbox-operation-scope");
  let choices=[];
  if(action==="trash"&&ids.length===1) choices=mailboxScopes;
  if(action==="priority"&&ids.length===1) choices=[
    ["single","Solo este correo","Guardar este cambio individual.","mail"],
    ["future","También futuros equivalentes","Guardar una regla independiente de prioridad.","star"],
  ];
  renderMailboxChoices(scope,choices);
  scope.hidden=!choices.length;
  mailboxEl("mailbox-op-priority-label").hidden=action!=="priority";
  mailboxEl("mailbox-op-attention-label").hidden=action!=="attention";
  mailboxEl("mailbox-op-priority").value=value&&action==="priority"?value:"Normal";
  mailboxEl("mailbox-op-attention").value=value&&action==="attention"?value:"Atendido";
  mailboxEl("mailbox-op-snooze").value="60";
  mailboxEl("mailbox-op-keyword").value="";
  mailboxEl("mailbox-op-note").value="";
  mailboxEl("mailbox-action-status").textContent="";
  resetMailboxPlan();
  mailboxOpenDialog(mailboxActionDialog);
}

function resetMailboxPlan() {
  if(!mailboxActionContext) return;
  const mode=mailboxChoiceValue();
  mailboxEl("mailbox-extra-conditions").hidden=mode==="single";
  mailboxEl("mailbox-op-snooze-label").hidden=mailboxActionContext.action!=="attention"||mailboxEl("mailbox-op-attention").value!=="Aplazado";
  mailboxEl("mailbox-plan-result").replaceChildren();
  mailboxEl("mailbox-confirmation").hidden=true;
  mailboxEl("mailbox-confirm-protected-label").hidden=true;
  mailboxEl("mailbox-confirm-protected").checked=false;
  mailboxEl("mailbox-confirm-agree").checked=false;
  mailboxEl("mailbox-preview").textContent=mailboxActionContext.action==="trash"&&mode!=="single"?
    "Revisar antes de eliminar":"Continuar";
  mailboxEl("mailbox-agreement-label").hidden=false;
  mailboxEl("mailbox-confirm").textContent="Confirmar y registrar";
  mailboxActionContext.plan=null;
  mailboxActionContext.revision++;
}

for(const id of ["mailbox-op-priority","mailbox-op-attention","mailbox-op-snooze","mailbox-op-keyword","mailbox-op-note"]) {
  mailboxEl(id).addEventListener("input",resetMailboxPlan);
}
for(const button of document.querySelectorAll("[data-mailbox-bulk]")) {
  button.addEventListener("click",()=>showMailboxAction(button.dataset.mailboxBulk,[...mailboxViewState.selection.keys()]));
}
for(const button of document.querySelectorAll("[data-mailbox-close]")) {
  button.addEventListener("click",()=>button.closest("dialog").close());
}

mailboxEl("mailbox-preview").addEventListener("click",async event=>{
  if(!mailboxActionContext)return;
  const context=mailboxActionContext;
  const revision=context.revision;
  const input={ action:context.action,ids:context.ids,eventId:context.eventId,mode:mailboxChoiceValue(),
    snoozeMinutes:Number(mailboxEl("mailbox-op-snooze").value),
    value:context.action==="priority"?mailboxEl("mailbox-op-priority").value:
      context.action==="attention"?mailboxEl("mailbox-op-attention").value:null,
    keyword:mailboxEl("mailbox-op-keyword").value,note:mailboxEl("mailbox-op-note").value};
  event.target.disabled=true;
  const status=mailboxEl("mailbox-action-status");
  status.textContent="Calculando alcance…";
  try {
    const plan=await mailboxApi("preview",input);
    if(mailboxActionContext!==context||context.revision!==revision) return;
    context.plan={input,plan};
    const root=mailboxEl("mailbox-plan-result");
    root.replaceChildren(node("h3",plan.count+(plan.count===1?" mensaje afectado":" mensajes afectados")));
    if(plan.equivalentCriteria) {
      const criteria=plan.equivalentCriteria;
      root.append(node("p","Coincidencia por dirección y contenido revisado."),
        node("p",criteria.address+" · "+criteria.explanation),node("p",plan.alternatives));
    }
    if(plan.protectedCount) root.append(node("p",plan.protectedCount+
      " protegidos o sin análisis suficiente. Una autorización individual no altera las protecciones futuras.","mailbox-protected"));
    const list=node("ul","","mailbox-plan-list");
    for(const item of plan.affected) {
      const entry=node("li");
      entry.append(node("strong",item.subject),node("p",item.sender+" · "+mailboxDate.format(new Date(item.date))));
      if(item.protection) entry.append(node("p",item.protection,"mailbox-protected"));
      list.append(entry);
    }
    root.append(list);
    mailboxEl("mailbox-confirm-agree").checked=false;
    mailboxEl("mailbox-confirm-protected").checked=false;
    mailboxEl("mailbox-confirm-protected-label").hidden=!plan.protectedCount;
    const simple=input.action==="trash"&&input.mode==="single"&&plan.count===1&&!plan.protectedCount;
    mailboxEl("mailbox-agreement-label").hidden=simple;
    if(simple) mailboxEl("mailbox-confirm").textContent="Confirmar simulación";
    mailboxEl("mailbox-confirmation").hidden=false;
    status.textContent="Revisa el alcance antes de confirmar.";
  } catch(error) { status.textContent=error.message; }
  finally { event.target.disabled=false; }
});

mailboxEl("mailbox-confirm").addEventListener("click",async event=>{
  const snapshot=mailboxActionContext?.plan;
  if(!snapshot) return;
  const confirmProtected=mailboxEl("mailbox-confirm-protected").checked;
  const confirmed=mailboxEl("mailbox-agreement-label").hidden||mailboxEl("mailbox-confirm-agree").checked;
  const status=mailboxEl("mailbox-action-status");
  if(!confirmed || snapshot.plan.protectedCount&&!confirmProtected) {
    status.textContent="Confirma el alcance y la advertencia de los mensajes protegidos.";
    return;
  }
  event.target.disabled=true;
  try {
    const result=await mailboxApi("confirm",{...snapshot.input,confirmed,confirmProtected,fingerprint:snapshot.plan.fingerprint});
    for(const item of snapshot.plan.affected) mailboxViewState.selection.delete(item.id);
    mailboxActionDialog.close();
    if(mailboxViewState.loaded) await loadMailbox();
    mailboxSay("Guardado en simulación · "+result.saved+(result.saved===1?" mensaje":" mensajes")+(result.rule?" y una regla.":"."));
    if(result.rule) await loadMailboxRules();
    if(typeof loadTriage==="function") await loadTriage();
  } catch(error) { status.textContent=error.message; }
  finally {event.target.disabled=false;}
});

async function loadMailboxRules() {
  const root=mailboxEl("mailbox-rules");
  try {
    const history=await mailboxApi("rules");
    root.replaceChildren();
    const latest=new Map(history.slice().reverse().map(item=>[item.id,item]));
    if(!latest.size) root.append(node("p","Ninguna regla de preferencia confirmada.","quiet"));
    for(const record of [...latest.values()].reverse()) {
      const rule=record.rule;
      const card=node("article","","card");
      card.append(node("h3",record.kind==="priority"?"Regla de prioridad":"Regla de eliminación"),
        node("p",record.status+" · versión "+record.version+" · "+mailboxDate.format(new Date(record.at))),
        node("p",rule.address+" · "+rule.explanation),node("p",rule.excludes));
      const past=node("details");
      past.append(node("summary","Historial de versiones"));
      for(const older of history.filter(item=>item.id===record.id)) {
        past.append(node("p","v"+older.version+" · "+older.status+" · "+mailboxDate.format(new Date(older.at))+
          (older.rule.keyword?" · condición «"+older.rule.keyword+"»":"")));
      }
      card.append(past);
      if(record.status!=="eliminada") {
        const keyword=node("input");
        keyword.value=rule.keyword;
        keyword.placeholder="Condición adicional en el asunto";
        const note=node("input");
        note.value=rule.optionalNote||"";
        note.placeholder="Nota de la regla";
        const keywordLabel=node("label","Afinar la condición");
        keywordLabel.append(keyword);
        const noteLabel=node("label","Nota");
        noteLabel.append(note);
        card.append(keywordLabel,noteLabel);
        const controls=node("div","","row");
        for(const [label,status] of [
          ["Guardar edición",record.status],
          [record.status==="simulada"?"Desactivar":"Reactivar en simulación",record.status==="simulada"?"desactivada":"simulada"],
          ["Eliminar regla","eliminada"],
        ]) {
          const button=node("button",label,"btn neutral");
          button.type="button";
          button.addEventListener("click",async()=>{
            if(status==="eliminada"&&!window.confirm("¿Eliminar esta regla conservando su historial?")) return;
            button.disabled=true;
            try {
              await mailboxApi("rule",{id:record.id,version:record.version,status,keyword:keyword.value,note:note.value});
              await loadMailboxRules();
            } catch(error) { mailboxEl("mailbox-rules-status").textContent=error.message; }
            finally{button.disabled=false;}
          });
          controls.append(button);
        }
        card.append(controls);
      }
      root.append(card);
    }
  }catch(error){mailboxEl("mailbox-rules-status").textContent=error.message;}
}

document.querySelectorAll('[data-view="mailbox"]').forEach(button=>button.addEventListener("click",()=>{
  if(!mailboxViewState.loaded) loadMailbox(0);
}));
document.querySelectorAll('[data-view="rules"]').forEach(button=>button.addEventListener("click",loadMailboxRules));
const noticeParams=new URLSearchParams(location.search);
if(["prueba04","prueba04b","correo"].includes(noticeParams.get("aviso")) && /^[a-z0-9_-]{1,128}$/i.test(noticeParams.get("correo")||"")) {
  const id=noticeParams.get("correo");
  changeView("mailbox");
  loadMailbox(0);
  showMailboxMessage(id,noticeParams.get("aviso")==="correo"?"notice":"test");
  history.replaceState(null,"","/");
}
