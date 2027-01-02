// engine-sw.js — service worker: transport + orchestration. Holds NO betting logic and NO model:
// pull signed proposals, verify, apply the operator's settings, hand to the book adapter, report back.
//
// Der Betreiber dieser Engine stellt NICHTS ein außer: an/aus und welche seiner Buchmacher-Konten
// aktiv sind. Alle Vorgaben (EV-Schwelle, Einsatz, Bänder) kommen signiert vom Operator und werden
// hier nur angezeigt. Fail-closed: ohne gültige, frische Konfiguration wird nicht gesetzt.
//
// Adding a book later = drop books/<id>.js in and add one line to ADAPTERS.
"use strict";
import * as CORE from "./engine-core.js";
import * as fonbet from "./books/fonbet.js";
import * as mystake from "./books/mystake.js";
import * as trustdice from "./books/trustdice.js";
import * as fonbetgr from "./books/fonbet-gr.js";
import * as stoiximan from "./books/stoiximan.js";
import * as superbet from "./books/superbet.js";
import * as elabet from "./books/elabet.js";
import * as efbet from "./books/efbet.js";
// 1.2.76 (18.10.2026): pamestoixima.gr — Einzelwette + Kombi aus dem Tab der Seite (griechische Adresse noetig).
import * as pamestoixima from "./books/pamestoixima.js";
// 1.2.78 (21.10.2026): interwetten.gr — Einzelwette Sieger (Fussball/Basketball, vor dem Anpfiff und live) aus dem Tab der Seite.
import * as interwetten from "./books/interwetten.js";
// 1.2.83 (31.10.2026): Foxtipp, BetOnline (je Einzelwette Sieger Fussball vor dem Anpfiff) und Orbit (BACK Sieger Fussball, vor dem Anpfiff und live), je aus dem Tab des Kontoinhabers.
import * as foxtipp from "./books/foxtipp.js";
import * as betonline from "./books/betonline.js";
import * as orbitxch from "./books/orbitxch.js";
// 1.2.72: Kombiwette bei Fonbet — der Baustein (FBKOMBI, byte-gleich mit fonbet-kombi.js des Operators) laeuft HIER im Service
// Worker, weil die Engine bei Fonbet von hier aus setzt (books/fonbet.js kombiSetzen ruft ihn auf).
import "./content/fonbet-kombi.js";
import "./content/trustdice-kombi.js";   // 31.10.2026: nur die Adresse des Scheins; die Abgabe laeuft im Tab

const ADAPTERS = { fonbet, mystake, trustdice, jackbit: mystake, fonbetgr, stoiximan, superbet, elabet, efbet, pamestoixima, interwetten, foxtipp, betonline, orbitxch };
// Manche Buecher sind dasselbe Angebot auf einer anderen Laenderseite. Fonbet GR fuehrt NACHWEISLICH
// dieselben Event-IDs wie fonbet001.com (2620 gemeinsame IDs, 99 % identische Paarungen, geprueft
// 29.07.2026) — ein Proposal fuer "fonbet" kann deshalb unveraendert dort ausgefuehrt werden.
// Der Operator muss davon nichts wissen; der Bettor hakt einfach die Seite an, bei der er ein Konto hat.
const VENUES = { fonbet: ["fonbet", "fonbetgr"] };
function venuesFor(book) { return VENUES[book] || [book]; }
// Version IMMER aus dem Manifest lesen — eine zweite, handgepflegte Zahl driftet sonst ab und die
// Statusanzeige luegt (genau das ist am 29.07. passiert: Paket 1.0.1, gemeldet wurde 1.0.0).
const ENGINE_VERSION = (() => { try { return chrome.runtime.getManifest().version; } catch (_) { return "?"; } })();
const POLL_ALARM = "engine-poll";
const LOG_MAX = 800;   // reicht fuer eine komplette Fehlersuche zum Kopieren
const CFG_MAX_AGE_MS = 6 * 3600 * 1000;     // Vorgaben älter als 6 h = Operator schweigt → nicht setzen

const store = {
  get: (k, d) => new Promise((rs) => { try { chrome.storage.local.get(k, (c) => rs(c && c[k] !== undefined ? c[k] : d)); } catch (_) { rs(d); } }),
  set: (k, v) => new Promise((rs) => { try { const o = {}; o[k] = v; chrome.storage.local.set(o, () => rs()); } catch (_) { rs(); } }),
};
// SERIALISIERT: lesen-anhaengen-schreiben ist nicht atomar. Zwei Aufrufe kurz hintereinander lasen
// beide denselben Stand, und der zweite ueberschrieb den ersten — Eintraege gingen still verloren
// (30.07.: die beiden DIAGNOSE-Zeilen wurden von der direkt folgenden Zeile geschluckt).
let _logChain = Promise.resolve();
function log(msg) {
  const entry = { t: new Date().toISOString(), msg: String(msg) };
  _logChain = _logChain.then(async () => {
    const l = (await store.get("engineLog", [])) || [];
    l.push(entry);
    while (l.length > LOG_MAX) l.shift();
    await store.set("engineLog", l);
  }).catch(() => {});
  return _logChain;
}
const ctx = { log, storageGet: (k) => store.get(k), storageSet: (k, v) => store.set(k, v) };

// ---- Verbindungs-Überwachung + Log-Push + deutliche Hinweise (v1.2.52) --------------------------
// Vorgabe: (1) den KOMPLETTEN Engine-Log 1:1 an den Operator pushen — bei Verbindungs-
// verlust sammelt er sich lokal (LOG_MAX=800) und wird beim Reconnect AUTOMATISCH nachgeliefert; (2) fetch
// mit Timeout, damit ein hängender Request den Burst nicht blockiert + „zuletzt-verbunden"-Tracking; (3)
// UNÜBERSEHBARE Hinweise, wenn eine Buch-Session ODER die Bridge weg ist: rotes Icon-Badge + Titel +
// requireInteraction-Notification, alle 5 Min wiederholt bis behoben. KEINE Setz-Logik berührt.
let _lastBridgeOkTs = 0;
async function _fetchT(url, opts, ms) {
  const ac = new AbortController(); const to = setTimeout(() => { try { ac.abort(); } catch (_) {} }, ms || 12000);
  try { return await fetch(url, Object.assign({ signal: ac.signal }, opts || {})); } finally { clearTimeout(to); }
}
const BOOK_LABEL = { fonbet: "Fonbet", fonbetgr: "Fonbet.gr", mystake: "MyStake", jackbit: "Jackbit", trustdice: "TrustDice", stoiximan: "Stoiximan", superbet: "Superbet", elabet: "Elabet", efbet: "efbet", pamestoixima: "pamestoixima", interwetten: "Interwetten", foxtipp: "Foxtipp", betonline: "BetOnline", orbitxch: "Orbit" };
function bmLabel(k) { return BOOK_LABEL[k] || k; }
// 64×64-Icon (Notifications brauchen eine gültige iconUrl; das Manifest hat keine) — farbiger Punkt + „!".
async function _notifIcon(color) {
  try {
    const c = new OffscreenCanvas(64, 64), x = c.getContext("2d");
    x.fillStyle = color; x.beginPath(); x.arc(32, 32, 30, 0, Math.PI * 2); x.fill();
    x.fillStyle = "#fff"; x.font = "bold 46px sans-serif"; x.textAlign = "center"; x.textBaseline = "middle"; x.fillText("!", 32, 35);
    const blob = await c.convertToBlob({ type: "image/png" });
    return await new Promise((rs) => { const fr = new FileReader(); fr.onload = () => rs(fr.result); fr.onerror = () => rs(null); fr.readAsDataURL(blob); });
  } catch (_) { return null; }
}
let _conn = { lastKey: "", lastNotifyTs: 0, wasDown: false };
async function connWatch(bookStatus, activeBooks) {
  const bridgeOk = (Date.now() - _lastBridgeOkTs) < 90000;   // 90 s ohne erfolgreichen Bridge-Call = getrennt
  const down = [];
  if (!bridgeOk) down.push("Operator/Bridge");
  for (const k of (activeBooks || [])) { const s = bookStatus && bookStatus[k]; if (!s || s.ready !== true) down.push(bmLabel(k)); }
  const anyDown = down.length > 0, key = down.join(", ");
  try { chrome.action.setBadgeText({ text: anyDown ? "!" : "" }); chrome.action.setBadgeBackgroundColor({ color: anyDown ? "#dc2626" : "#16a34a" }); } catch (_) {}
  try { chrome.action.setTitle({ title: anyDown ? ("⚠ Manometer Agent — not connected: " + key) : "Manometer Agent — connected ✓" }); } catch (_) {}
  if (anyDown) {
    if (key !== _conn.lastKey || (Date.now() - _conn.lastNotifyTs) > 300000) {   // neues Problem sofort, sonst alle 5 Min erneut
      _conn.lastKey = key; _conn.lastNotifyTs = Date.now(); _conn.wasDown = true;
      const icon = await _notifIcon("#dc2626");
      if (icon) { try { chrome.notifications.create("conn-down-" + Date.now(), { type: "basic", iconUrl: icon, title: "⚠ Manometer Agent: connection lost", message: "Not connected or signed in: " + key + ".\nBitte neu einloggen — sonst werden Wetten NICHT gesetzt.", priority: 2, requireInteraction: true }); } catch (_) {} }
      await log("⚠ NOT CONNECTED: " + key + " — notice shown");
    }
  } else if (_conn.wasDown) {
    _conn = { lastKey: "", lastNotifyTs: 0, wasDown: false };
    const icon = await _notifIcon("#16a34a");
    if (icon) { try { chrome.notifications.create("conn-ok-" + Date.now(), { type: "basic", iconUrl: icon, title: "✓ Manometer Agent: connected again", message: "All connections ok.", priority: 1 }); } catch (_) {} }
    await log("✓ connected again — all connections ok");
  }
}
// Kompletten Engine-Log an die Bridge spiegeln (enginelog-<channel>). Sammelt bei Disconnect lokal → beim
// nächsten erfolgreichen Push automatisch nachgeliefert (1:1-Sicht für den Operator, auch rückwirkend).
async function pushEngineLog(b) {
  try { const lg = (await store.get("engineLog", [])) || []; await bridgePostDoc(b, "enginelog-" + b.channel, { ts: Date.now(), executorId: b.executorId, instanz: await instanzId(), name: b.name || "", engineVersion: ENGINE_VERSION, n: lg.length, log: lg }); } catch (_) {}
}

// ---- Boot: der Zugang steckt im Paket (engine-boot.json), der Betreiber tippt nichts --------------
// 31.10.2026: Zugang und Schlüssel liegen in storage.local. Skripte auf den Buchmacher-Seiten sollen dort nicht hinkommen.
try { chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }); } catch (_) {}
let _boot = null;
async function boot() {
  if (_boot) return _boot;
  // 31.10.2026: Die Datei im Paket geht vor. Sonst bliebe nach einem Update über denselben Ordner der alte Zugang aus dem Speicher stehen, und der Agent zöge nie auf eine neue Bridge um.
  const saved = await store.get("engineBoot", null);
  try {
    const r = await fetch(chrome.runtime.getURL("engine-boot.json"));
    if (r.ok) {
      const datei = await r.json();
      if (datei && datei.bridgeUrl) {
        if (JSON.stringify(datei) !== JSON.stringify(saved)) await store.set("engineBoot", datei);
        _boot = datei;
        return _boot;
      }
    }
  } catch (_) {}
  if (saved && saved.bridgeUrl) { _boot = saved; return _boot; }
  return {};
}
// Lokale Wahl des Betreibers: an/aus + seine Bücher. Mehr gibt es hier nicht.
//
// HALTBARKEIT (29.07.2026): chrome.storage.local wird beim ENTFERNEN der Erweiterung gelöscht — und
// genau das passiert bei jedem Paket-Update. Deshalb dreifach gesichert:
//   1. storage.local  — schnell, der Normalfall
//   2. storage.sync   — überlebt Neuinstallation, wenn der Betreiber in Chrome angemeldet ist
//   3. Bridge (st-<channel>) — überlebt IMMER, weil der Kanal im Paket steckt; wird beim ersten
//      Start ohne lokale Einstellung zurückgeholt (siehe restoreLocal).
const syncStore = {
  get: (k, d) => new Promise((rs) => { try { chrome.storage.sync.get(k, (c) => rs(c && c[k] !== undefined ? c[k] : d)); } catch (_) { rs(d); } }),
  set: (k, v) => new Promise((rs) => { try { const o = {}; o[k] = v; chrome.storage.sync.set(o, () => rs()); } catch (_) { rs(); } }),
};
function normLocal(l) { return { on: !!(l && l.on === true), books: Array.isArray(l && l.books) ? l.books : [] }; }
async function local() {
  const l = await store.get("engineLocal", null);
  if (l) return normLocal(l);
  // 31.10.2026: Ein Paket kann die Bücher dieser Kopie vorgeben (zwei Browser an einem Konto). Nur beim ersten Start, der Schalter bleibt aus: Einschalten tut der Kontoinhaber selbst.
  const vorwahl = (await boot()).buecher;
  if (Array.isArray(vorwahl) && vorwahl.length) { const v = normLocal({ on: false, books: vorwahl }); await setLocal(v); return v; }
  const sy = await syncStore.get("engineLocal", null);          // Neuinstallation: aus dem Chrome-Sync
  if (sy) { await store.set("engineLocal", sy); await log("Settings restored from Chrome sync"); return normLocal(sy); }
  return { on: false, books: [], missing: true };               // noch nichts da -> Bridge fragen
}
async function setLocal(l) {
  const v = normLocal(l);
  await store.set("engineLocal", v);
  await syncStore.set("engineLocal", v);
}
// Letzte bekannte Einstellung von der Bridge zurückholen (nur wenn lokal NICHTS vorhanden ist).
async function restoreLocal(b) {
  try {
    const st = await bridgeGet(b, "/api/doc/st-" + b.channel);
    if (!st || typeof st !== "object") return null;
    if (String(st.executorId || "") !== String(b.executorId)) return null;
    // 31.10.2026: Das Dokument ist nicht signiert, also darf es den Agent nicht einschalten: Bücher zurück, Schalter bleibt aus.
    const v = normLocal({ on: false, books: st.booksActive });
    if (!v.books.length) return null;
    await setLocal(v);
    await log("Bookmakers restored after reinstall: " + v.books.join(", ") + " · switch on by hand");
    return v;
  } catch (_) { return null; }
}

// ---- HMAC ---------------------------------------------------------------------------------------
async function hmacHex(payload, secret) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function sameHex(a, b) {
  a = String(a || "").toLowerCase(); b = String(b || "").toLowerCase();
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function verifySigned(obj, secret) {
  try { return !!(obj && obj.sig && secret) && sameHex(obj.sig, await hmacHex(CORE.proposalSigningPayload(obj), secret)); }
  catch (_) { return false; }
}

// ---- Bridge -------------------------------------------------------------------------------------
async function bridgeGet(b, path, fristMs) {
  // 31.10.2026: Die eigene Bridge verlangt auch zum Lesen den Schlüssel dieses Agents (bridgeKey aus dem Paket). Ein Paket für die alte Bridge hat keinen und liest wie bisher.
  const r = await _fetchT(b.bridgeUrl.replace(/\/$/, "") + path, b.bridgeKey ? { cache: "no-store", headers: { "X-Read-Key": b.bridgeKey, "X-Executor": b.executorId } } : { cache: "no-store" }, fristMs || 12000);
  if (!r.ok) throw new Error("HTTP " + r.status);
  _lastBridgeOkTs = Date.now();
  return await r.json();
}
async function instanzId() {
  let i = await store.get("engineInstanz", null);
  if (!i) { i = crypto.randomUUID(); await store.set("engineInstanz", i); }
  return i;
}
async function bridgeAnspruch(b, proposalId) {
  if (!b.bridgeKey) return { ok: true };   // die alte Bridge kennt das nicht
  try {
    const r = await _fetchT(b.bridgeUrl.replace(/\/$/, "") + "/api/claim", { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json", "X-Write-Key": b.bridgeKey, "X-Executor": b.executorId }, body: JSON.stringify({ proposalId, instanz: await instanzId() }) }, 8000);
    return r.ok ? { ok: true } : { ok: false, andere: r.status === 409 };
  } catch (_) { return { ok: false }; }
}
async function bridgePostDoc(b, name, body) {
  const r = await _fetchT(b.bridgeUrl.replace(/\/$/, "") + "/api/doc/" + name, {
    method: "POST", cache: "no-store",
    headers: b.bridgeKey ? { "Content-Type": "application/json", "X-Write-Key": b.bridgeKey, "X-Executor": b.executorId } : { "Content-Type": "application/json", "X-Write-Key": b.docKey || "" },
    body: JSON.stringify(body),
  }, 12000);
  if (!r.ok) throw new Error("HTTP " + r.status);
  _lastBridgeOkTs = Date.now();
}

// ---- Vorgaben des Operators (signiert, fail-closed) ---------------------------------------------
async function fetchConfig(b) {
  const doc = await bridgeGet(b, "/api/doc/cfg-" + b.channel);
  if (!doc || typeof doc !== "object") return { ok: false, reason: "no settings available yet" };
  if (!(await verifySigned(doc, b.secret))) return { ok: false, reason: "settings signature invalid" };
  if (String(doc.executorId || "") !== String(b.executorId)) return { ok: false, reason: "settings belong to another account" };
  if (!doc.ts || Date.now() - doc.ts > CFG_MAX_AGE_MS) return { ok: false, reason: "settings out of date (the operator is not reporting)" };
  // 31.10.2026: Eine ältere Fassung darf eine neuere nicht ersetzen (sonst ließe sich eine Sperre 6 h lang mit der Fassung davor aushebeln).
  const hoechste = Number(await store.get("engineCfgTs", 0)) || 0;
  if (Number(doc.ts) < hoechste) return { ok: false, reason: "settings older than the last valid ones" };
  if (Number(doc.ts) > hoechste) await store.set("engineCfgTs", Number(doc.ts));
  if (doc.killed) return { ok: false, reason: "blocked by the operator", cfg: doc };
  if (!doc.enabled) return { ok: false, reason: "disabled by the operator", cfg: doc };
  return { ok: true, cfg: doc };
}

// ---- Dedup-Lock (Truth-Table wie beim Operator) --------------------------------------------------
async function lockState() { return (await store.get("engineFired", {})) || {}; }
// 09.12.2026: Eine geduldige Orbit-Order meldet ihr Ergebnis, waehrend der Takt schon weitere Vorschlaege sperrt. Lesen-aendern-schreiben der Sperren
// darf sich nie ueberschneiden (sonst ginge eine Sperre still verloren und derselbe Vorschlag liefe zweimal): beide reihen sich in eine Kette.
let _sperrKette = Promise.resolve();
function sperrSchritt(f) { const lauf = _sperrKette.then(f); _sperrKette = lauf.catch(() => {}); return lauf; }
// 30.12.2026: Welches Spiel und ob es eine Aufschlag-Order war, bleibt über alle Zustände erhalten (engine-core.js aufschlagSpiel).
async function lockSet(id, state, extra) { await sperrSchritt(async () => { const f = await lockState(), alt = f[id]; f[id] = Object.assign({ ts: Date.now(), state }, alt && alt.spiel ? { spiel: alt.spiel, auf: alt.auf } : {}, extra || {}); await store.set("engineFired", f); }); }
async function lockRelease(id, reason) { const weg = await sperrSchritt(async () => { const f = await lockState(); if (!f[id]) return false; delete f[id]; await store.set("engineFired", f); return true; }); if (weg) await log("lock released for " + id + " (" + reason + ")"); }

// ---- Status/Receipts nach oben --------------------------------------------------------------------
let _lastStPush = 0;
async function pushStatus(b, cfgState, force) {
  // Beim 5-s-Burst-Polling nicht 12x/min den Status-Doc schreiben: ungezwungen max. alle 20 s,
  // nach einer Platzierung (force) immer sofort.
  if (!force && Date.now() - _lastStPush < 20000) return;
  _lastStPush = Date.now();
  const loc = await local();
  // bookStatus VOR dem try berechnen → connWatch kann es auch nutzen, wenn der Bridge-Push scheitert.
  const bookStatus = Object.keys(ADAPTERS).reduce((o, k) => { try { o[k] = ADAPTERS[k].status(k); } catch (_) { o[k] = { ready: false }; } return o; }, {});
  try {
    // Kontostände je AKTIVEM Buch, wenn der Adapter balance() anbietet (fonbet/fonbetgr). Best effort:
    // ein Fehler/kein-Login liefert null und blockiert den Heartbeat NICHT.
    const balances = {};
    for (const k of (loc.books || [])) {
      try { if (ADAPTERS[k] && typeof ADAPTERS[k].balance === "function") { const bal = await ADAPTERS[k].balance(k, ctx); if (bal) balances[k] = bal; } } catch (_) {}
    }
    const st = {
      ts: Date.now(), executorId: b.executorId, engineVersion: ENGINE_VERSION, zweiteKopie: Number(await store.get("engineZweiteKopie", 0)) || 0,
      instanz: await instanzId(), on: loc.on, booksActive: loc.books,   // instanz: 31.10.2026, zwei Browser an einem Konto (bridge.js mischeStaende)
      bookStatus: bookStatus,
      balances: balances,
      cfgOk: !!(cfgState && cfgState.ok), cfgReason: (cfgState && cfgState.reason) || null,
      receipts: (await store.get("engineReceipts", [])) || [],
    };
    await bridgePostDoc(b, "st-" + b.channel, st);
    await pushEngineLog(b);                                // Log 1:1 nach oben — backfillt bei Reconnect (lokal gesammelt)
  } catch (e) { await log("Status senden fehlgeschlagen: " + String((e && e.message) || e)); }
  // Verbindungs-Hinweise IMMER prüfen — auch wenn der Push oben scheiterte (dann meldet's genau die Bridge weg).
  try { await connWatch(bookStatus, loc.books); } catch (_) {}
}

// ---- Haupt-Tick ------------------------------------------------------------------------------------
let _busy = false;
const _lange = {};                   // 09.12.2026: proposalId -> { ts, stake, venue, live, weg } eines langen Auftrags, der nebenher laeuft (geduldige Orbit-Order)
const LANGE_MAX = 3;
const AUFSCHLAG_GILT_MS = 60000;    // so lange trägt eine Zusage des Betreibers, gerechnet ab Ankunft nach der Uhr DIESES Rechners
const AUFSCHLAG_ENDE_MS = 4000;      // 30.12.2026: so lange wartet eine andere Wette im selben Takt auf das Ende der Aufschlag-Order
const AUFSCHLAG_MAX = 10;            // 29.12.2026: Aufschlag-Orders (p.aufschlag, books/orbitxch.js Punkt D) zählen für sich: Sie halten keine andere Wette auf.
const _retryAt = {};                 // proposalId -> fruehester naechster Versuch (ms)
const _rejected = {};                // proposalId -> schon einmal als ungueltig gemeldet
const RETRY_COOLDOWN_MS = 45000;
const _gehalten = {};                // proposalId -> Pause schon einmal gemeldet
// Ein Live-Vorschlag gilt 20 s. Gemessen 12:22–16:24 UTC: 9 von 27 sah der Agent erst nach 20–35 s. Der Takt hat das verursacht: Vor der Abfrage der
// Vorschläge kamen nacheinander Vorgaben, Keepalive, Kontostände, Status und Protokoll, je Anfrage rund 1,2 s, und jede konnte 12 s hängen. Ein Fehler bei den Vorgaben ließ den ganzen Durchlauf aus.
// Jetzt läuft das alles nebenher; der Takt wartet nur noch auf die Vorschläge. Bei einem Netzfehler gelten die letzten gültigen Vorgaben höchstens 60 s weiter. Sagt die Antwort selbst nein (gesperrt, aus, Signatur), gilt das sofort.
const VORGABEN_TAKT_MS = 10000, VORGABEN_GNADE_MS = 60000, VORSCHLAG_FRIST_MS = 6000;
// 11 von 12 verspäteten Orbit-Vorschlägen kamen genau zum 30-s-Wecker an, die 3-s-Schleife lief in diesen Momenten also nicht (Timer oder Worker, im Browser nicht bewiesen). Darum hängt die Abholung nicht mehr an einem Timer:
// Die Bridge hält die Anfrage bis zu 10 s offen und antwortet sofort, wenn sich die eigene Liste ändert (bridge.js). 10 s, damit Vorgaben, Status und Wiederholungen im bisherigen Takt bleiben. Ein Paket für die alte Bridge fragt weiter alle 3 s.
const VORSCHLAG_WARTEN_MS = 10000;
let _vorschlagStand = "", _bridgeHielt = false;
let _cfgState = null, _cfgOkTs = 0, _cfgHolTs = 0, _cfgHolt = false;
async function vorgabenHolen(b) {
  if (_cfgHolt) return;
  _cfgHolt = true; _cfgHolTs = Date.now();
  try {
    let st, netz = false;
    try { st = await fetchConfig(b); } catch (e) {
      // 25.12.2026 (Audit 5.2): 401 heißt, der Zugang wurde im Konto getauscht („Replace my link“). Das ist keine Netzstörung, also ohne Gnadenfrist und mit klarer Ansage.
      const weg = !!b.bridgeKey && /^HTTP 401$/.test(String(e && e.message));
      netz = !weg; st = { ok: false, reason: weg ? "the access of this agent was replaced. Download the agent again in your account" : "bridge not reachable: " + String((e && e.message) || e) };
    }
    if (st.ok) _cfgOkTs = Date.now();
    if (!(netz && _cfgState && _cfgState.ok && Date.now() - _cfgOkTs < VORGABEN_GNADE_MS)) _cfgState = st;
    await store.set("engineCfgState", _cfgState);
  } finally { _cfgHolt = false; }
}
let _stLauf = false, _stNochmal = false;
function statusNebenbei(b, force) {
  if (_stLauf) { if (force) _stNochmal = true; return; }
  _stLauf = true;
  pushStatus(b, _cfgState, force).catch(() => {}).finally(() => { _stLauf = false; if (_stNochmal) { _stNochmal = false; statusNebenbei(b, true); } });
}
let _nebenTs = 0;
// 01.11.2026: Konto lesen (books/konto-lesen.js). Nur nach Zustimmung des Kontoinhabers in den Einstellungen, alle 10 min, nur angehakte Bücher, nur mit der eigenen Bridge. Scheitert ein Buch, laufen die anderen weiter.
const KONTO_TAKT_MS = 600000, KONTO_PAKET = 150, KONTO_BUCHUNGEN = 1000;
let _kontoLauf = false, _kontoTs = 0;
async function kontoSenden(b, buch, teil) {
  const r = await _fetchT(b.bridgeUrl.replace(/\/$/, "") + "/api/konto", { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json", "X-Write-Key": b.bridgeKey, "X-Executor": b.executorId }, body: JSON.stringify(Object.assign({ buch }, teil)) }, 20000);
  if (!r.ok) throw new Error("HTTP " + r.status);
}
async function kontoLesenAlle(b, loc, sofort) {
  if (_kontoLauf || !b.bridgeKey || (!sofort && Date.now() - _kontoTs < KONTO_TAKT_MS)) return;
  if ((await store.get("engineKontoFreigabe", false)) !== true) return;
  _kontoLauf = true; _kontoTs = Date.now();
  try {
    const stand = (await store.get("engineKontoStand", {})) || {};
    for (const k of (loc.books || [])) {
      const ad = ADAPTERS[k];
      if (!ad || typeof ad.kontoLesen !== "function") continue;
      try {
        const m = stand[k] || {}, r = await ad.kontoLesen(k, m);
        if (!r) { stand[k] = Object.assign({}, m, { fehler: "not readable", ts: Date.now() }); continue; }
        const wetten = r.wetten || [], buchungen = (r.buchungen || []).slice(0, KONTO_BUCHUNGEN);
        for (let i = 0; i < wetten.length || i === 0; i += KONTO_PAKET) await kontoSenden(b, k, { wetten: wetten.slice(i, i + KONTO_PAKET), buchungen: i === 0 ? buchungen : [], summen: i === 0 ? r.summen : null, voll: r.voll === true && i + KONTO_PAKET >= wetten.length });
        stand[k] = Object.assign({}, m, r.merker || {}, { voll: m.voll === true || r.voll === true, ts: Date.now(), fehler: null, n: (m.n || 0) + wetten.length });
      } catch (e) { stand[k] = Object.assign({}, stand[k], { fehler: String((e && e.message) || e).slice(0, 120), ts: Date.now() }); }
    }
    await store.set("engineKontoStand", stand);
  } finally { _kontoLauf = false; }
}
// Eine unsichere Wette kann sich später klären (Orbit: Storno abgelehnt, der Rest wurde
// danach doch angenommen). Adapter mit nachlesen(ctx) liefern [{ proposalId, res }]; eine Quittung, die noch uncertain ist, wird an Ort und Stelle
// berichtigt und geht mit dem nächsten Status nach oben (die Bridge zieht placed vor uncertain vor). Höchstens einmal je Minute, nur angehakte Bücher.
const NACHLESEN_TAKT_MS = 60000, NACHLESEN_EILIG_MS = 5000;   // 29.12.2026: eilig = bei Orbit steht noch der Rest einer beendeten Order, den Orbit bisher nicht stornieren liess
// 09.12.2026: Quittungen und Pausen je Buch schreiben jetzt auch Auftraege, die nebenher laufen (geduldige Orbit-Order). Jedes Lesen-aendern-schreiben
// dieser Listen reiht sich hier ein, sonst ueberschriebe einer den anderen und eine Quittung ginge still verloren. Im Schritt selbst nur store.get/set.
let _schreibKette = Promise.resolve();
function nacheinander(f) { const lauf = _schreibKette.then(f); _schreibKette = lauf.catch(() => {}); return lauf; }
let _nachLauf = false, _nachTs = 0;
async function nachlesenAlle(b, loc) {
  const eilig = (loc.books || []).some((k) => ADAPTERS[k] && typeof ADAPTERS[k].nachlesenEilig === "function" && ADAPTERS[k].nachlesenEilig());
  if (_nachLauf || Date.now() - _nachTs < (eilig ? NACHLESEN_EILIG_MS : NACHLESEN_TAKT_MS)) return;
  _nachLauf = true; _nachTs = Date.now();
  try {
    const korr = [];
    for (const k of (loc.books || [])) {
      const ad = ADAPTERS[k];
      if (!ad || typeof ad.nachlesen !== "function") continue;
      try { const r = await ad.nachlesen(Object.assign({}, ctx, { venue: k })); if (Array.isArray(r)) korr.push(...r.map((x) => Object.assign({ venue: k }, x))); } catch (_) {}
    }
    if (!korr.length) return;
    const neu = await nacheinander(async () => {
      const hist = (await store.get("engineReceipts", [])) || [], aus = [];
      for (const kk of korr) {
        if (!kk || !kk.proposalId) continue;
        // 09.12.2026: Eine verwaiste geduldige Order (der Worker brach mitten im Warten ab) hat noch keine Quittung: sie wird hier angelegt.
        if (kk.vorschlag && String(kk.vorschlag.proposalId) === String(kk.proposalId) && !hist.some((x) => x && x.proposalId === kk.proposalId)) {
          const q = CORE.buildReceipt(Object.assign({}, kk.vorschlag, { book: kk.vorschlag.book || kk.venue }), kk.res, { now: Date.now(), executorId: b.executorId, engineVersion: ENGINE_VERSION, status: CORE.receiptStatus(kk.res, false), stakeEur: Number(kk.wunsch) > 0 ? Number(kk.wunsch) : null, latencyMs: null, threw: false });
          hist.push(q); aus.push({ r: q, vorher: null });
          continue;
        }
        const r = hist.find((x) => x && x.proposalId === kk.proposalId && x.status === "uncertain");
        if (!r) continue;
        const aenderung = CORE.nachgelesen(r, kk.res, Date.now());
        if (!aenderung.status) continue;
        const vorher = r.stakeEur;
        Object.assign(r, aenderung);
        aus.push({ r, vorher });
      }
      if (aus.length) await store.set("engineReceipts", CORE.belegeKuerzen(hist, Date.now()));
      return aus;
    });
    if (!neu.length) return;
    for (const { r, vorher } of neu) {
      if (r.status === "failed") await lockRelease(r.proposalId, "read again: failed");
      else await lockSet(r.proposalId, r.status, { book: r.book, eventId: String(r.bookEventId || ""), stake: r.stakeEur });
      if (vorher === null) await log(`read again after a restart: ${r.mkt} ${r.sel} @ ${r.book} · ticket ${r.ticket || "?"} · ${r.status}${r.stakeEur != null ? " " + r.stakeEur + " €" : ""}${r.fillOdds ? " @ " + r.fillOdds : ""}${r.reason ? " · " + r.reason : ""}`);
      else await log(`read again: ${r.mkt} ${r.sel} @ ${r.book} · ticket ${r.ticket || "?"} · was uncertain (${vorher} €) → ${r.status}${r.status === "placed" ? " " + r.stakeEur + " €" + (r.fillOdds ? " @ " + r.fillOdds : "") : ""}`);
    }
    statusNebenbei(b, true);
  } finally { _nachLauf = false; }
}
function nebenarbeit(b, loc) {
  kontoLesenAlle(b, loc).catch(() => {});
  nachlesenAlle(b, loc).catch(() => {});
  if (Date.now() - _cfgHolTs >= VORGABEN_TAKT_MS) vorgabenHolen(b).catch(() => {});
  // TrustDice-Keepalive (Operator-Parität): haelt die Session warm, unabhaengig von Proposals.
  if (Date.now() - _nebenTs >= VORGABEN_TAKT_MS) {
    _nebenTs = Date.now();
    try { if (ADAPTERS.trustdice && ADAPTERS.trustdice.keepalive && (loc.books || []).indexOf("trustdice") >= 0) Promise.resolve(ADAPTERS.trustdice.keepalive(ctx)).catch(() => {}); } catch (_) {}
  }
  statusNebenbei(b);
}
// Dieselbe Meldung nicht bei jedem Takt: Bei 3 s wären das 20 Zeilen in der Minute, und sie verdrängten das Nützliche aus dem Protokoll.
let _meldung = "", _meldungTs = 0;
async function einmalMelden(text) { if (text === _meldung && Date.now() - _meldungTs < 60000) return; _meldung = text; _meldungTs = Date.now(); await log(text); }
// Abgelaufen, bevor der Agent ihn gesehen hat: Der Betreiber erfährt es jetzt per Quittung. Sonst bliebe bei ihm alles gebucht und die Auswahl 36 h gesperrt, obwohl nie gesetzt wurde.
function abgelaufenMelden(b, p, grund) { return ohneSetzenMelden(b, p, "not picked up in time: " + grund); }
async function ohneSetzenMelden(b, p, reason) {
  const dazu = await nacheinander(async () => {
    const hist = (await store.get("engineReceipts", [])) || [];
    if (hist.some((r) => r && r.proposalId === p.proposalId)) return false;
    hist.push(CORE.buildReceipt(p, { reason }, { now: Date.now(), executorId: b.executorId, engineVersion: ENGINE_VERSION, status: "failed", stakeEur: null, latencyMs: 0, threw: false }));
    await store.set("engineReceipts", CORE.belegeKuerzen(hist, Date.now()));
    return true;
  });
  if (dazu) statusNebenbei(b, true);
}
// Rückzug und Zusage der laufenden Orders aus einer frischen Liste.
async function langeAbgleich(b, list) {
  // 28.12.2026: Eine laufende Order, deren Vorschlag nicht mehr in der frischen Liste steht, hat der Betreiber zurückgezogen (bot-sidebar.js orbitWacht, z. B. weil die Fair-Quote gestiegen ist).
  // Der Adapter fragt das über ctx.zurueckgezogen ab. Nur eine gültige Antwort zählt; ein Netzfehler zieht nichts zurück.
  for (const id of Object.keys(_lange)) if (_lange[id] && !_lange[id].weg && !list.some((x) => x && x.proposalId === id)) _lange[id].weg = Date.now();
  // 29.12.2026: Eine Aufschlag-Order gilt nur auf Zeit. Der Betreiber schickt denselben Vorschlag alle 20 s mit neuem aufschlag.gilt und neuer Signatur, solange EV und Pinnacle-Preis stimmen.
  // Jede neuere Zusage (streng größer, darum lässt sich keine alte wiederholen) trägt 60 s ab Ankunft. Bleibt sie aus, storniert der Adapter.
  for (const id of Object.keys(_lange)) {
    const l = _lange[id]; if (!l) continue;                // 30.12.2026: während der Prüfung davor beendet
    const x = l.gilt > 0 && !l.weg ? list.find((y) => y && y.proposalId === id) : null, neu = x && x.aufschlag ? Number(x.aufschlag.gilt) || 0 : 0;
    if (neu > l.gilt && String(x.executorId || "") === String(b.executorId) && (await verifySigned(x, b.secret))) { l.gilt = neu; l.giltBis = Date.now() + AUFSCHLAG_GILT_MS; }
  }
}
// 30.12.2026: Setzt der Takt gerade bei einem anderen Buch (das kann 40 s dauern), holt er so lange keine Liste, und eine stehende Order sähe ihren Rückzug zu spät. Nur dann holt diese Wacht sie
// alle 3 s selbst. Gesetzt wird hier nie etwas.
const LANGE_WACHT_MS = 3000;
let _setzt = false, _listeTs = 0, _wachtLaeuft = false;
async function langeWacht() {
  if (!_setzt || _wachtLaeuft || !Object.keys(_lange).length || Date.now() - _listeTs < LANGE_WACHT_MS - 200) return;
  _wachtLaeuft = true;
  try {
    const b = await boot(), j = b && b.bridgeUrl ? await bridgeGet(b, "/api/proposals", VORSCHLAG_FRIST_MS) : null, list = j && Array.isArray(j.liste) ? j.liste : j;
    if (Array.isArray(list)) { _listeTs = Date.now(); await langeAbgleich(b, list); }
  } catch (_) {} finally { _wachtLaeuft = false; }
}
async function tick() {
  if (_busy) return; _busy = true;
  try {
    const b = await boot();
    if (!b || !b.bridgeUrl || !b.channel || !b.secret) return;
    let loc = await local();
    if (loc.missing) { const r = await restoreLocal(b); if (r) loc = r; }
    if (!_cfgState) await vorgabenHolen(b);                // erster Takt nach dem Start des Service Workers
    nebenarbeit(b, loc);
    const cfgState = _cfgState || { ok: false, reason: "not checked yet" };
    if (!loc.on) return;                                   // der Betreiber hat die App aus
    if (!cfgState.ok) { await einmalMelden("no bets: " + cfgState.reason); return; }
    if (!loc.books.length) { await einmalMelden("no bets: no bookmaker ticked"); return; }

    let list = [];
    const warten = !!b.bridgeKey;
    try {
      const j = await bridgeGet(b, "/api/proposals" + (warten ? "?warte=" + VORSCHLAG_WARTEN_MS + "&kennt=" + encodeURIComponent(_vorschlagStand) : ""), VORSCHLAG_FRIST_MS + (warten ? VORSCHLAG_WARTEN_MS : 0));
      if (j && Array.isArray(j.liste)) { list = j.liste; _vorschlagStand = String(j.stand || ""); _bridgeHielt = true; } else list = j;   // Dienst ohne langes Warten: die blanke Liste wie bisher
    } catch (e) { await einmalMelden("fetch failed: " + String((e && e.message) || e)); return; }
    if (!Array.isArray(list)) return;
    _listeTs = Date.now();
    await langeAbgleich(b, list);
    // Während des Wartens kann der Betreiber die App ausgeschaltet oder Bücher abgewählt haben, und die Vorgaben können neu sein. Es gilt, was JETZT steht.
    loc = await local();
    const cfgJetzt = _cfgState || { ok: false };
    if (!loc.on || !cfgJetzt.ok || !loc.books.length) return;
    const cfg = cfgJetzt.cfg;
    const fired = await lockState();
    const now = Date.now();

    const platzGewartet = new Set();
    for (const p of list) {
      if (!p || !p.proposalId) continue;
      if (String(p.executorId || "") !== String(b.executorId)) continue;      // für jemand anderen
      if (fired[p.proposalId]) continue;                                      // schon behandelt
      // Wiederholungs-Bremse (30.07.): Mit dem 5-s-Burst wurde ein blockiertes Proposal bis zu
      // 180x je TTL erneut versucht — bei Buechern mit Tab-Vordergrund (Jackbit) war der Browser
      // dadurch nicht mehr bedienbar. Erstversuch bleibt sofort, Wiederholungen fruehestens nach 45 s.
      if (_retryAt[p.proposalId] && now < _retryAt[p.proposalId]) continue;
      if ((cfg.books || []).indexOf(p.book) < 0) continue;                    // Buch vom Operator nicht erlaubt
      // Ausfuehrungsort waehlen: bevorzugt die im Proposal genannte Seite, sonst eine gleichwertige
      // Laenderseite, die der Bettor aktiviert hat (z. B. Fonbet GR statt Fonbet .com).
      const venue = venuesFor(p.book).find((v) => loc.books.indexOf(v) >= 0);
      if (!venue) continue;                                                   // keine passende Seite aktiv
      const adapter = ADAPTERS[venue];
      if (!adapter) continue;

      if (!(await verifySigned(p, b.secret))) { await log("ABGELEHNT (Signatur): " + p.proposalId); continue; }
      const v = CORE.validateProposal(p, now, {});
      if (!v.ok) {
        // NUR EINMAL protokollieren: ein abgelaufenes Proposal bleibt bis zum naechsten Publish im
        // Kanal und wurde bisher alle paar Sekunden erneut gemeldet — hunderte Zeilen, die alles
        // Nuetzliche aus dem Protokoll draengten (30.07.).
        if (!_rejected[p.proposalId]) {
          _rejected[p.proposalId] = true;
          await log("refused " + p.proposalId + ": " + v.errors.join("; "));
          // 01.11.2026: Auch ein Vorschlag, den die Pause je Buch bis zum Anpfiff hielt, braucht die Quittung, sonst bliebe er beim Betreiber gebucht.
          if (v.errors.some((x) => /^expired|already started/.test(x))) await abgelaufenMelden(b, p, v.errors.join("; "));
        }
        continue;
      }
      // Sportart (1.2.64): nur an einen Adapter geben, der sie setzt (CORE.adapterSetzt). Sonst wuerde z. B. ein Basketball-
      // Vorschlag bei einem reinen Fussball-Adapter wie Fussball behandelt. Nichts gesendet, nur einmal protokolliert.
      if (!CORE.adapterSetzt(adapter, p.sport)) {
        if (!_rejected[p.proposalId]) {
          _rejected[p.proposalId] = true;
          await log("refused " + p.proposalId + ": this version does not place " + String(p.sport) + " at " + venue);
        }
        continue;
      }

      // Kombiwette (1.2.65): nur an einen Adapter, der Kombis setzt (CORE.adapterKombi). Nichts gesendet, einmal protokolliert.
      if (p.mkt === "parlay" && !CORE.adapterKombi(adapter)) {
        if (!_rejected[p.proposalId]) {
          _rejected[p.proposalId] = true;
          await log("refused " + p.proposalId + ": this version does not place parlays at " + venue);
        }
        continue;
      }

      // Der Operator hat den Einsatz bereits nach SEINEN Vorgaben gerechnet; hier gilt nur noch der
      // vom Operator gesetzte Deckel als Sicherheitsnetz (der Betreiber kann nichts hochdrehen).
      let stake = Math.min(Number(p.stakeEur) || 0, Number(cfg.maxStakeEur) || Number(p.stakeEur) || 0);
      if (!(stake > 0)) { await log("refused " + p.proposalId + ": stake 0"); continue; }
      // zweite Prüfung der Wahl im Konto (signiert in den Vorgaben), dann die Grenzen, die nur auf diesem Rechner stehen.
      const wahl = CORE.wahlPruefen(p, cfg.wahl, stake);
      if (wahl.fehler) { if (!_rejected[p.proposalId]) { _rejected[p.proposalId] = true; await log("refused " + p.proposalId + ": " + wahl.fehler); } continue; }
      // 09.12.2026: Orders, die nebenher laufen (lang), haben noch keine Quittung — ihr Einsatz zaehlt fuer das eigene Tageslimit schon mit.
      const verbraucht = async () => CORE.heuteGesetzt((await store.get("engineReceipts", [])) || [], now) + Object.keys(_lange).reduce((s, k) => s + (Number(_lange[k] && _lange[k].stake) || 0), 0);
      const limits = await store.get("engineLimits", null), eur = await verbraucht();
      let grenze = CORE.eigeneGrenze(wahl.stake, limits, eur);
      const platz = grenze.fehler && !p.aufschlag ? CORE.aufschlagPlatz(wahl.stake, limits, eur, _lange, Date.now()) : null;      // 31.12.2026: Aufschlag-Orders, die dafür weichen (weiter unten, wenn sonst nichts mehr dagegen spricht)
      // Steht nur noch ein hängender Storno im Weg, wartet die Wette, solange sie gilt; nachgefragt wird alle 3 s (_bridgeHielt, siehe tickBurst). Abgelehnt bekäme sie beim Ablauf keine Quittung mehr und bliebe beim Betreiber gebucht.
      if (grenze.fehler && !platz && !p.aufschlag && CORE.aufschlagPlatz(wahl.stake, limits, eur, _lange)) { if (!_gehalten[p.proposalId]) { _gehalten[p.proposalId] = true; await log("waiting " + p.proposalId + ": a premium order within your own daily limit is still being cancelled"); } _vorschlagStand = ""; _bridgeHielt = false; continue; }
      if (grenze.fehler && !platz) { if (!_rejected[p.proposalId]) { _rejected[p.proposalId] = true; await log("refused " + p.proposalId + ": " + grenze.fehler); } continue; }
      stake = platz ? stake : grenze.stake;
      // Pause je Buch aus dem Konto. Der Vorschlag bleibt liegen und kommt im nächsten Takt wieder; gesetzt wird er nur, solange er gilt, und nur über seiner Mindestquote.
      let versuche = (await store.get("engineLetzterVersuch", {})) || {};
      const pauseRest = CORE.pauseRest(p, cfg.wahl, versuche[venue], Date.now());
      if (pauseRest > 0) { if (!_gehalten[p.proposalId]) { _gehalten[p.proposalId] = true; await log("waiting " + p.proposalId + ": pause at " + venue + ", " + Math.ceil(pauseRest / 1000) + " s left"); } continue; }
      // 09.12.2026: Die Pause laeuft ab dem ENDE des Versuchs. Eine geduldige Order an diesem Buch, die noch laeuft, ist nicht zu Ende: mit Pause wartet der Vorschlag.
      if (Object.keys(_lange).some((k) => _lange[k] && _lange[k].venue === venue && !_lange[k].gilt) && CORE.pauseRest(p, cfg.wahl, Date.now(), Date.now()) > 0) { if (!_gehalten[p.proposalId]) { _gehalten[p.proposalId] = true; await log("waiting " + p.proposalId + ": patient order at " + venue + " still running (pause after it)"); } continue; }

      // 09.12.2026: Ein langer Auftrag (Orbit vor dem Anpfiff: die Order steht bis zu ~3 min und wartet auf einen besseren Preis) laeuft nebenher, die
      // anderen Buecher warten nicht darauf. Hoechstens LANGE_MAX zugleich; darueber bleibt der Vorschlag liegen und kommt im naechsten Takt wieder.
      const lang = typeof adapter.lange === "function" && adapter.lange(p) === true;
      // 28.12.2026: Live zählt für sich, drei wartende Orders vor dem Anpfiff halten keine Live-Order auf.
      // 02.01.2027: istAufschlag auch ohne lang. Eine Aufschlag-Order, die nicht mehr warten darf (Ende der Anmeldung), lehnt der Adapter ab; sie darf vorher keine Pause am Buch beginnen, sonst hielte sie normale Wetten auf.
      const istAufschlag = !!p.aufschlag && Number(p.aufschlag.gilt) > 0, aufschlag = lang && istAufschlag;
      if (aufschlag && Object.keys(_lange).filter((k) => _lange[k] && _lange[k].gilt).length >= AUFSCHLAG_MAX) continue;
      if (lang && !aufschlag && Object.keys(_lange).filter((k) => _lange[k] && !_lange[k].gilt && _lange[k].live === (p.live === true)).length >= LANGE_MAX) { if (!_gehalten[p.proposalId]) { _gehalten[p.proposalId] = true; await log("waiting " + p.proposalId + ": " + LANGE_MAX + " patient orders running"); } continue; }
      // 30.12.2026: Aufschlag-Order und eine andere Wette auf dasselbe Spiel (engine-core.js aufschlagSpiel). Die Order wird sofort zurückgezogen; ist sie in 4 s weg, geht es gleich weiter, sonst im nächsten Takt.
      let doppelt = CORE.aufschlagSpiel(p, _lange, await lockState());
      if (doppelt && doppelt.warte) {
        for (const k of doppelt.warte) if (!_lange[k].weg) _lange[k].weg = Date.now();
        if (!_gehalten[p.proposalId]) { _gehalten[p.proposalId] = true; await log("waiting " + p.proposalId + ": the premium order on this match is being cancelled first"); }
        await Promise.race([Promise.all(doppelt.warte.map((k) => _lange[k] && _lange[k].ende)), new Promise((rs) => setTimeout(rs, AUFSCHLAG_ENDE_MS))]);
        doppelt = CORE.aufschlagSpiel(p, _lange, await lockState());
        if ((doppelt && doppelt.warte) || !CORE.validateProposal(p, Date.now(), {}).ok) { _vorschlagStand = ""; continue; }   // "": Die nächste Anfrage kommt sofort zurück
      }
      if (doppelt) { if (!_rejected[p.proposalId]) { _rejected[p.proposalId] = true; await log("NOT placed " + p.proposalId + ": " + doppelt.nein); await ohneSetzenMelden(b, p, doppelt.nein); } continue; }
      if (platz) {
        for (const k of platz) if (_lange[k] && !_lange[k].weg) _lange[k].weg = Date.now();
        if (!_gehalten[p.proposalId]) { _gehalten[p.proposalId] = true; await log("waiting " + p.proposalId + ": " + platz.length + " premium order(s) make room within your own daily limit"); }
        // Je Durchgang einmal auf dieselbe Order warten: Mehrere wartende Wetten hielten sonst alle dahinter auf.
        if (platz.some((k) => !platzGewartet.has(k))) { for (const k of platz) platzGewartet.add(k); await Promise.race([Promise.all(platz.map((k) => _lange[k] && _lange[k].ende)), new Promise((rs) => setTimeout(rs, AUFSCHLAG_ENDE_MS))]); }
        grenze = CORE.eigeneGrenze(wahl.stake, limits, await verbraucht());
        if (grenze.fehler || !CORE.validateProposal(p, Date.now(), {}).ok) { _vorschlagStand = ""; continue; }
        stake = grenze.stake;
        versuche = (await store.get("engineLetzterVersuch", {})) || {};      // War die Order schon zum Teil genommen, hat mit ihrem Ende die Pause am Buch begonnen
        if (CORE.pauseRest(p, cfg.wahl, versuche[venue], Date.now()) > 0) continue;
      }
      // 31.10.2026: Laufen zwei Kopien dieses Agents, setzt nur die erste (bridge.js /api/claim). Ohne Antwort wird nicht gesetzt: Der Vorschlag kommt beim nächsten Takt wieder.
      const anspruch = await bridgeAnspruch(b, p.proposalId);
      if (!anspruch.ok) {
        if (anspruch.andere) { await store.set("engineZweiteKopie", Date.now()); if (!_rejected[p.proposalId]) { _rejected[p.proposalId] = true; await log("NOT placed " + p.proposalId + ": a second copy of this Agent took the bet. Please remove the other copy."); } }
        continue;
      }
      const spiel = CORE.spielKennungen(p);
      await lockSet(p.proposalId, "fired", Object.assign({ book: venue, eventId: String(p.bookRef.eventId), stake }, spiel.length ? { spiel, auf: istAufschlag } : {}));
      const versuchVorher = versuche[venue];
      if (!istAufschlag) await nacheinander(async () => { const v = (await store.get("engineLetzterVersuch", {})) || {}; v[venue] = Date.now(); await store.set("engineLetzterVersuch", v); });   // vor dem Senden: Bricht der Worker mitten im Setzen ab, gilt die Pause trotzdem
      if (lang) {
        const l = _lange[p.proposalId] = { ts: Date.now(), stake, venue, live: p.live === true, weg: 0, gilt: aufschlag ? Number(p.aufschlag.gilt) : 0, giltBis: aufschlag ? Date.now() + AUFSCHLAG_GILT_MS : 0, spiel, ende: null };
        const wacht = setInterval(langeWacht, LANGE_WACHT_MS);
        await log((aufschlag ? "premium" : "patient") + " order at " + venue + " runs alongside: " + p.proposalId);
        l.ende = setzenUndMelden(b, p, adapter, venue, stake, versuchVorher, true).catch((e) => log("exception after placing (stays locked): " + String((e && e.message) || e))).finally(() => { clearInterval(wacht); delete _lange[p.proposalId]; });
      } else { _setzt = true; try { await setzenUndMelden(b, p, adapter, venue, stake, versuchVorher, false); } finally { _setzt = false; } }
    }
  } finally { _busy = false; }
}

// Setzen und melden: Pause je Buch, Sperre, Quittung, Protokoll. 09.12.2026 aus tick() herausgezogen, damit ein langer Auftrag (siehe lang) denselben
// Weg nebenher nehmen kann; der Ablauf ist unveraendert. Listen nur ueber nacheinander(), Sperren ueber lockSet/lockRelease (beide gereiht).
async function setzenUndMelden(b, p, adapter, venue, stake, versuchVorher, lang) {
  const t0 = Date.now();
  let res = null, threw = false;
  // Venue EXPLIZIT mitgeben: mystake/jackbit teilen sich ein Modul, dessen interne _brand-Variable
  // sonst dauerhaft "mystake" bleibt — jede Jackbit-Platzierung lief auf mystake.com (Fund 30.07.).
  try { res = await adapter.place(p, stake, Object.assign({}, ctx, { venue, lang, zurueckgezogen: () => { const l = _lange[p.proposalId]; return !!l && (!!l.weg || (l.gilt > 0 && Date.now() > l.giltBis)); } })); }
  catch (e) { threw = true; res = { reason: String((e && e.message) || e) }; await log("exception while placing (stays locked): " + res.reason); }

  const status = CORE.receiptStatus(res, threw);
  // Die Pause läuft ab dem Ende des Versuchs. „blocked“ hat das Buch nicht erreicht und zählt nicht, außer der Adapter hat dafür die Seite geöffnet (res.seite).
  // 29.12.2026: Eine Aufschlag-Order, die niemand genommen hat, löst keine Pause aus. Nur eine gesetzte (oder unklare) zählt.
  if (!(p.aufschlag && (status === "failed" || status === "blocked"))) await nacheinander(async () => {
    const versuche = (await store.get("engineLetzterVersuch", {})) || {};
    if (status !== "blocked" || (res && res.seite === true)) versuche[venue] = Date.now(); else if (versuchVorher != null) versuche[venue] = versuchVorher; else delete versuche[venue];
    await store.set("engineLetzterVersuch", versuche);
  });
  _retryAt[p.proposalId] = Date.now() + RETRY_COOLDOWN_MS;   // egal wie es ausging: nicht sofort wieder
  // 01.11.2026: res.endgueltig: Das Buch hat abgelehnt, ein neuer Versuch mit demselben Vorschlag brächte nur den nächsten Seitenwechsel.
  if ((status === "blocked" || status === "failed") && !(res && res.endgueltig === true)) await lockRelease(p.proposalId, status);
  else await lockSet(p.proposalId, status, { book: venue, eventId: String(p.bookRef.eventId), stake });

  const receipt = CORE.buildReceipt(p, res, { now: Date.now(), executorId: b.executorId, engineVersion: ENGINE_VERSION, status, stakeEur: stake, latencyMs: Date.now() - t0, threw });
  await nacheinander(async () => {
    const hist = (await store.get("engineReceipts", [])) || [];
    hist.push(receipt);
    await store.set("engineReceipts", CORE.belegeKuerzen(hist, Date.now()));
  });
  await log(`${status}: ${p.mkt}${p.line != null ? " " + p.line : ""} ${p.sel} @ ${p.book} · ${receipt.stakeEur != null ? receipt.stakeEur : stake} €${receipt.partial ? " statt " + receipt.wantStake + " €" : ""} (Floor ${p.minOdds})` + (receipt.fillOdds ? ` · Fill ${receipt.fillOdds}` : "") + (receipt.reason ? ` · ${receipt.reason}` : ""));
  statusNebenbei(b, true);                              // Ergebnis sofort nach oben melden
}

// ---- Bet-Log des Betreibers (kommt fertig gesettlet vom Operator) --------------------------------------
async function fetchMyBetlog() {
  const b = await boot();
  if (!b || !b.bridgeUrl || !b.channel) return [];
  try {
    const doc = await bridgeGet(b, "/api/doc/log-" + b.channel);
    return Array.isArray(doc) ? doc : [];
  } catch (_) { return []; }
}

// ---- Verdrahtung ------------------------------------------------------------------------------------
for (const k of Object.keys(ADAPTERS)) { try { ADAPTERS[k].arm(ctx); } catch (e) { log("arm " + k + " fehlgeschlagen: " + String((e && e.message) || e)); } }
chrome.alarms.create(POLL_ALARM, { periodInMinutes: 0.5 });
// BURST-POLLING (30.07.): Chrome erlaubt keine Alarme unter 30 s — aber INNERHALB eines Alarm-
// Fensters darf eine Schleife alle ~5 s abrufen; die laufende Event-Verarbeitung haelt den Service
// Worker wach. Latenz Proposal->Abholung sinkt von 0-30 s auf 0-3 s (31.10.2026: Takt 3 s statt 5 s). Ein Guard verhindert
// ueberlappende Buersts (Alarm feuert waehrend der vorige Burst noch laeuft).
let _burstBusy = false, _burstBis = 0;
async function tickBurst() {
  _burstBis = Date.now() + 28000;   // 01.11.2026: Jeder Wecker verlängert. Eine offene Anfrage läuft über das Fensterende hinaus, ohne Verlängerung gäbe es danach eine Lücke bis zum nächsten Wecker.
  if (_burstBusy) return;
  _burstBusy = true;
  try {
    let schnell = 0;
    while (Date.now() < _burstBis) {
      const t0 = Date.now();
      _bridgeHielt = false;
      try { await tick(); } catch (_) {}
      // Hat die Bridge geantwortet, geht sofort die nächste Anfrage raus. Der Timer bleibt für Fehler, die alte Bridge und falls die Bridge wiederholt sofort antwortet.
      schnell = _bridgeHielt && Date.now() - t0 < 300 ? schnell + 1 : 0;
      if (!_bridgeHielt || schnell >= 3) await new Promise((rs) => setTimeout(rs, 3000));
    }
  } finally { _burstBusy = false; }
}
chrome.alarms.onAlarm.addListener((a) => { if (a.name === POLL_ALARM) tickBurst(); });
chrome.runtime.onMessage.addListener((msg, _s, reply) => {
  // Notizen aus den Content-Skripten (DOM-Platzierung) ins Protokoll durchreichen.
  if (msg && msg.cmd === "engineNote") { try { log("[" + (msg.src || "content") + "] " + String(msg.msg || "")); } catch (_) {} return false; }
  // 31.10.2026: Alles andere nur von den eigenen Seiten der Erweiterung. Skripte auf den Buchmacher-Seiten schalten hier nichts um und lesen nichts aus.
  // Am Tab allein lässt sich das nicht erkennen: Auch die eigene Seite kann als Tab offen sein (Optionen, Bet-Log), also zählt die Adresse des Absenders.
  if (_s && _s.tab && String(_s.url || "").indexOf(chrome.runtime.getURL("")) !== 0) { reply({ ok: false }); return false; }
  (async () => {
    if (msg && msg.cmd === "engineStatus") {
      const b = await boot(), loc = await local();
      reply({
        version: ENGINE_VERSION, boot: { ok: !!(b && b.bridgeUrl), name: (b && b.name) || "", executorId: (b && b.executorId) || "", boardUrl: (b && b.boardUrl) || "" },
        local: loc, zweiteKopie: Number(await store.get("engineZweiteKopie", 0)) || 0, limits: CORE.limitsNorm(await store.get("engineLimits", null)), cfgState: await store.get("engineCfgState", null),
        books: Object.keys(ADAPTERS).reduce((o, k) => { try { o[k] = ADAPTERS[k].status(k); } catch (_) { o[k] = { ready: false, detail: "—" }; } return o; }, {}),
        log: (await store.get("engineLog", [])) || [], receipts: (await store.get("engineReceipts", [])) || [],
        fired: await lockState(),
      });
    } else if (msg && msg.cmd === "engineSetLimits" && !CORE.limitsLesbar(msg.limits)) { reply({ ok: false, fehler: "zahl" }); }
    else if (msg && msg.cmd === "engineSetLimits") { const v = CORE.limitsNorm(msg.limits); await store.set("engineLimits", v); await log("Own limits changed: per bet " + (v.maxBet || "—") + " · per day " + (v.maxDay || "—")); reply({ ok: true, limits: v }); }
    else if (msg && msg.cmd === "engineSetKonto") { await store.set("engineKontoFreigabe", msg.on === true); await log("Account reading " + (msg.on === true ? "switched on" : "switched off") + " by the account holder"); if (msg.on === true) _kontoTs = 0; reply({ ok: true }); }
    else if (msg && msg.cmd === "engineKontoStatus") { const st = (await store.get("engineKontoStand", {})) || {}, kurz = {}; for (const k of Object.keys(st)) kurz[k] = { ts: st[k].ts, voll: !!st[k].voll, fehler: st[k].fehler || null, n: st[k].n || 0 }; reply({ on: (await store.get("engineKontoFreigabe", false)) === true, stand: kurz }); }
    else if (msg && msg.cmd === "engineSetLocal") { await setLocal({ on: !!msg.on, books: msg.books }); await log("Settings changed: " + (msg.on ? "ON" : "OFF") + " · bookmakers: " + ((msg.books || []).join(", ") || "keine")); await tick(); reply({ ok: true }); }
    else if (msg && msg.cmd === "engineTick") { await tick(); reply({ ok: true }); }
    else if (msg && msg.cmd === "engineBetlog") { reply({ rows: await fetchMyBetlog() }); }
    else reply({ ok: false });
  })();
  return true;
});
