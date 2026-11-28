// sync.js — Sincronización entre el almacenamiento local (storage.js) y el
// servidor (api.js). Enfoque 1 ("sincronización completa"):
//   - PULL al arrancar (con internet): baja del servidor y fusiona en local
//     por updatedAt (last-write-wins). Luego refresca la UI.
//   - PUSH al registrar: la UI llama a las funciones push*; si hay internet se
//     sube al momento; si no, se ENCOLA y se sube al reconectar.
//   - COLA de pendientes en localStorage (clave propia, separada del modelo).
//
// Diseño defensivo: NADA de esto debe romper el modo local. Si el servidor no
// responde, todo sigue funcionando en local y queda pendiente de subir.

import { store, ARCHIVO_PREVIO, AGENCIAS_REF } from "./storage.js";
import * as api from "./api.js";
import { mergeServerUsers } from "./auth.js";

const QUEUE_KEY = "inv_sync_queue_v1";
const LASTSYNC_KEY = "inv_sync_last";

let _refresh = () => {};     // callback para refrescar la UI (refreshAll de app.js)
let _syncing = false;
let _onStatus = () => {};    // callback para avisar del estado (badge)
let _onError = () => {};     // callback para avisar un error de sincronización (toast)

// --- Cola de pendientes (operaciones que no se pudieron subir) ---
function readQueue() {
  try { return JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]"); } catch (e) { return []; }
}
function writeQueue(q) {
  try { localStorage.setItem(QUEUE_KEY, JSON.stringify(q)); } catch (e) {}
  _onStatus(syncStatus());
}
export function pendingCount() { return readQueue().length; }

// Encola una operación. type: 'vehicle'|'event'|'stage'|'part'|'partConteo'|'agencies'.
// key: identificador para deduplicar (p. ej. vin, numParte); los eventos NO se
// deduplican (cada uno es único por id).
function enqueue(op) {
  const q = readQueue();
  // Deduplicar por (type,key) salvo eventos: para vehicle/part basta la última versión.
  if (op.key && op.type !== "event") {
    const i = q.findIndex(x => x.type === op.type && x.key === op.key);
    if (i >= 0) { q[i] = op; writeQueue(q); return; }
  }
  q.push(op);
  writeQueue(q);
}

// --- Estado de sincronización (para el badge) ---
export function syncStatus() {
  return {
    online: navigator.onLine,
    authed: api.hasToken(),
    pending: readQueue().length,
    syncing: _syncing,
    lastSync: (() => { try { return localStorage.getItem(LASTSYNC_KEY) || ""; } catch (e) { return ""; } })(),
  };
}
export function onSyncStatus(cb) { _onStatus = cb || (() => {}); }
export function onSyncError(cb) { _onError = cb || (() => {}); }

// ===================== PUSH (subir cambios) =====================
// Las funciones push* las llama la UI tras mutar el storage. Intentan subir al
// momento; si el servidor no responde, encolan para después. NO lanzan (nunca
// deben interrumpir el flujo local).

export async function pushVehicle(vin) {
  const v = store.getVehicle(vin);
  if (!v) return;
  await trySend({ type: "vehicle", key: vin, data: v }, () => api.putVehicle(vin, v));
}
export async function pushDeleteVehicle(vin) {
  await trySend({ type: "vehicleDelete", key: vin, data: { vin } }, () => api.deleteVehicle(vin));
}
export async function pushEvent(ev) {
  await trySend({ type: "event", data: ev }, () => api.postEvent(ev));
}
export async function pushStage(vin, stage) {
  await trySend({ type: "stage", key: vin, data: { vin, stage } }, () => api.setVehicleStage(vin, stage));
}
// REFACCIONES por agencia: todas las operaciones llevan `agency`. La clave de
// deduplicación es `agency|numParte` para no colapsar la misma pieza entre dos
// agencias (p. ej. el mismo nº de parte en Auto y en Aeropuerto). El payload
// enviado incluye `agency` para que el backend (Fase B) lo persista; mientras el
// backend siga siendo global, el campo viaja como dato extra sin romper.
export async function pushPart(agency, numParte) {
  const p = store.getPart(agency, numParte);
  if (!p) return;
  const data = { ...p, agency };
  await trySend({ type: "part", key: `${agency}|${numParte}`, data }, () => api.putPart(numParte, data));
}
export async function pushParts(agency, partsArr, opts = {}) {
  // Carga masiva: se intenta en bloque; si falla, se encola como bulk.
  //   opts.resetCounts / opts.replace: ver api.bulkParts (nueva muestra rotativa).
  const data = (partsArr || []).map(p => ({ ...p, agency }));
  const o = { resetCounts: !!opts.resetCounts, replace: !!opts.replace };
  await trySend({ type: "partsBulk", key: `bulk|${agency}|${o.resetCounts ? "r" : ""}${o.replace ? "x" : ""}`, data, opts: o }, () => api.bulkParts(data, o));
}
// Conteo de una parte. Lleva la RONDA y el SELLO de la muestra rotativa: si el
// conteo se quedó en la cola y mientras tanto se generó otra muestra, el servidor
// lo rechaza (409) en vez de aplicarlo al inventario nuevo.
export async function pushPartConteo(agency, numParte, conteo, ronda = 1, sello = "") {
  await trySend(
    { type: "partConteo", key: `${agency}|${numParte}|${ronda}`, data: { numParte, conteo, agency, ronda, sello } },
    () => api.setPartConteo(numParte, conteo, agency, ronda, sello));
}
// Exhibición de una parte en un punto (fusión por punto en el servidor). Usa el
// permiso de CONTEO, así el auditor también puede registrarla.
export async function pushPartExhibicion(agency, numParte, punto, cantidad, observacion = "", sello = "") {
  await trySend(
    { type: "partExhibicion", key: `${agency}|${numParte}|${punto}`,
      data: { numParte, agency, punto, cantidad, observacion, sello } },
    () => api.setPartExhibicion(numParte, agency, punto, cantidad, observacion, sello));
}
// Sube la SESIÓN de auditoría de refacciones de una agencia (tipo, rondas,
// muestra rotativa, firmas, cierre…), para poder continuarla en otro equipo.
export async function pushPartsAudit(agency) {
  const datos = store.getPartsAudit(agency);
  const payload = { ...(datos || {}), updatedAt: new Date().toISOString() };
  // Guarda el updatedAt también en local para el last-write-wins del pull.
  store.setPartsAudit(agency, { updatedAt: payload.updatedAt });
  await trySend(
    { type: "partsAudit", key: `audit|${agency}`, data: { agency, datos: payload } },
    () => api.putPartsAudit(agency, payload));
}
export async function pushAgencies() {
  const ag = store.listAgencies();
  await trySend({ type: "agencies", key: "all", data: ag }, () => api.saveAgencies(ag));
}

// Etiqueta legible de una operación, para los avisos al usuario.
function opLabel(op) {
  switch (op && op.type) {
    case "vehicle":    return "la unidad " + (op.key || "");
    case "vehicleDelete": return "el borrado de la unidad " + (op.key || "");
    case "event":      return "un movimiento";
    case "stage":      return "la etapa de " + (op.key || "");
    case "part":       return "la refacción " + (op.key || "");
    case "partsBulk":  return `la carga de refacciones (${Array.isArray(op.data) ? op.data.length : "?"} partes)`;
    case "partConteo": return "el conteo de " + String(op.key || "").split("|").slice(0, 2).join("|");
    case "partExhibicion": return "la exhibición de " + String(op.key || "").split("|").slice(0, 2).join("|");
    case "partsAudit": return "la sesión de inventario de refacciones";
    case "agencies":   return "las agencias";
    default:           return "un cambio";
  }
}

// Intenta ejecutar una llamada; si el servidor está offline, encola la operación.
async function trySend(op, fn) {
  if (!api.hasToken()) { enqueue(op); return; }   // sin sesión de servidor → pendiente
  try {
    await fn();
  } catch (e) {
    if (e && e.offline) { enqueue(op); return; }   // sin conexión → pendiente
    // Error de la API (400/500): NO encolamos en bucle (evita colas envenenadas),
    // pero AVISAMOS al usuario para que no crea que se guardó en el servidor.
    // Incluimos el DETALLE técnico (p. ej. el error SQL del backend) para poder
    // diagnosticar errores 500 sin adivinar.
    const motivo = (e && e.message) ? e.message : "el servidor rechazó la operación";
    const det = (e && e.detail) ? ` [detalle: ${e.detail}]` : "";
    try { _onError(`No se pudo sincronizar ${opLabel(op)} con el servidor: ${motivo}${det}. El cambio quedó guardado solo en este equipo.`); } catch (e2) {}
  }
}

// Ejecuta una operación de la cola según su tipo.
async function runOp(op) {
  switch (op.type) {
    case "vehicle":    return api.putVehicle(op.data.vin, op.data);
    case "vehicleDelete": return api.deleteVehicle(op.data.vin);
    case "event":      return api.postEvent(op.data);
    case "stage":      return api.setVehicleStage(op.data.vin, op.data.stage);
    case "part":       return api.putPart(op.data.numParte, op.data);
    case "partsBulk":  return api.bulkParts(op.data, op.opts || {});
    case "partConteo": return api.setPartConteo(op.data.numParte, op.data.conteo, op.data.agency, op.data.ronda || 1, op.data.sello || "");
    case "partExhibicion": return api.setPartExhibicion(op.data.numParte, op.data.agency, op.data.punto, op.data.cantidad, op.data.observacion, op.data.sello);
    case "partsAudit": return api.putPartsAudit(op.data.agency, op.data.datos);
    case "agencies":   return api.saveAgencies(op.data);
    default: return;
  }
}

// Drena la cola de pendientes (al reconectar). Devuelve cuántas se subieron.
export async function flushQueue() {
  if (!api.hasToken()) return 0;
  let q = readQueue();
  if (!q.length) return 0;
  let done = 0;
  const rest = [];
  const rechazadas = [];
  for (const op of q) {
    try {
      await runOp(op);
      done++;
    } catch (e) {
      if (e && e.offline) { rest.push(op); continue; }   // sigue sin conexión → conservar
      // Error de la API → se descarta (no reintentar en bucle), pero SE AVISA:
      // antes se perdía en silencio y el usuario creía que se había subido.
      rechazadas.push(`${opLabel(op)}: ${(e && e.message) || "rechazado por el servidor"}`);
    }
  }
  writeQueue(rest);
  if (rechazadas.length) {
    const ej = rechazadas.slice(0, 3).join(" · ");
    try {
      _onError(`${rechazadas.length} cambio(s) pendiente(s) no se pudieron subir al servidor y quedaron solo en este equipo: ${ej}${rechazadas.length > 3 ? " …" : ""}`);
    } catch (e2) {}
  }
  return done;
}

// ===================== PULL (bajar cambios) =====================
// Baja del servidor y fusiona en local por updatedAt (last-write-wins) para
// vehículos y partes; eventos por id (idempotente); agencias por reemplazo.
export async function pullAll() {
  if (!api.hasToken()) return { ok: false, reason: "no-auth" };
  _syncing = true; _onStatus(syncStatus());
  try {
    // Primero drena lo pendiente (para no pisar cambios locales con lo viejo del server).
    await flushQueue();

    const [vehicles, parts, events, agencies, users] = await Promise.all([
      api.listVehicles().catch(() => null),
      api.listParts().catch(() => null),
      api.listEvents().catch(() => null),
      api.listAgencies().catch(() => null),
      api.listUsers().catch(() => null),
    ]);

    if (Array.isArray(vehicles)) {
      const serverVins = mergeVehicles(vehicles);
      // Sube los vehículos locales que faltan en el servidor (p. ej. registrados
      // en modo local antes de tener sesión). Resuelve "este equipo tiene más
      // que el servidor" sin intervención manual.
      pushMissingVehicles(serverVins);
    }
    // IMPORTANTE: primero bajamos la SESIÓN de inventario de refacciones (que
    // trae el sello `rotativoSesion` de la muestra activa) y DESPUÉS fusionamos
    // las partes. Así mergeParts puede usar el sello del servidor para decidir
    // qué partes viejas descartar (las que no pertenecen a la muestra vigente).
    await pullPartsAudit();
    if (Array.isArray(parts)) mergeParts(parts);
    // Usuarios: merge ADITIVO solo-metadatos (ver auth.mergeServerUsers). Nunca
    // toca credenciales locales (salt/passHash) ni borra la cuenta de emergencia.
    // El push de altas/bajas/cambios va directo desde auth.js (fire-and-forget),
    // no por la cola; aquí solo reconciliamos la lista bajada del servidor.
    if (Array.isArray(users)) {
      try { mergeServerUsers(users); } catch (e) {}
    }
    // Eventos: por ahora NO se fusionan en el pull (son históricos e inmutables y
    // storage.js no expone una inserción segura sin recalcular el estado del
    // vehículo). Se suben al registrarse (pushEvent). La fusión de históricos se
    // habilitará cuando storage exponga un insertEventRaw. `events` queda leído
    // para futura referencia sin aplicarse.
    void events;
    // Agencias: NO se pisan las locales (tienen GPS afinado). Se omiten en el pull.

    try { localStorage.setItem(LASTSYNC_KEY, new Date().toISOString()); } catch (e) {}
    _syncing = false; _onStatus(syncStatus());
    _refresh();
    return { ok: true };
  } catch (e) {
    _syncing = false; _onStatus(syncStatus());
    return { ok: false, reason: e && e.offline ? "offline" : "error", detail: e && e.message };
  }
}

// Fusión last-write-wins por updatedAt. El servidor gana solo si su updatedAt es
// más reciente que el local (o si la entidad no existe en local).
function mergeVehicles(serverList) {
  const serverVins = new Set();
  for (const sv of serverList) {
    if (!sv || !sv.vin) continue;
    serverVins.add(sv.vin);
    const local = store.getVehicle(sv.vin);
    if (!local || isNewer(sv.updatedAt, local.updatedAt)) {
      store.upsertVehicle(sv);
    }
  }
  return serverVins;
}

// Reconciliación de SUBIDA: sube al servidor los vehículos LOCALES que NO están
// en el servidor. Cubre el caso de unidades registradas en modo local (sin token)
// que nunca se subieron: al recuperar sesión, el pull las detecta y las empuja.
// No bloquea (cada push es best-effort y encola si falla).
function pushMissingVehicles(serverVins) {
  if (!(serverVins instanceof Set)) return;
  for (const v of store.listVehicles()) {
    if (!v || !v.vin) continue;
    if (!serverVins.has(v.vin)) {
      try { pushVehicle(v.vin); } catch (e) {}
    }
  }
}
// Fusión de refacciones por (agency, numParte) con REEMPLAZO por agencia.
// Antes era solo-upsert (nunca borraba), por lo que en multi-dispositivo quedaban
// "datos viejos" de muestras/inventarios anteriores. Ahora, para cada agencia que
// el servidor reporta, el inventario local de ESA agencia pasa a ser el del
// servidor: se upsertean las partes del servidor (last-write-wins por updatedAt,
// que CONSERVA los conteos locales más nuevos aún no subidos) y se ELIMINAN las
// locales que el servidor ya no tiene —salvo las que son más nuevas localmente y
// todavía no se han subido, que se re-suben en vez de borrarse—.
// `serverList` puede traer varias agencias mezcladas (api.listParts() sin filtro).
// Baja la sesión de inventario de refacciones de cada agencia y la aplica en
// local SOLO si la del servidor es más nueva (last-write-wins por updatedAt).
// Así un equipo puede CONTINUAR el rotativo iniciado en otro. No pisa una sesión
// local más reciente (p. ej. un cierre o cambio hecho aquí y aún sin subir).
async function pullPartsAudit() {
  for (const agency of AGENCIAS_REF) {
    let remota;
    try { remota = await api.getPartsAudit(agency); } catch (e) { continue; }
    if (!remota) continue;
    const local = store.getPartsAudit(agency) || {};
    // Si el servidor trae una MUESTRA ROTATIVA distinta a la local (otro equipo
    // inició un rotativo nuevo), esa muestra manda aunque el updatedAt local
    // parezca más reciente: así todos los equipos convergen a la misma muestra.
    // Pero si ESTE equipo tiene su propia muestra más reciente (p. ej. la generó
    // y aún no se subió), no se pisa con la anterior del servidor.
    const selloDistinto = !!remota.rotativoSesion &&
      remota.rotativoSesion !== local.rotativoSesion;
    const remotaMasNueva = isNewer(remota.updatedAt, local.updatedAt);
    const muestraRemotaManda = selloDistinto && (!local.rotativoSesion || remotaMasNueva);
    if (!local.tipo || muestraRemotaManda || (!selloDistinto && remotaMasNueva)) {
      store.setPartsAudit(agency, remota);
    }
  }
}

// Repara una parte que baja del servidor ANTES de guardarla en local, para que
// datos "envenenados" del servidor no pisen datos buenos locales. Problema real:
// algunas partes quedaron en el servidor con `exhibicion` (total > 0) pero
// `exhibiciones` (detalle por punto) en NULL —p. ej. por versiones viejas del
// backend o por el endpoint de conteo que toca updated_at sin tocar exhibiciones—.
// Al bajar, ese null pisaba el detalle bueno local y la tabla quedaba vacía.
// Reglas:
//   - Si el servidor NO trae detalle de exhibición (null/{}) pero SÍ un total>0:
//       · si local tiene detalle → conservamos el detalle local.
//       · si no hay detalle en ningún lado → sintetizamos uno {"Exhibición": total}
//         para que el total y el detalle queden coherentes (y la tabla muestre fila).
//   - Igual para `conteos` vs `conteo` (no perder el histórico por ronda).
function sanearParteServidor(sp, local) {
  const out = { ...sp };
  const vacio = (o) => !o || typeof o !== "object" || !Object.keys(o).length;
  // Solo se rescata información local si es del MISMO inventario (mismo sello de
  // muestra). Si el sello cambió, lo local es de una muestra anterior y NO debe
  // pasar a la nueva.
  const mismoInventario = !!local &&
    String(local.rotativoSesion || "") === String(out.rotativoSesion || "");

  // --- Exhibición ---
  // Se rescata el detalle local SOLO si el servidor dice que hay piezas (total > 0)
  // pero sin detalle. Si el total es 0/null, la exhibición se quitó: no se revive.
  const totalExh = Number(out.exhibicion || 0);
  if (vacio(out.exhibiciones) && totalExh > 0) {
    if (mismoInventario && !vacio(local.exhibiciones)) {
      out.exhibiciones = local.exhibiciones;                 // conserva el detalle local
    } else {
      out.exhibiciones = { "Exhibición": totalExh };          // sintetiza para que cuadre
    }
  }
  if (vacio(out.exhibiciones)) {
    out.exhibiciones = {};
    out.exhibicion = totalExh > 0 ? totalExh : null;
  } else {
    // Recalcula el total a partir del detalle (coherencia).
    out.exhibicion = Object.values(out.exhibiciones).reduce((s, v) => s + Number(v || 0), 0);
  }
  // Observaciones: las del servidor; si no trae (columna aún sin crear), las locales
  // del mismo inventario.
  if (vacio(out.exhibiciones)) {
    out.exhibObs = {};
  } else if (vacio(out.exhibObs)) {
    out.exhibObs = (mismoInventario && !vacio(local.exhibObs)) ? local.exhibObs : {};
  }

  // --- Conteos por ronda ---
  // Solo se conserva el histórico local si el servidor tiene conteo de esa parte.
  if (vacio(out.conteos) && out.conteo != null && mismoInventario && !vacio(local.conteos)) {
    out.conteos = local.conteos;
  }
  return out;
}

function mergeParts(serverList) {
  // Agrupar las partes del servidor por agencia.
  const porAgencia = new Map();   // agency -> Map(numParte -> parteServidor)
  for (const sp of serverList) {
    if (!sp || !sp.numParte) continue;
    const agency = sp.agency || ARCHIVO_PREVIO;
    if (!porAgencia.has(agency)) porAgencia.set(agency, new Map());
    porAgencia.get(agency).set(sp.numParte, sp);
  }

  // Sello rotativo vigente de CADA agencia según la sesión (ya bajada por
  // pullPartsAudit). En el modelo actual TODO el inventario (p. ej. 666 partes)
  // se sube al servidor, y solo las partes de la muestra llevan `rotativoSesion`.
  // Por eso el reemplazo normal basta: lo que el servidor tiene ES el inventario
  // actual completo. El sello solo se usa para proteger de borrado las partes de
  // la muestra que este equipo contó y aún no subió.
  for (const [agency, serverMap] of porAgencia) {
    const sesion = store.getPartsAudit(agency) || {};
    const selloActivo = (sesion.tipo === "rotativo" && sesion.rotativoSesion)
      ? sesion.rotativoSesion : null;

    // 1) Upsert last-write-wins: el servidor gana solo si es más nuevo.
    for (const [numParte, sp] of serverMap) {
      const local = store.getPart(agency, numParte);
      if (!local || isNewer(sp.updatedAt, local.updatedAt)) {
        store.upsertPart(agency, sanearParteServidor(sp, local));
      }
    }
    // 2) Reemplazo: quitar las locales que el servidor YA NO tiene. Excepción:
    //    una parte local que NO está en el servidor pero tiene trabajo local
    //    (contada/creada aquí y aún sin subir) NO se borra: se re-sube. En
    //    rotativo esa protección aplica SOLO a las partes de la muestra vigente
    //    (las que llevan el sello activo): si una parte sin ese sello no está en
    //    el servidor, es de un inventario anterior → se borra para converger.
    const keep = new Set(serverMap.keys());
    for (const lp of store.listParts(agency)) {
      if (keep.has(lp.numParte)) continue;
      const tieneTrabajoLocal = lp.conteo != null ||
        (lp.conteos && Object.keys(lp.conteos).length) ||
        (lp.exhibiciones && Object.keys(lp.exhibiciones).length);
      // En rotativo, solo protegemos del borrado las partes de la muestra actual.
      const esDeLaMuestra = !selloActivo || lp.rotativoSesion === selloActivo;
      if (tieneTrabajoLocal && esDeLaMuestra) {
        // Pertenece a este equipo y no está arriba todavía → súbela, no la borres.
        keep.add(lp.numParte);
        try { pushPart(agency, lp.numParte); } catch (e) {}
      }
    }
    store.retainParts(agency, keep);   // elimina las que no están en keep
  }
}
// ¿La fecha 'a' (servidor) es MÁS NUEVA que 'b' (local)?
// Normaliza ambos formatos: el servidor MySQL usa "YYYY-MM-DD HH:MM:SS" (con
// ESPACIO) y el local usa ISO "YYYY-MM-DDTHH:MM:SS.sssZ" (con 'T'). Comparar
// como texto daba resultados erróneos (el espacio 0x20 < 'T' 0x54), así que el
// registro del servidor "nunca ganaba" aunque fuera más reciente. Parseamos a
// timestamp y comparamos numéricamente; si no se puede parsear, caemos a texto.
function toTime(v) {
  if (!v) return NaN;
  let s = String(v).trim();
  // MySQL "YYYY-MM-DD HH:MM:SS" → ISO "YYYY-MM-DDTHH:MM:SS" (asumimos misma zona).
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s)) s = s.replace(" ", "T");
  const t = Date.parse(s);
  return Number.isNaN(t) ? NaN : t;
}
function isNewer(a, b) {
  if (!a) return false;
  if (!b) return true;
  const ta = toTime(a), tb = toTime(b);
  if (!Number.isNaN(ta) && !Number.isNaN(tb)) return ta > tb;
  return String(a) > String(b);   // fallback si algún formato no parsea
}

// ===================== ARRANQUE =====================
// initSync(refreshAll): guarda el callback de refresco y engancha el reintento
// automático al recuperar conexión. Hace un pull inicial si hay sesión de servidor.
export function initSync(refreshCallback) {
  _refresh = refreshCallback || (() => {});

  // Al recuperar internet: drenar la cola y bajar novedades.
  window.addEventListener("online", async () => {
    const n = await flushQueue();
    await pullAll();
    _onStatus(syncStatus());
  });
  window.addEventListener("offline", () => _onStatus(syncStatus()));

  // Pull inicial (en segundo plano, sin bloquear el arranque).
  if (api.hasToken() && navigator.onLine) {
    pullAll();
  }

  // SINCRONIZACIÓN PERIÓDICA: antes solo se bajaban los cambios al abrir la app o
  // al recuperar internet, así que cada equipo mostraba lo suyo hasta reabrirla.
  // Ahora se baja cada 30 s mientras la app está visible, y al volver a ella.
  const tick = () => {
    if (_syncing || !api.hasToken() || !navigator.onLine) return;
    if (document.visibilityState && document.visibilityState !== "visible") return;
    pullAll();
  };
  setInterval(tick, 30000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") tick();
  });
  _onStatus(syncStatus());
}
