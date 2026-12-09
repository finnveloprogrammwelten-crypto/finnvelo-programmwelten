/**
 * FINNVELO Vorleser – Kopplungsdienst, als Modul für den Website-Worker (Stand 24.10.2026).
 * Vorbild: tourenapi-modul.js (gleicher Aufbau, eigene Klassen- und Bindungsnamen).
 *
 * Aufgabe: Handy und PC finden sich über den Server, gleichen ihre Daten dann DIREKT im Heimnetz ab.
 * Über den Server gehen nur zwei kleine, verschlüsselte Dinge – der Server sieht ausschließlich Chiffrat:
 *
 *   /vorleserapi/paar/<kennung>          Kopplungspaket: der lange Schlüssel, verpackt mit dem kurzen Code
 *                                         aus dem PC-Programm. 20 Minuten gültig, höchstens 10 Abrufe.
 *   /vorleserapi/treff/<kanal>[/<gerät>]  Treffpunkt: wo der PC im Heimnetz erreichbar ist (Adressen, Port).
 *
 * <kennung> und <kanal> sind Hashwerte (base64url) – daraus lassen sich weder Code noch Schlüssel zurückrechnen.
 *
 * Einbau in worker.js (wie /tourenapi/, VOR allen anderen Routen):
 *   import { behandleVorleserapi, VorleserKopplung, VorleserTreff } from "./vorleserapi-modul.js";
 *   export { …, VorleserKopplung, VorleserTreff };
 *   if (url.pathname === "/vorleserapi" || url.pathname.startsWith("/vorleserapi/")) {
 *     if (!env || !env.VORLESER_KOPPLUNG || !env.VORLESER_TREFF)
 *       return json({ fehler: "Der Vorleser-Dienst ist nicht eingerichtet (Bindungen VORLESER_KOPPLUNG und VORLESER_TREFF fehlen)." }, 503);
 *     return behandleVorleserapi(request, env);
 *   }
 *   RESERVIERT um "vorleserapi" ergänzen.
 * wrangler.jsonc:
 *   durable_objects.bindings += { "name": "VORLESER_KOPPLUNG", "class_name": "VorleserKopplung" },
 *                               { "name": "VORLESER_TREFF",    "class_name": "VorleserTreff" }
 *   migrations += { "tag": "v6", "new_sqlite_classes": ["VorleserKopplung", "VorleserTreff"] }
 */

const KOPF = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store"
};
const antwort = (daten, status = 200) => new Response(JSON.stringify(daten), { status, headers: KOPF });
const KENNUNG = /^[A-Za-z0-9_-]{4,86}$/;

/** Kurzzeit-Ablage für die Kopplung – wie TourenKopplung. */
export class VorleserKopplung {
  constructor(state) { this.state = state; }
  async fetch(req) {
    const jetzt = Date.now();
    if (req.method === "PUT") {
      let k;
      try { k = await req.json(); } catch (_e) { return antwort({ fehler: "ungültig" }, 400); }
      if (typeof k.blob !== "string" || k.blob.length > 4000) return antwort({ fehler: "ungültig" }, 400);
      await this.state.storage.put("paket", { blob: k.blob, ablauf: jetzt + 20 * 60 * 1000, versuche: 0 });
      return antwort({ ok: true, ablauf: jetzt + 20 * 60 * 1000 });
    }
    if (req.method === "GET") {
      const p = await this.state.storage.get("paket");
      if (!p) return antwort({ fehler: "Code unbekannt oder schon benutzt" }, 404);
      if (p.ablauf < jetzt) { await this.state.storage.deleteAll(); return antwort({ fehler: "Code abgelaufen" }, 410); }
      if (p.versuche >= 10) { await this.state.storage.deleteAll(); return antwort({ fehler: "zu viele Versuche" }, 429); }
      p.versuche++;
      await this.state.storage.put("paket", p);
      return antwort({ blob: p.blob });
    }
    if (req.method === "DELETE") { await this.state.storage.deleteAll(); return antwort({ ok: true }); }
    return antwort({ fehler: "unbekannt" }, 404);
  }
}

/** Treffpunkt eines Kanals: je Gerät ein verschlüsselter Eintrag (höchstens 20, älter als 60 Tage fällt weg). */
export class VorleserTreff {
  constructor(state) { this.state = state; }
  async fetch(req) {
    const url = new URL(req.url);
    const geraet = url.searchParams.get("geraet") || "";
    const jetzt = Date.now();
    const GRENZE = 60 * 24 * 3600 * 1000;

    if (req.method === "GET") {
      const alle = await this.state.storage.list({ prefix: "g:" });
      const eintraege = [];
      for (const [schluessel, wert] of alle) {
        if (wert.zeit < jetzt - GRENZE) { await this.state.storage.delete(schluessel); continue; }
        eintraege.push({ geraet: schluessel.slice(2), blob: wert.blob, zeit: wert.zeit });
      }
      return antwort({ eintraege });
    }
    if (!KENNUNG.test(geraet)) return antwort({ fehler: "Gerätekennung ungültig" }, 400);
    if (req.method === "PUT") {
      let k;
      try { k = await req.json(); } catch (_e) { return antwort({ fehler: "ungültig" }, 400); }
      if (typeof k.blob !== "string" || k.blob.length > 4000) return antwort({ fehler: "ungültig" }, 400);
      await this.state.storage.put("g:" + geraet, { blob: k.blob, zeit: jetzt });
      const alle = [...(await this.state.storage.list({ prefix: "g:" }))].sort((a, b) => b[1].zeit - a[1].zeit);
      for (const [schluessel] of alle.slice(20)) await this.state.storage.delete(schluessel);
      return antwort({ ok: true, zeit: jetzt });
    }
    if (req.method === "DELETE") { await this.state.storage.delete("g:" + geraet); return antwort({ ok: true }); }
    return antwort({ fehler: "unbekannt" }, 404);
  }
}

/* ---------- Fassungsauskunft und Download (09.12.2026) ----------
 * Installierte Programme erfahren von neuen Fassungen, ohne dass der Vorleser öffentlich wird (Wunsch Tatorasa).
 *   GET /vorleserapi/fassung/pc | /vorleserapi/fassung/android   nur mit Kopfzeile X-Vorleser-Zugang
 *   GET /vorleserapi/datei/<Dateiname>                            nur mit Kopfzeile X-Vorleser-Zugang
 *       -> 302 auf die kurzlebige, signierte GitHub-Adresse. Die Programme laden sie OHNE die Kopfzeile
 *          und prüfen danach die sha256.
 * Ohne, mit falschem Schlüssel oder ohne eingerichtete Secrets antworten beide Wege genau wie jede
 * unbekannte /vorleserapi/-Adresse (404 „Diese Auskunft gibt es nicht.“).
 * Quelle: das neueste Release „vorleser-<Fassung>“ im privaten Repo finnvelo-privat-downloads, gelesen mit
 * einem Nur-Lese-Token. Je Release ein Anhang fassung.json, z. B.
 *   {"pc":{"versionCode":16900,"versionName":"1.69.0","hinweise":"…"},
 *    "android":{"versionCode":70,"versionName":"1.69","hinweise":"…"}}
 * Größe und sha256 kommen aus den Anhang-Daten von GitHub (Feld digest), ersatzweise aus fassung.json.
 * Fehlt die Angabe für PC, wird der versionCode aus dem MSI-Namen errechnet (1.69.0 -> 16900).
 * Secrets (Cloudflare -> Worker -> Settings -> Variables and Secrets):
 *   VORLESER_ZUGANG        derselbe Wert, den App und MSI beim Bauen einbauen
 *   VORLESER_GITHUB_LESEN  fine-grained Token, nur finnvelo-privat-downloads, „Contents: Read-only“
 */
const PRIVAT_REPO = "finnveloprogrammwelten-crypto/finnvelo-privat-downloads";
const DATEI_BASIS = "https://finnveloprogramme.com/vorleserapi/datei/";
const DATEINAME = /^[A-Za-z0-9._-]{1,120}\.(msi|apk)$/;
const unbekannt = () => antwort({ fehler: "Diese Auskunft gibt es nicht." }, 404);
let fassungsStand = null;   // { zeit, stand } – je Worker-Instanz höchstens 5 Minuten alt

/* Zeitkonstanter Vergleich: beide Werte erst hashen, dann alle 32 Bytes vergleichen (keine Längenauskunft). */
async function zugangOk(req, env) {
  const soll = env && env.VORLESER_ZUGANG, ist = req.headers.get("X-Vorleser-Zugang");
  if (!soll || !ist || !env.VORLESER_GITHUB_LESEN) return false;
  const kod = new TextEncoder();
  const [a, b] = await Promise.all([soll, ist].map((t) => crypto.subtle.digest("SHA-256", kod.encode(t))));
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

const github = (env, weg, extra = {}) => fetch("https://api.github.com/repos/" + PRIVAT_REPO + weg, Object.assign({}, extra, {
  headers: Object.assign({ Authorization: "Bearer " + env.VORLESER_GITHUB_LESEN, Accept: "application/vnd.github+json",
    "User-Agent": "finnvelo-webseite", "X-GitHub-Api-Version": "2022-11-28" }, extra.headers || {})
}));

const nummernAus = (tag) => tag.replace(/^vorleser-/, "").split(".").map((z) => parseInt(z, 10) || 0);
function istNeuer(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] || 0) - (b[i] || 0); if (d) return d > 0; }
  return false;
}

/* Signierte Download-Adresse eines Anhangs (GitHub antwortet mit 302). Das Token geht nur an api.github.com. */
async function anhangAdresse(env, id) {
  const r = await github(env, "/releases/assets/" + id, { headers: { Accept: "application/octet-stream" }, redirect: "manual" });
  if (r.status >= 300 && r.status < 400 && r.headers.get("Location")) return { adresse: r.headers.get("Location") };
  if (r.ok) return { antwort: r };
  throw new Error("Anhang " + id + ": GitHub " + r.status);
}

async function fassungLesen(env, neu) {
  if (fassungsStand && Date.now() - fassungsStand.zeit < 5 * 60 * 1000 && !neu) return fassungsStand.stand;
  const r = await github(env, "/releases?per_page=100");
  if (!r.ok) throw new Error("Releases: GitHub " + r.status);
  const liste = (await r.json()).filter((x) => !x.draft && /^vorleser-\d+(\.\d+)*$/.test(x.tag_name || ""));
  let neueste = null;
  for (const x of liste) if (!neueste || istNeuer(nummernAus(x.tag_name), nummernAus(neueste.tag_name))) neueste = x;
  const stand = { tag: neueste ? neueste.tag_name : "", anhaenge: neueste ? neueste.assets || [] : [], fassung: null, alle: {} };
  for (const x of liste) for (const a of x.assets || []) if (!stand.alle[a.name]) stand.alle[a.name] = a.id;
  const fj = stand.anhaenge.find((a) => a.name === "fassung.json");
  if (fj) {
    const h = await anhangAdresse(env, fj.id);
    const t = h.adresse ? await fetch(h.adresse) : h.antwort;
    if (t.ok) { try { stand.fassung = await t.json(); } catch (_e) { stand.fassung = null; } }
  }
  fassungsStand = { zeit: Date.now(), stand };
  return stand;
}

function fassungAntwort(stand, art) {
  const pc = art === "pc", feld = pc ? "datei" : "apk";
  const leer = { schluessel: pc ? "FINNVELO-VORLESER-PC" : "FINNVELO-VORLESER-ANDROID", versionCode: 0, versionName: "",
    [feld]: "", hinweise: "", groesse: 0, sha256: "" };
  const f = (stand.fassung && stand.fassung[art]) || {};
  const a = stand.anhaenge.find((x) => (f.datei ? x.name === f.datei : (pc ? /\.msi$/i : /\.apk$/i).test(x.name)));
  if (!a) return leer;
  let code = Number.isInteger(f.versionCode) ? f.versionCode : 0, name = typeof f.versionName === "string" ? f.versionName : "";
  const m = pc && /(\d+)\.(\d+)\.(\d+)\.msi$/i.exec(a.name);
  if (pc && m) { if (!code) code = (+m[1]) * 10000 + (+m[2]) * 100 + (+m[3]); if (!name) name = m[1] + "." + m[2] + "." + m[3]; }
  const sha = /^sha256:[0-9a-f]{64}$/.test(a.digest || "") ? a.digest.slice(7)
    : (/^[0-9a-f]{64}$/.test(f.sha256 || "") ? f.sha256 : "");
  if (!code || !name || !sha) return leer;   // lieber „kein Update“ als eine Datei ohne Prüfsumme
  return Object.assign(leer, { versionCode: code, versionName: name, [feld]: DATEI_BASIS + encodeURIComponent(a.name),
    hinweise: typeof f.hinweise === "string" ? f.hinweise : "", groesse: a.size, sha256: sha });
}

async function behandleFassung(req, env, teile) {
  if (req.method !== "GET" || !(await zugangOk(req, env))) return unbekannt();
  try {
    if (teile[1] === "fassung") return antwort(fassungAntwort(await fassungLesen(env, false), teile[2]));
    let dateiname = "";
    try { dateiname = decodeURIComponent(teile[2]); } catch (_e) { return unbekannt(); }
    if (!DATEINAME.test(dateiname)) return unbekannt();
    let stand = await fassungLesen(env, false);
    if (!stand.alle[dateiname]) stand = await fassungLesen(env, true);   // gerade erst hochgeladen?
    if (!stand.alle[dateiname]) return unbekannt();
    const h = await anhangAdresse(env, stand.alle[dateiname]);
    if (h.adresse) return new Response(null, { status: 302, headers: { "Location": h.adresse, "Cache-Control": "no-store" } });
    const kopf = { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" };
    if (h.antwort.headers.get("Content-Length")) kopf["Content-Length"] = h.antwort.headers.get("Content-Length");
    return new Response(h.antwort.body, { status: 200, headers: kopf });
  } catch (e) {
    console.error("vorleserapi fassung/datei: " + e.message);
    return antwort({ fehler: "Die Auskunft ist gerade nicht möglich." }, 503);
  }
}

export async function behandleVorleserapi(req, env) {
  if (req.method === "OPTIONS") return new Response(null, { headers: KOPF });
  const url = new URL(req.url);
  const teile = url.pathname.split("/").filter(Boolean);   // ["vorleserapi", "paar"|"treff", kennung, gerät?]

  if (teile[1] === "paar" && teile[2]) {
    if (!KENNUNG.test(teile[2])) return antwort({ fehler: "Kennung ungültig" }, 400);
    const objekt = env.VORLESER_KOPPLUNG.get(env.VORLESER_KOPPLUNG.idFromName(teile[2]));
    return objekt.fetch(new Request(url.toString(), req));
  }
  if (teile[1] === "treff" && teile[2]) {
    if (!KENNUNG.test(teile[2])) return antwort({ fehler: "Kanalkennung ungültig" }, 400);
    const ziel = new URL(url.toString());
    if (teile[3]) ziel.searchParams.set("geraet", teile[3]);
    const objekt = env.VORLESER_TREFF.get(env.VORLESER_TREFF.idFromName(teile[2]));
    return objekt.fetch(new Request(ziel.toString(), req));
  }
  if (teile.length === 3 && ((teile[1] === "fassung" && (teile[2] === "pc" || teile[2] === "android")) || teile[1] === "datei")) {
    return behandleFassung(req, env, teile);
  }
  return unbekannt();
}
