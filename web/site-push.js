"use strict";

const pushButton = document.querySelector("#site-push-toggle");
const pushTest = document.querySelector("#site-push-test");
const pushStatus = document.querySelector("#site-push-status");
const preferencesForm = document.querySelector("#notification-preferences");
const preferenceStatus = document.querySelector("#notification-pref-status");
let devicePushManager;
let currentPushSubscription;
let deviceRegistered;
let vapidKey;

function applicationKey(value) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
}

async function pushApi(method, data, endpoint="push") {
  const response = await fetch("/api/"+endpoint, {
    method, cache:"no-store",
    ...(data?{headers:{"Content-Type":"application/json"},body:JSON.stringify(data)}:{}),
  });
  const result = await response.json().catch(()=>null);
  if(!response.ok) throw new Error(result?.error||"No se pudo comunicar con el panel.");
  return result;
}

function renderDevicePush() {
  pushButton.textContent=deviceRegistered?"Desactivar notificaciones":"Activar notificaciones";
  pushButton.disabled=!devicePushManager || (!deviceRegistered && globalThis.Notification?.permission==="denied");
  pushTest.disabled=!deviceRegistered || !currentPushSubscription;
}

function updateUrgencyBadge(count) {
  if(!deviceRegistered) return;
  const operation=count ? navigator.setAppBadge?.(count) : navigator.clearAppBadge?.();
  operation?.catch(()=>{});
}

pushButton.addEventListener("click",async()=>{
  if(!devicePushManager) return;
  pushButton.disabled=true;pushTest.disabled=true;
  try {
    if(deviceRegistered) {
      await pushApi("DELETE",{id:deviceRegistered});
      deviceRegistered=null;
      if(currentPushSubscription) await currentPushSubscription.unsubscribe();
      currentPushSubscription=null;
      navigator.clearAppBadge?.().catch(()=>{});
      pushStatus.textContent="Avisos desactivados en este dispositivo.";
    } else {
      currentPushSubscription ||= await devicePushManager.subscribe({
        userVisibleOnly:true,applicationServerKey:applicationKey(vapidKey),
      });
      const saved=await pushApi("POST",{subscription:currentPushSubscription.toJSON()});
      deviceRegistered=saved.id;
      pushStatus.textContent="Suscripción activa en este dispositivo.";
      updateUrgencyBadge(Number(document.getElementById("home-urgent")?.dataset.count||0));
    }
  } catch(error) {
    pushStatus.textContent=globalThis.Notification?.permission==="denied"?
      "El iPhone bloquea los avisos. Revísalo en Ajustes de iOS → Notificaciones.":
      error.message||"No se pudo cambiar la suscripción.";
  } finally { renderDevicePush(); }
});

pushTest.addEventListener("click",async()=>{
  if(!deviceRegistered || !currentPushSubscription) return;
  pushTest.disabled=true;
  try {
    const result=await pushApi("POST",{subscription:currentPushSubscription.toJSON()},"push-owner-test");
    if(result.state==="accepted") pushStatus.textContent="Apple aceptó el aviso de prueba. Comprueba si aparece en el iPhone.";
    else if(result.httpStatus===404||result.httpStatus===410) {
      deviceRegistered=null;
      await currentPushSubscription.unsubscribe();
      currentPushSubscription=null;
      pushStatus.textContent="La suscripción ha caducado. Puedes activarla de nuevo.";
    } else pushStatus.textContent="Apple no confirmó el envío. Puedes volver a probar más tarde.";
  } catch(error) { pushStatus.textContent=error.message; }
  finally { renderDevicePush(); }
});

async function prepareDevicePush() {
  const installed=matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  if(!installed) {
    pushStatus.textContent="Abre Asistente Gmail desde su icono en la pantalla de inicio del iPhone para activar los avisos.";
    return;
  }
  try {
    const {publicKey}=await pushApi("GET");
    const registration="serviceWorker" in navigator ? await navigator.serviceWorker.register("/sw.js") : null;
    devicePushManager=window.pushManager || registration?.pushManager;
    if(!devicePushManager) throw new Error("Web Push no está disponible en este dispositivo.");
    vapidKey=publicKey;
    currentPushSubscription=await devicePushManager.getSubscription();
    if(currentPushSubscription) {
      const status=await pushApi("POST",{subscription:currentPushSubscription.toJSON()},"push-device");
      deviceRegistered=status.id;
    }
    pushStatus.textContent=deviceRegistered?"Suscripción activa en este dispositivo.":
      globalThis.Notification?.permission==="denied"?"Revisa el permiso en Ajustes de iOS → Notificaciones.":
      "Los avisos están desactivados en este dispositivo.";
    updateUrgencyBadge(Number(document.getElementById("home-urgent")?.dataset.count||0));
  } catch(error) { pushStatus.textContent=error.message||"No se pudo verificar la suscripción."; }
  finally { renderDevicePush(); }
}
function applyPushVisibility() {
  const elements=preferencesForm.elements;
  document.getElementById("quiet-options").hidden=!elements.namedItem("quiet").checked;
  document.getElementById("daily-options").hidden=!elements.namedItem("daily").checked;
}
if(preferencesForm) preferencesForm.addEventListener("change",applyPushVisibility);
function showPushPreferences(prefs) {
  for(const input of preferencesForm.elements) {
    if(!Object.hasOwn(prefs,input.name)) continue;
    if(input.type==="checkbox") input.checked=prefs[input.name];
    else input.value=prefs[input.name];
  }
  applyPushVisibility();
}
async function loadPushPreferences() {
  const submit=preferencesForm.querySelector("button[type=submit]");
  submit.disabled=true;
  try {
    showPushPreferences(await pushApi("GET",null,"notification-preferences"));
    submit.disabled=false;
  } catch(error) { preferenceStatus.textContent=error.message; }
}
preferencesForm.addEventListener("submit",async event=>{
  event.preventDefault();
  const submit=preferencesForm.querySelector("button[type=submit]");
  submit.disabled=true;
  const prefs={};
  for(const input of preferencesForm.elements) {
    if(!input.name) continue;
    prefs[input.name]=input.type==="checkbox"?input.checked:input.name==="repeat"?Number(input.value):input.value;
  }
  try {
    showPushPreferences(await pushApi("POST",prefs,"notification-preferences"));
    preferenceStatus.textContent="Preferencias guardadas.";
  } catch(error) { preferenceStatus.textContent=error.message; }
  finally { submit.disabled=false; }
});

const pushLocation=new URLSearchParams(location.search);
if(pushLocation.get("aviso")==="prueba03" || (pushLocation.get("aviso")==="prueba04b"&&!pushLocation.get("correo"))) {
  document.querySelector("#push-control-notice").hidden=false;
  history.replaceState(null,"","/");
}
if(pushLocation.get("vista")==="revision") {
  changeView("review");
  history.replaceState(null,"","/");
}
prepareDevicePush();
loadPushPreferences();
