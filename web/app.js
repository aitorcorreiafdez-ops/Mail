"use strict";

const samples = [
  { id: "benefit", subject: "Tu encuesta incluye puntos del club", reason: "Vigencia del incentivo sin confirmar.", example: "El mensaje ofrece puntos por valorar una visita. Solicita revisión." },
  { id: "offer", subject: "Oferta comercial de primavera", reason: "Ejemplo de publicidad con fecha de fin explícita.", example: "El descuento ficticio ya terminó. Puedes probar una decisión." },
];
const descriptions = { keep: "Conservar", pending: "Pendiente", trash: "Proponer Papelera" };
const key = "asistente-gmail-private-simulation-v1";
const date = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit" });
const time = new Intl.DateTimeFormat("es-ES", { timeZone: "Europe/Madrid", hour: "2-digit", minute: "2-digit" });
const feedback = document.querySelector("#feedback");

function load() {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "{}");
    return {
      records: Array.isArray(value.records) ? value.records : [],
      drafts: Array.isArray(value.drafts) ? value.drafts : [],
    };
  } catch {
    return { records: [], drafts: [] };
  }
}

const legacy = load();
const importButton = document.querySelector("#import-legacy");
const storageStatus = document.querySelector("#storage-status");
let state = { records: [], drafts: [], latest: {} };
let busy = false;
let available = false;
let retry;

function inform(message) {
  feedback.textContent = message;
  feedback.hidden = !message;
}

function setStorageStatus(message, ready) {
  storageStatus.textContent = message;
  available = ready;
  document.querySelector("#rule-form button").disabled = !ready || busy;
  importButton.disabled = !ready || busy;
}

async function exchange(operations) {
  const options = operations ? {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operations }),
  } : {};
  const response = await fetch("/api/demo", { ...options, cache: "no-store", redirect: "error" });
  const data = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(data?.records) || !Array.isArray(data?.drafts)) {
    throw new Error(data?.error || "No se pudo abrir el guardado con esta sesión.");
  }
  state = data;
}

async function run(work, success) {
  if (busy) return false;
  busy = true;
  inform("");
  setStorageStatus("Conectando con la base alojada…", available);
  render();
  try {
    await work();
    setStorageStatus("Conectado. Los cambios se guardan para esta cuenta.", true);
    if (success) inform(success);
    return true;
  } catch (error) {
    setStorageStatus("La base alojada no se pudo confirmar.", available);
    inform(error.message);
    return false;
  } finally {
    busy = false;
    setStorageStatus(storageStatus.textContent, available);
    render();
  }
}

function save(operation, success) {
  const signature = JSON.stringify(operation);
  if (retry?.signature !== signature) retry = { signature, id: crypto.randomUUID() };
  return run(() => exchange([{ ...operation, id: retry.id }]), success).then(saved => {
    if (saved) retry = undefined;
    return saved;
  });
}

function legacyOperations() {
  const source = localStorage.getItem(key + "-import-source") || crypto.randomUUID();
  localStorage.setItem(key + "-import-source", source);
  return [
    ...legacy.records.flatMap((record, index) => {
      const at = new Date(record?.at);
      if (!samples.some(sample => sample.id === record?.id)
          || !Object.hasOwn(descriptions, record.decision) || !Number.isFinite(at.valueOf())) return [];
      return [{ id: source + "-r-" + index, kind: "decision", sample: record.id,
        value: record.decision, at: at.toISOString() }];
    }),
    ...legacy.drafts.flatMap((value, index) => typeof value === "string" && value.trim()
      ? [{ id: source + "-d-" + index, kind: "draft", value: value.slice(0, 700) }] : []),
  ];
}

function node(tag, value, css) {
  const element = document.createElement(tag);
  if (value) element.textContent = value;
  if (css) element.className = css;
  return element;
}

const spanishInteger = new Intl.NumberFormat("es-ES", { useGrouping: "always" });
function interfaceIcon(name, label) {
  const ns = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(ns, "svg");
  icon.setAttribute("class", "icon");
  icon.setAttribute(label ? "aria-label" : "aria-hidden", label || "true");
  if (label) icon.setAttribute("role", "img");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", "/icons.svg#" + name);
  icon.append(use);
  return icon;
}
function senderDisplayName(value) {
  const full = (value || "").trim();
  const name = full.includes("<") ? full.slice(0, full.lastIndexOf("<")).trim().replace(/^"|"$/g, "") : full;
  return name && !name.includes("@") ? name : full.match(/[\w.+-]+@[\w.-]+\.[\w-]+/)?.[0] || "Sin remitente";
}
const homeDate = document.querySelector("#home-date");
if (homeDate) homeDate.textContent = new Intl.DateTimeFormat("es-ES", {
  timeZone:"Europe/Madrid",weekday:"long",day:"numeric",month:"long",
}).format(new Date());

function changeView(name) {
  const target = document.getElementById(name);
  if (!target || !target.classList.contains("view")) return;
  for (const view of document.querySelectorAll(".view")) view.hidden = view !== target;
  for (const button of document.querySelectorAll("nav [data-view]")) {
    const selected = button.dataset.view === (name === "rules" ? "status" : name);
    button.classList.toggle("selected", selected);
    if (selected) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  inform("");
  if (name === "history") { showSenderHistory(); showMailboxActivity(); }
  if (name === "review") showWorkReview();
  if (name === "rules" && typeof loadMailboxRules==="function") loadMailboxRules();
  window.scrollTo(0, 0);
  const heading = target.querySelector("h1");
  if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
}

function render() {
  const latest = new Map(Object.entries(state.latest || {}));
  const sampleList = document.querySelector("#samples");
  sampleList.replaceChildren();
  for (const sample of samples) {
    const article = node("article", "", "card");
    article.append(node("h3", sample.subject), node("p", sample.example), node("p", sample.reason));
    const controls = node("div", "", "row");
    for (const [value, label] of Object.entries(descriptions)) {
      const selected = latest.get(sample.id) === value;
      const button = node("button", label, "btn neutral" + (selected ? " chosen" : ""));
      button.type = "button";
      button.setAttribute("aria-pressed", String(selected));
      button.disabled = !available || busy;
      button.onclick = async () => {
        if (selected) return;
        await save({ kind: "decision", sample: sample.id, value }, "Decisión simulada guardada en Sites.");
        document.getElementById(sample.id + "-" + value)?.focus();
      };
      button.id = sample.id + "-" + value;
      controls.append(button);
    }
    article.append(controls);
    sampleList.append(article);
  }
  const filter = document.querySelector("#filter").value;
  const history = document.querySelector("#entries");
  history.replaceChildren();
  for (const record of [...state.records].reverse()) {
    const at = new Date(record.at);
    const sample = samples.find(item => item.id === record.id);
    if (!sample || !Object.hasOwn(descriptions, record.decision) || Number.isNaN(at.valueOf()) || (filter && date.format(at) !== filter)) continue;
    const article = node("article", "", "card entry");
    article.append(node("h3", sample.subject), node("p", descriptions[record.decision]),
      node("time", date.format(at) + " · " + time.format(at) + " (Madrid)"));
    history.append(article);
  }
  if (!history.childElementCount) history.append(node("p", "Sin decisiones de prueba para esta fecha.", "quiet"));
  const drafts = document.querySelector("#drafts");
  drafts.replaceChildren();
  for (const draft of [...state.drafts].reverse()) {
    if (typeof draft !== "string") continue;
    const article = node("article", "", "card compact");
    article.append(node("p", draft));
    drafts.append(article);
  }
  if (!drafts.childElementCount) drafts.append(node("p", "Todavía no hay borradores.", "quiet"));
}

document.addEventListener("click", event => {
  const button = event.target.closest("button[data-view]");
  if (!button) return;
  if (button.dataset.target === "sender-history-date") {
    document.getElementById("sender-history-date").value = date.format(new Date());
  }
  changeView(button.dataset.view);
  if (button.dataset.reviewFilter) {
    document.getElementById("triage-filter").value = button.dataset.reviewFilter;
    renderTriage();
  }
  if (button.dataset.target) requestAnimationFrame(() => {
    document.getElementById(button.dataset.target)?.closest("form, .section-top, label")?.scrollIntoView({block:"center"});
  });
});
document.querySelector("#filter").addEventListener("change",()=>{render();showMailboxActivity();});
let mailboxActivityRequest=0;
async function showMailboxActivity() {
  const request=++mailboxActivityRequest;
  const root=document.getElementById("mailbox-activity");
  if(!root) return;
  const selected=document.getElementById("filter").value;
  try {
    const response=await fetch("/api/mailbox/activity"+(selected?"?date="+selected:""),{cache:"no-store"});
    if(!response.ok) throw new Error();
    const {actions}=await response.json();
    if(request!==mailboxActivityRequest) return;
    const names={keep:"Conservar",trash:"Eliminación en simulación",attention:"Estado de atención",priority:"Prioridad corregida"};
    root.replaceChildren(...actions.map(item=>{
      const row=node("article","","card");
      row.append(node("h3",names[item.action]||"Decisión"),node("p",spanishInteger.format(item.count)+(item.count===1?" mensaje · ":" mensajes · ")+madrid.format(new Date(item.at)),"quiet"));
      return row;
    }));
    if(!actions.length) root.append(node("p","No hay decisiones nuevas para esta vista.","quiet"));
  } catch {
    if(request===mailboxActivityRequest) root.replaceChildren(node("p","No se pudo consultar el historial de decisiones.","quiet"));
  }
}
document.querySelector("#rule-form").addEventListener("submit", async event => {
  event.preventDefault();
  const field = document.querySelector("#instruction");
  const value = field.value.trim();
  if (!value || !available || busy) return;
  const saved = await save({ kind: "draft", value }, "Borrador guardado en Sites. Sigue sin activar.");
  if (saved && field.value.trim() === value) field.value = "";
});
for (const selector of ["#refresh", "#refresh-status"]) {
  document.querySelector(selector).addEventListener("click", () => run(() => exchange(), "Datos actualizados."));
}
importButton.hidden = !legacy.records.length && !legacy.drafts.length;
importButton.addEventListener("click", async () => {
  const imported = await run(async () => {
    const operations = legacyOperations();
    for (let index = 0; index < operations.length; index += 50) {
      await exchange(operations.slice(index, index + 50));
    }
    localStorage.removeItem(key);
  }, "Datos locales importados en Sites.");
  if (imported) importButton.hidden = true;
});
run(() => exchange());

const madrid = new Intl.DateTimeFormat("es-ES", {
  timeZone: "Europe/Madrid", dateStyle: "medium", timeStyle: "short",
});

function gmailMessageLink(value) {
  try {
    const link = new URL(value);
    if (link.origin === "https://mail.google.com" && link.pathname === "/mail/u/"
        && !link.username && !link.password && /^#all\/[a-z0-9_-]{1,128}$/i.test(link.hash)) return link.href;
  } catch {
    return null;
  }
  return null;
}

function showPriority(priority) {
  const message = document.querySelector("#gmail-priority-status");
  const list = document.querySelector("#gmail-priority-list");
  list.replaceChildren();
  if (!priority || !Array.isArray(priority.messages)) return;
  const scanTime = madrid.format(new Date(priority.observedAt));
  const scope = priority.limited ? " · revisión limitada" : "";
  const summary = priority.messages.length
    ? "Posibles urgencias"
    : "No se detectaron posibles urgencias en la muestra";
  message.textContent = summary + " · " + scanTime + " (Madrid)" + scope;
  for (const candidate of priority.messages) {
    const href = gmailMessageLink(candidate.url);
    if (!href) continue;
    const article = node("article", "", "card");
    const label = node("a", "Abrir en Gmail", "text-button mail-link");
    label.setAttribute("href", href);
    label.target = "_blank";
    label.rel = "noopener noreferrer";
    article.append(node("h3", candidate.subject || "(Sin asunto)"), node("p", candidate.reason), label);
    list.append(article);
  }
}

const gmailStatuses = new Map([
  ["updated", "Gmail consultado en solo lectura."],
  ["partial", "Contadores actualizados. La revisión de posibles urgencias no se completó."],
  ["unavailable", "Falta configurar el acceso de Google para este sitio."],
  ["denied", "La consulta de Gmail no recibió el permiso de solo lectura."],
  ["account", "La cuenta autorizada no coincide con la cuenta de Gmail de este panel."],
  ["retry", "La sesión de autorización venció. Vuelve a pulsar Consultar Gmail."],
  ["failed", "No se pudo completar la consulta directa. Se conserva la consulta anterior."],
]);

async function showGmailCounts() {
  const status = document.querySelector("#gmail-counts-status");
  const connection = document.querySelector("#gmail-connection-status");
  const result = gmailStatuses.get(new URLSearchParams(window.location?.search).get("gmail"));
  if (result) {
    const notice = document.querySelector("#gmail-query-status");
    notice.textContent = result;
    notice.hidden = false;
    window.history?.replaceState(null, "", "/");
  }
  try {
    const response = await fetch("/api/gmail-counts", { cache: "no-store", redirect: "error" });
    if (!response.ok) throw new Error("Gmail counts unavailable");
    const { counts, priority, directAvailable } = await response.json();
    document.querySelector("#gmail-query").hidden = !directAvailable;
    connection.textContent = directAvailable
      ? "Puedes iniciar una consulta de solo lectura desde Inicio."
      : "La consulta directa requiere configurar un cliente OAuth de Google y dar tu consentimiento.";
    showPriority(priority);
    if (!counts) {
      status.textContent = "Todavía no hay una consulta de Gmail guardada.";
      return;
    }
    for (const [selector, value] of [
      ["#gmail-inbox", counts.inbox], ["#gmail-inbox-unread", counts.inboxUnread], ["#gmail-unread", counts.unread],
    ]) {
      document.querySelector(selector).textContent = spanishInteger.format(value);
    }
    const when = madrid.format(new Date(counts.observedAt));
    status.textContent = "Contadores consultados · " + when;
  } catch {
    status.textContent = "No se pudo consultar la última actualización de Gmail.";
    connection.textContent = "No se pudo confirmar el acceso de esta sesión a Gmail.";
  }
}
showGmailCounts();

const senderForm = document.querySelector("#sender-form");
const senderStatus = document.querySelector("#sender-status");
const senderButton = senderForm.querySelector("button");
let senderBusy = false;

function showSenderRules(rules) {
  const list = document.querySelector("#sender-list");
  list.replaceChildren();
  for (const item of rules) {
    const article = node("article", "", "card");
    article.append(node("h3", item.address), node("p", item.content),
      node("p", item.exceptions ? "Conservar: " + item.exceptions : "Se aplican las protecciones generales."),
      node("span", "Pendiente de activación", "badge"));
    list.append(article);
  }
}

async function updateSenders(body) {
  if (senderBusy) return false;
  senderBusy = true;
  senderButton.disabled = true;
  try {
    const options = body ? { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body) } : {};
    const response = await fetch("/api/sender-rules", { ...options, cache: "no-store", redirect: "error" });
    const data = await response.json().catch(() => null);
    if (!response.ok || !Array.isArray(data?.rules)) throw new Error(data?.error || "No se pudo consultar la lista de remitentes.");
    showSenderRules(data.rules);
    senderStatus.textContent = body ? "Remitente guardado como borrador." :
      data.rules.length ? "" : "Todavía no has añadido direcciones.";
    return true;
  } catch (error) {
    senderStatus.textContent = error.message;
    return false;
  } finally {
    senderBusy = false;
    senderButton.disabled = false;
  }
}

senderForm.addEventListener("submit", async event => {
  event.preventDefault();
  const address = document.querySelector("#sender-address").value;
  const content = document.querySelector("#sender-content").value;
  const exceptions = document.querySelector("#sender-exceptions").value || "";
  if (await updateSenders({ address, content, exceptions })) senderForm.reset();
});
updateSenders();

const senderHistoryDate = document.querySelector("#sender-history-date");
let senderHistoryRequest = 0;
async function showSenderHistory() {
  const requestId = ++senderHistoryRequest;
  const status = document.querySelector("#sender-history-status");
  const list = document.querySelector("#sender-history-list");
  status.textContent = "Consultando historial por remitente…";
  list.replaceChildren();
  const query = senderHistoryDate.value ? "?date=" + encodeURIComponent(senderHistoryDate.value) : "";
  try {
    const response = await fetch("/api/sender-history" + query, { cache: "no-store", redirect: "error" });
    const data = await response.json();
    if (!response.ok || !Array.isArray(data.senders)) throw new Error("History unavailable");
    if (requestId !== senderHistoryRequest) return;
    status.textContent = data.senders.length ? "" : "Aún no hay traslados automáticos registrados" +
      (query ? " para esta fecha." : ".");
    for (const item of data.senders) {
      const article = node("article", "", "card");
      const total = item.total === 1 ? "1 mensaje" : item.total + " mensajes";
      article.append(node("h3", item.address),
        node("p", total + " · último traslado " + madrid.format(new Date(item.lastAt)) + " (Madrid)"));
      list.append(article);
    }
  } catch {
    if (requestId === senderHistoryRequest) status.textContent = "No se pudo consultar el historial por remitente.";
  }
}
senderHistoryDate.addEventListener("change", showSenderHistory);

async function showWorkReview() {
  const status = document.querySelector("#work-review-status");
  const list = document.querySelector("#work-review-list");
  try {
    const response = await fetch("/api/work-review", { cache: "no-store", redirect: "error" });
    const data = await response.json();
    if (!response.ok || !Array.isArray(data.reviews)) throw new Error("Review unavailable");
    list.replaceChildren();
    status.textContent = data.reviews.length ? "" : "Todavía no hay mensajes reales clasificados.";
    for (const entry of data.reviews) {
      const card = node("article", "", "card");
      const href = gmailMessageLink(entry.url);
      card.append(node("p", entry.category, "kicker"), node("h3", entry.title), node("p", entry.reason));
      if (entry.reconciled) card.append(node("p", "Clasificación automática contrastada. Conservar por ahora."));
      if (!entry.complete) card.append(node("p", "Contenido incompleto. Conservar."));
      if (href) {
        const link = node("a", "Abrir en Gmail", "text-button mail-link");
        link.setAttribute("href", href);
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        card.append(link);
      }
      list.append(card);
    }
  } catch {
    status.textContent = "No se pudo consultar la última revisión.";
  }
}
