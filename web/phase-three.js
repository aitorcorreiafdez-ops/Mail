"use strict";

const triageValues = new Map([
  ["decision", ["Conservar", "Autorizar su traslado a Papelera", "Decidir más adelante", "Proponer una nueva regla"]],
  ["attention", ["Pendiente", "Atendido", "Aplazado", "No requiere atención"]],
  ["priority", ["Urgente", "Importante", "Normal"]],
]);
const triageDate = new Intl.DateTimeFormat("es-ES", {
  timeZone: "Europe/Madrid", dateStyle: "medium", timeStyle: "short",
});
let triageData;
let triageSaving = false;
let triagePending = new Map();

function triageStatus(id, value) {
  document.getElementById(id).textContent = value;
}

function triageLink(item) {
  const href = gmailMessageLink(item.url);
  if (!href) return null;
  const link = node("a", "Abrir en Gmail", "text-button mail-link");
  link.setAttribute("href", href);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function triageValuesFor(item) {
  const saved = triageData.decisions.filter(entry => entry.messageId === item.id && (!item.manualDates?.[entry.kind] || entry.at>item.manualDates[entry.kind]));
  return new Map(saved.map(entry => [entry.kind, entry.value]));
}

function triageAttentionFor(item,manual) {
  if(manual.has("attention")) return manual.get("attention");
  if(manual.has("priority")&&manual.get("priority")!=="Normal"&&item.attention==="No requiere atención"&&
      !item.manualDates?.attention) return "Pendiente";
  return item.attention;
}

function triageCard(item, editable) {
  const active = triageValuesFor(item);
  const article = node("article", "", "card triage-card");
  const info = node("div", "", "triage-info");
  info.append(node("p", (active.get("priority") || item.priority) + " · " + triageAttentionFor(item,active), "kicker"),
    node("h3", item.subject), node("p", (item.displaySender||senderDisplayName(item.sender)) + " · " + triageDate.format(new Date(item.date)), "quiet"));
  const open = node("button", "", "icon-button");
  open.type = "button";
  open.setAttribute("aria-label", "Abrir ficha de correo");
  open.append(interfaceIcon("chevron"));
  open.addEventListener("click", () => showMailboxMessage(item.id, false, item));
  article.append(info, open);
  if (!editable) return article;
  const details = node("details");
  details.append(node("summary", "Decisiones y clasificación"), node("p", item.summary), node("p", item.reason));
  if (item.possibleUrgency) details.append(node("p", "Posible urgencia. Confirma el contexto antes de actuar."));
  if (item.action) details.append(node("p", "Acción posible: " + item.action));
  if (item.deadline) details.append(node("p", "Fecha límite: " + item.deadline + " (Madrid)"));
  details.append(node("p", "Vigencia: " + item.validity + " · Análisis: " + item.integrity));
  const link = triageLink(item);
  if (link) details.append(link);
  if (item.discrepancies?.length) details.append(node("p", "Origen: " + item.origin + " · " + item.processor));
  article.append(details);
  for (const [kind, options] of triageValues) {
    const label = node("label", kind === "decision" ? "Decisión" : kind === "priority" ? "Prioridad" : "Atención");
    const select = node("select");
    select.append(new Option("Sin cambios", ""));
    for (const option of options) select.append(new Option(option, option));
    select.value = triagePending.get(item.id + kind)?.value || "";
    select.addEventListener("change", () => {
      const key = item.id + kind;
      if (!select.value) triagePending.delete(key);
      else triagePending.set(key, { id: crypto.randomUUID(), messageId: item.id, kind, value: select.value });
      document.querySelector("#triage-save").disabled = !triagePending.size;
    });
    label.append(select);
    details.append(label);
  }
  return article;
}

function renderTriage() {
  if (!triageData) return;
  const cases = triageData.cases;
  const view = document.getElementById("triage-filter").value;
  const needingDecision = row => {
    const saved = triageValuesFor(row).get("decision");
    return saved ? ["Decidir más adelante", "Proponer una nueva regla"].includes(saved) :
      row.conservation === "Pendiente de decisión";
  };
  const priority = row => {
    const saved = triageValuesFor(row);
    return (saved.get("priority") || row.priority) !== "Normal" &&
      triageAttentionFor(row,saved) === "Pendiente";
  };
  const prioritized = cases.filter(priority);
  const priorityOf = row => triageValuesFor(row).get("priority") || row.priority;
  const urgent = prioritized.filter(row => priorityOf(row) === "Urgente");
  const important = prioritized.filter(row => priorityOf(row) === "Importante");
  const pending = cases.filter(needingDecision);
  const reminders = cases.filter(row => (row.deadline && priority(row) && row.validity !== "Caducado") ||
    ((triageValuesFor(row).get("attention") || row.attention)==="Aplazado" && row.snoozeUntil));
  for (const [id, rows] of [["home-urgent",urgent],["home-important",important],["home-pending",pending],["home-reminders",reminders]]) {
    triageStatus(id, spanishInteger.format(rows.length));
    document.getElementById(id).toggleAttribute("data-filled", rows.length>0);
    document.getElementById(id).dataset.count=rows.length;
  }
  if(typeof updateUrgencyBadge==="function") updateUrgencyBadge(urgent.length);
  let rows = ({ all:cases, priority:prioritized, urgent, important, pending, reminders })[view] || pending;
  rows = [...rows].sort((a, b) => (a.priority === b.priority ? Date.parse(b.date) - Date.parse(a.date) :
    ["Urgente", "Importante", "Normal"].indexOf(a.priority) - ["Urgente", "Importante", "Normal"].indexOf(b.priority)));
  document.querySelector("#triage-list").replaceChildren(...rows.map(row => triageCard(row, true)));
  triageStatus("triage-status", rows.length ? rows.length + (rows.length===1?" mensaje en esta vista.":" mensajes en esta vista.") : "No hay mensajes en esta vista.");
}

async function loadTriage() {
  try {
    const response = await fetch("/api/phase3-cases", { cache: "no-store" });
    if (!response.ok) throw new Error();
    triageData = await response.json();
    renderTriage();
  } catch {
    triageStatus("triage-status", "La revisión de la muestra no está disponible.");

  }
}
document.querySelector("#triage-filter").addEventListener("change", renderTriage);
document.querySelector("#triage-save").addEventListener("click", async event => {
  if (triageSaving || !triagePending.size) return;
  triageSaving = true;
  event.target.disabled = true;
  try {
    const actions = [...triagePending.values()];
    const response = await fetch("/api/phase3-decisions", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ actions }) });
    if (!response.ok) throw new Error();
    const data = await response.json();
    triageData.decisions = data.decisions;
    for (const action of actions) {
      const key = action.messageId + action.kind;
      if (triagePending.get(key)?.id === action.id) triagePending.delete(key);
    }
    renderTriage();
    triageStatus("triage-status", "Decisiones guardadas en simulación.");
  } catch {
    triageStatus("triage-status", "No se pudo confirmar el guardado. Puedes reintentar.");
  } finally {
    triageSaving = false;
    event.target.disabled = !triagePending.size;
  }
});

let loadedRuleSource = false;
document.querySelector("#triage-rules").addEventListener("toggle", async event => {
  if (!event.target.open || loadedRuleSource) return;
  try {
    const response = await fetch("/api/phase3-rules", { cache: "no-store" });
    if (!response.ok) throw new Error();
    const data = await response.json();
    const cards = data.rules.map(rule => {
      const card = node("article", "", "card");
      card.append(node("h3", rule.company), node("p", rule.state),
        node("p", [...rule.addresses, ...rule.domains].join(" · ") || "Identidad de remitente sin verificar."),
        node("p", "Tipos autorizados: " + rule.eligible), node("p", "Protecciones y excepciones: " + rule.protected),
        node("p", rule.expiry), node("p", rule.origin + " · " + (rule.date || "Sin fecha explícita")));
      for (const [date, detail] of rule.history) card.append(node("p", date + " · " + detail));
      return card;
    });
    document.querySelector("#triage-rule-list").replaceChildren(...cards);
    triageStatus("triage-rule-original", data.source?.raw || "Sin fuente disponible.");
    triageStatus("triage-rule-version", data.version ? "Versión SHA-256 · " + data.version : "Sin versión disponible.");
    loadedRuleSource = true;
  } catch {
    triageStatus("triage-rule-version", "No se pudieron consultar las reglas.");
  }
});
loadTriage();
