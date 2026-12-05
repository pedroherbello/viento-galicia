// Recoge la última lectura de 10 minutos de tres estaciones de MeteoGalicia
// y la añade a spots.json. Uso: node scripts/collect.mjs <ruta/spots.json>
// Escribe <dir>/.changed si el archivo ha cambiado (el workflow solo publica entonces).
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const SPOTS = [
  { id: "14000", nombre: "Coruña-Dique" },
  { id: "14003", nombre: "Punta Langosteira" },
  { id: "10906", nombre: "Cangas-Porto" },
];
const IDS = SPOTS.map((s) => s.id).join(",");
const BASE = process.env.MG_BASE || "https://servizos.meteogalicia.gal/mgrss/observacion";
const URL10 = `${BASE}/ultimos10minEstacionsMeteo.action?idEst=${IDS}`;
const URLH = `${BASE}/ultimosHorariosEstacions.action?idEst=${IDS}&numHoras=48`;

const KEEP_10MIN_H = 50;       // horas de lecturas de 10 min que se conservan (la web muestra 48)
const KEEP_HOURLY_H = 50;      // horas de histórico horario
const HOURLY_EVERY_MIN = 30;   // cada cuánto se vuelve a pedir el histórico horario
const FAIL_AFTER_H = 2;        // la ejecución solo falla (y GitHub avisa) si no hay lecturas nuevas en este tiempo

// Relleno de huecos. El servicio de lecturas en directo solo da la última lectura, así que se
// pierden las que una estación envía tarde (Coruña-Dique no publica en directo cada noche de
// 02:30 a 03:20 UTC y las manda después). El servicio de la gráfica de meteogalicia.gal sí
// tiene el histórico de 10 minutos. No es un servicio documentado: si falla o no hay clave,
// la recogida normal sigue igual. Solo se añaden lecturas que falten; nunca se cambia una que ya esté.
const FILL_API = process.env.MG_FILL_API || "https://apis-ext.xunta.gal/meteo2api/v1/api/graficas/datos/10minutal";
const FILL_KEY = process.env.MG_APIKEY || "";
const FILL_HOURS = 12;         // horas hacia atrás que se revisan en cada relleno
// El servicio da el viento en "km/h" multiplicado otra vez por 3,6 (38,88 son 3,00 m/s).
const FILL_TO_MS = 1 / 12.96;

const file = process.argv[2];
if (!file) { console.error("Falta la ruta de spots.json"); process.exit(2); }
const now = process.env.NOW_MS ? Number(process.env.NOW_MS) : Date.now();

const parseUTC = (s) => {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/.exec(s || "");
  return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]) : NaN;
};
const byT = (a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0);
const pick = (ms, c) => {
  const m = (ms || []).find((x) => x.codigoParametro === c);
  return m && m.lnCodigoValidacion !== 9 && typeof m.valor === "number" && m.valor > -9000 ? m.valor : null;
};

async function getJSON(url, key) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { "user-agent": "viento-galicia-collector" } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      if (!j || !Array.isArray(j[key])) throw new Error(`respuesta sin ${key}`);
      return j;
    } catch (e) {
      last = e;
      await new Promise((res) => setTimeout(res, 3000 * (i + 1)));
    }
  }
  throw new Error(`${url}: ${last && last.message}`);
}

let data = { spots: {} };
let txt = null;
try { txt = await readFile(file, "utf8"); }
catch (e) { if (e.code !== "ENOENT") throw e; /* primera ejecución */ }
if (txt != null) {
  // Un archivo dañado nunca se trata como primera ejecución: se borraría el historial.
  const j = JSON.parse(txt);
  if (!j || typeof j.spots !== "object") throw new Error("spots.json no tiene el formato esperado");
  data = j;
}
const before = JSON.stringify(data.spots);

const lastHourly = Date.parse(data.hAt || "") || 0;
const needHourly = process.env.FORCE_HOURLY === "1" || now - lastHourly >= (HOURLY_EVERY_MIN - 2) * 60e3;

let j10 = null, jh = null;
const errors = [];
try { j10 = await getJSON(URL10, "listUltimos10min"); } catch (e) { errors.push(e.message); }
if (needHourly) { try { jh = await getJSON(URLH, "listHorarios"); } catch (e) { errors.push(e.message); } }

const cut10 = now - KEEP_10MIN_H * 3600e3, cutH = now - KEEP_HOURLY_H * 3600e3;

// ---- Relleno de huecos con el servicio de la gráfica de meteogalicia.gal ----
const isoMin = (ms) => new Date(ms).toISOString().slice(0, 16);
const r2 = (v) => Math.round(v * 100) / 100;
const madridWall = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
// Las marcas de tiempo del servicio no son UTC: van 1 h por detrás en invierno (parece que toma
// la hora UTC como hora de Madrid). En vez de dar eso por hecho, se prueba cada interpretación
// contra las lecturas que ya tenemos y se usa la que coincide.
const FILL_CLOCKS = [
  ["hora de Madrid", (ms) => { const p = Object.fromEntries(madridWall.formatToParts(ms).map((x) => [x.type, x.value])); return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`; }],
  ["+0 h", (ms) => isoMin(ms)],
  ["+1 h", (ms) => isoMin(ms + 3600e3)],
  ["+2 h", (ms) => isoMin(ms + 7200e3)],
];
const fillFmt = (ms) => { const t = isoMin(ms); return `${t.slice(8, 10)}-${t.slice(5, 7)}-${t.slice(0, 4)} ${t.slice(11, 16)}`; };

// Huecos de 10 min entre (ahora - FILL_HOURS) y la última lectura guardada.
function missingSlots(known, lastT) {
  const end = parseUTC(lastT || "");
  if (!isFinite(end)) return [];
  const out = [];
  for (let t = Math.ceil((now - FILL_HOURS * 3600e3) / 600e3) * 600e3; t < end; t += 600e3) {
    if (!known.has(isoMin(t))) out.push(isoMin(t));
  }
  return out;
}

async function fetchFill(id) {
  const q = new URLSearchParams({
    idIntervalo: "1", idGrafica: "3", parametros: "81,82", idEstacion: id,
    fechaInicio: fillFmt(now - (FILL_HOURS + 3) * 3600e3), fechaFin: fillFmt(now + 3 * 3600e3),
  });
  // Espacios como %20 (no "+"), igual que los pide la web de MeteoGalicia.
  const r = await fetch(`${FILL_API}?${q.toString().replace(/\+/g, "%20")}`, {
    signal: AbortSignal.timeout(20000),
    headers: { apikey: FILL_KEY, accept: "application/json", referer: "https://www.meteogalicia.gal/" },
  });
  if (!r.ok) throw new Error(`relleno ${id}: HTTP ${r.status}`);
  const j = await r.json();
  const rows = Array.isArray(j) ? j : j && j.data;
  if (!Array.isArray(rows)) throw new Error(`relleno ${id}: respuesta sin data`);
  return rows;
}

// Convierte la respuesta en lecturas {t, vv, g, d} con la hora ya corregida, o null si no se
// puede saber con seguridad qué hora usa (así nunca se mete una lectura en el sitio equivocado).
function parseFill(rows, known) {
  const ok = rows.filter((x) => x && isFinite(x.date) && typeof x.value === "number" && x.value > -9000 && x.idCodeValidation !== 9);
  // Hay dos medidas del parámetro 81: la de valores más bajos es el viento medio y la otra, la racha.
  const sums = new Map();
  for (const x of ok.filter((x) => x.idParameter === 81)) {
    const s = sums.get(x.idMeasure) || { n: 0, v: 0 };
    s.n++; s.v += x.value; sums.set(x.idMeasure, s);
  }
  const m81 = [...sums.entries()].sort((a, b) => a[1].v / a[1].n - b[1].v / b[1].n).map((e) => e[0]);
  if (m81.length !== 2) return { err: `se esperaban 2 medidas de viento y hay ${m81.length}` };
  const [mAvg, mGust] = m81;
  const byDate = new Map();
  for (const x of ok) {
    const o = byDate.get(x.date) || {};
    if (x.idParameter === 81 && x.idMeasure === mAvg) o.vv = r2(x.value * FILL_TO_MS);
    else if (x.idParameter === 81 && x.idMeasure === mGust) o.g = r2(x.value * FILL_TO_MS);
    else if (x.idParameter === 82) o.d = Math.round(x.value);
    byDate.set(x.date, o);
  }
  let best = null;
  for (const [name, clock] of FILL_CLOCKS) {
    let hit = 0, seen = 0;
    for (const [ms, o] of byDate) {
      const k = known.get(clock(ms));
      // Las lecturas en calma (0) coinciden con cualquier hora y no sirven para decidir.
      if (!k || k.vv == null || o.vv == null || (k.vv === 0 && o.vv === 0)) continue;
      seen++;
      if (Math.abs(k.vv - o.vv) <= 0.03 && (k.g == null || o.g == null || Math.abs(k.g - o.g) <= 0.03)) hit++;
    }
    // Los empates se resuelven a favor de la primera interpretación de la lista.
    if (!best || hit > best.hit) best = { name, clock, hit, seen };
  }
  if (!best || best.hit < 3 || best.hit < 0.8 * best.seen) {
    return { err: `no coincide con las lecturas guardadas (${best ? `${best.hit}/${best.seen}` : "0"})` };
  }
  const out = new Map();
  for (const [ms, o] of byDate) {
    if (o.vv == null && o.g == null) continue;
    const t = best.clock(ms);
    out.set(t, { t, vv: o.vv ?? null, g: o.g ?? null, d: o.d ?? null });
  }
  return { out, clock: best.name, hit: best.hit };
}

const fills = {};
const fillLog = [];
if (FILL_KEY && needHourly) {
  for (const s of SPOTS) {
    const prev = data.spots[s.id];
    if (!prev || !prev.u) continue;
    const known = new Map((prev.diez || []).map((o) => [o.t, o]));
    const miss = missingSlots(known, prev.u.t);
    if (!miss.length) continue;
    try {
      const res = parseFill(await fetchFill(s.id), known);
      if (res.err) { errors.push(`relleno ${s.id}: ${res.err}`); continue; }
      const add = miss.map((t) => res.out.get(t)).filter(Boolean);
      fills[s.id] = add;
      fillLog.push(`${s.id}: ${add.length}/${miss.length} huecos (${res.clock})`);
    } catch (e) { errors.push(e.message); }
  }
}

for (const s of SPOTS) {
  const prev = data.spots[s.id] || {};
  const u0 = j10?.listUltimos10min.find((e) => String(e.idEstacion) === s.id);
  const h0 = jh?.listHorarios.find((e) => String(e.idEstacion) === s.id);

  const u1 = u0 ? {
    t: String(u0.instanteLecturaUTC || "").slice(0, 16),
    vv: pick(u0.listaMedidas, "VV_AVG_10m"),
    g: pick(u0.listaMedidas, "VV_RACHA_10m"),
    d: pick(u0.listaMedidas, "DV_AVG_10m"),
  } : null;
  // Se descartan lecturas sin valores, con fecha imposible o futura.
  const ok1 = u1 && isFinite(parseUTC(u1.t)) && parseUTC(u1.t) <= now + 20 * 60e3 && (u1.vv != null || u1.g != null);
  const u = ok1 && (!prev.u || u1.t >= prev.u.t) ? u1 : prev.u || null;

  const dm = new Map((prev.diez || []).map((o) => [o.t, o]));
  if (ok1) dm.set(u1.t, u1);
  for (const o of fills[s.id] || []) if (!dm.has(o.t)) dm.set(o.t, o);
  const diez = [...dm.values()].filter((o) => parseUTC(o.t) >= cut10 && parseUTC(o.t) <= now + 20 * 60e3).sort(byT);

  const hm = new Map((prev.h || []).map((o) => [o.t, o]));
  for (const i of h0?.listaInstantes || []) {
    const t = String(i.instanteLecturaUTC || "").slice(0, 16);
    if (!isFinite(parseUTC(t)) || parseUTC(t) > now + 20 * 60e3) continue;
    const old = hm.get(t) || {};
    hm.set(t, { t, d: pick(i.listaMedidas, "DV_AVG_10m") ?? old.d ?? null, g: pick(i.listaMedidas, "VV_RACHA_10m") ?? old.g ?? null });
  }
  const h = [...hm.values()].filter((o) => parseUTC(o.t) >= cutH).sort(byT);

  data.spots[s.id] = { id: s.id, nombre: s.nombre, u, h, diez, hAt: h0 ? new Date(now).toISOString() : prev.hAt || null };
}
if (jh) data.hAt = new Date(now).toISOString();

const changed = JSON.stringify(data.spots) !== before || Boolean(jh);
if (changed) {
  data.actualizado = new Date(now).toISOString();
  await writeFile(file, JSON.stringify(data));
  await writeFile(join(dirname(file), ".changed"), "1");
}
const n = SPOTS.map((s) => `${s.id}:${data.spots[s.id].u?.t || "-"}(${data.spots[s.id].diez.length})`).join(" ");
console.log(`${changed ? "Actualizado" : "Sin cambios"} · ${n}${needHourly ? " · horario pedido" : ""}${fillLog.length ? ` · relleno ${fillLog.join(", ")}` : ""}`);
if (errors.length) console.error("Errores:", errors.join(" | "));
// La ejecución falla (y GitHub avisa por correo) solo si llevamos más de FAIL_AFTER_H horas
// sin lecturas nuevas, para no mandar un correo cada 5 minutos durante un corte breve.
const newest = Math.max(0, ...SPOTS.map((s) => parseUTC(data.spots[s.id].u?.t || "") || 0));
if (!j10 && now - newest > FAIL_AFTER_H * 3600e3) {
  console.error(`Sin lecturas nuevas desde hace más de ${FAIL_AFTER_H} h.`);
  process.exit(1);
}
