const monthsEs = "enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre".split(" ");
const madridCalendar = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Madrid",
  year: "numeric", month: "2-digit", day: "2-digit" });

export function madridDay(epoch) {
  return madridCalendar.format(new Date(epoch));
}

function dateFromParts(day, month, year) {
  const string = year + "-" + String(month).padStart(2, "0") + "-" + String(day).padStart(2, "0");
  const date = new Date(string + "T00:00:00Z");
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === string ? string : null;
}

const expirationPatterns = [
  /(?:v[aá]lid[ao]s? (?:desde el \d{1,2}\/\d{1,2}\/(?:20)?\d{2} )?hasta el|(?:del \d{1,2}\/\d{1,2}\/(?:20)?\d{2} )?al|caducan? el|termina el|hasta el)\s+(\d{1,2})\/(\d{1,2})\/(20\d\d|\d\d)\b/gi,
  /(?:caducan? el|hasta el|termina el)\s+(\d{1,2}) de (enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre) de (20\d\d)\b/gi,
];

export function promotionEnd(body, receipt) {
  const ends = new Set();
  for (const [index, pattern] of expirationPatterns.entries()) {
    for (const match of body.matchAll(pattern)) {
      const [day, month, year] = match.slice(1, 4);
      const end = dateFromParts(Number(day), index ? monthsEs.indexOf(month.toLowerCase()) + 1 :
        Number(month), year.length === 2 ? 2000 + Number(year) : Number(year));
      if (end) ends.add(end);
    }
  }
  if (/(?:oferta|promoci[oó]n|disponible).{0,35}(?:termina esta noche a medianoche|solo hoy|s[oó]lo hoy)/i.test(body)) {
    ends.add(madridDay(receipt));
  }
  return ends.size === 1 ? [...ends][0] : null;
}

export function classifySample(message, rule, now) {
  const body = message.full || "";
  const receipt = Date.parse(message.date);
  const today = madridDay(now);
  const deadline = body && Number.isFinite(receipt) ? promotionEnd(body, receipt) : null;
  const advertised = /publicidad|ofertas|descuentos|promoci[oó]n|sorteo|bolet[ií]n comercial/i.test(body);
  const benefit = /cup[oó]n|cupones|saldo|puntos|regalo|descuento/i.test(body);
  const integrity = !body ? "No disponible" : message.missing.length || message.external ?
    "Parcial" : "Completo";
  const validity = deadline ? deadline >= today ? "Vigente" : "Caducado" :
    benefit ? "Desconocida" : "No aplicable";
  const protection = /confirmaci[oó]n de pago|t[uú] compra se ha realizado|tienes [\d,]+[^.]{0,28} de saldo|saldo de socio|solicitud de devoluci[oó]n|tu pedido|tu reserva|extracto de cuenta|comunicado.+actualizaci[oó]n.+contrato|cuenta de socio|has vuelto a sumar puntos|justificante|inicia sesi[oó]n.+verificaci[oó]n|ofertas de empleo|recursos humanos/i.test(body);
  const explicitSecurity = /(?:hemos detectado|detectamos).{0,100}(?:acceso no autorizado|inicio de sesi[oó]n sospechoso).{0,260}(?:bloquea|revoca|act[uú]a)/i.test(body);
  const urgent = explicitSecurity && now - receipt >= 0 && now - receipt < 86400000;
  const priority = urgent ? "Urgente" : protection || /cuenta|seguridad|plazo|formaci[oó]n|congreso|certificado/i.test(body)
    ? "Importante" : "Normal";
  let conservation = "Conservar";
  if (integrity !== "Completo" || (!protection && (benefit || (!rule && advertised)))) {
    conservation = "Pendiente de decisión";
  }
  // Narrow simulation only: explicit company template and an unambiguous expiry.
  const recognized =
    rule?.company === "GOIKO" && /oferta válida desde.{0,80}ambos inclusive/i.test(body) ||
    rule?.company === "INTECAT" && /promoci[oó]n v[aá]lida hasta|valor estimado de renovaci[oó]n/i.test(body);
  if (integrity === "Completo" && rule && validity === "Caducado" && !protection && recognized) {
    conservation = "Candidato a eliminación";
  }
  return { priority, conservation, attention: priority === "Normal" ? "No requiere atención" : "Pendiente",
    validity, integrity, deadline, possibleUrgency: !urgent && priority === "Importante" && /acceso|seguridad|plazo/i.test(body) };
}

export function classifyMailboxMessage(message, rule, now) {
  const baseline = classifySample(message, rule, now);
  const all = message.full || "";
  const focus = (message.body || all).slice(0,5200).toLowerCase();
  const receipt = Date.parse(message.date);
  const hours = Number.isFinite(receipt) ? (now-receipt)/3600000 : Infinity;
  const explicitSecurity = /(?:hemos detectado|detectamos).{0,100}(?:acceso no autorizado|inicio de sesi[oó]n sospechoso).{0,260}(?:bloquea|revoca|act[uú]a)/i.test(focus);
  const activeIncident = /no (?:podemos procesar|se ha podido)|incidencia|no coinciden|se encuentra agotado|no (?:se )?ha recibido/i.test(focus)
    && /responda|contacta|contacte|revisa|reembolso|seleccione/i.test(focus);
  const relevantWork = /ofertas de empleo|procesos selectivos|recursos humanos|convocatoria oficial/i.test(focus);
  const actualSecurity = /fue objeto de un ciberataque|se ha registrado tu tarjeta|acceso no autorizado/i.test(focus);
  const action = /debes |deber[aá]s |se requiere tu |responda |env[ií]a |completa el |verifica tu |act[uú]a /i.test(focus);
  const explicitDeadline = /(?:antes del|fecha l[ií]mite|plazo de presentaci[oó]n).{0,45}\d/i.test(focus);
  const critical = (explicitSecurity && hours >= 0 && hours < 24);
  const important = relevantWork || actualSecurity || activeIncident && hours < 24*21 ||
    (action && explicitDeadline && hours < 24*14);
  let priority = critical ? "Urgente" : important ? "Importante" : "Normal";
  let conservation = baseline.conservation;
  let series = null;
  let kind = "sin-clasificar";
  if (/confirmaci[oó]n de pago|tu compra se ha realizado correctamente|reembolso (?:ha sido realizado|fue exitoso)|tu (?:pedido|env[ií]o)|recogido el paquete|te enviamos.*justificantes|les enviamos.*justificantes/i.test(focus)) {
    kind = "transacción";
    conservation = "Conservar";
    series = /confirmación de pago|tu compra se ha realizado correctamente/i.test(focus) ?
      "confirmacion-pago" : /tu reembolso/i.test(focus) ? "reembolso-confirmado" :
      /ha sido entregado|figura como entregado/i.test(focus) ? "entrega-confirmada" : null;
  }
  if (/tienes [\d,]+.{0,25} de saldo|\d+ goikoins|puedes ver tu factura|cheque regalo/i.test(focus)) {
    conservation = "Conservar";
    kind = "saldo-o-beneficio";
    series = null;
  }
  if (baseline.conservation === "Candidato a eliminación" && baseline.integrity === "Completo") {
    kind = "promoción-caducada";
    series = rule?.company==="GOIKO" ? "cupon-2x1-caducado" : "plan-renove-caducado";
  }
  const education = rule?.company==="INTECAT" && /curso|educaci[oó]n|universitari/i.test(all.slice(0,9300))
    && /13\/07\/2025 hasta el 11\/10\/2025/i.test(all);
  if (education && baseline.integrity==="Completo" && baseline.deadline && baseline.validity==="Caducado"
      && !/tu compra se ha realizado|n[uú]mero de pedido|tienes .{0,12} de saldo/i.test(focus)) {
    conservation = "Candidato a eliminación";
    kind = "promoción-caducada";
    series = "intecat-educacion-caducada";
    priority = "Normal";
  }
  if (baseline.integrity!=="Completo" && kind==="promoción-caducada") {
    conservation = "Pendiente de decisión";
    series = null;
  }
  return { ...baseline, priority, conservation, kind, series,
    attention:priority==="Normal"?"No requiere atención":"Pendiente" };
}
