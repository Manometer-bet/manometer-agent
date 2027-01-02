// books/orbitxch.js — Orbit Exchange (orbitxch.com, Betfair-Boerse) fuer External Bettors: nur BACK. 31.10.2026.
//
//
// Portiert aus handleOrbitPlace (background.js). Der Operator setzt ueber edge-push und seinen GR-Chrome; der Kontoinhaber hat nur seinen eigenen
// Orbit-Tab. Darum laeuft hier alles aus diesem Tab, im Seitenkontext (content/orbitxch-place.js, world MAIN): dort ist die Sitzung angemeldet.
// Der Tab liest Anmeldung, Markt und Preis selbst und unmittelbar vor dem Senden; der Edge-Dienst wird nicht gebraucht.
// Nur Fussball, Sieger ganzes Spiel (1X2), vor dem Anpfiff und live. Kein Lay, keine Arb-Beine, keine Maker-Orders, keine Kombis.
// — Basketball Drops auch bei Orbit): dazu Basketball (sport basket), Sieger ueber das
// ganze Spiel = Orbits „Match Odds“ mit genau zwei Laeufern Heim / Gast (inklusive Verlaengerung, wie die Pinnacle-Moneyline), nur home / away,
// nur vor dem Anpfiff. Das Seiten-Script (orbit-back-2) prueft Sportart und Laeufer des Markts selbst; eine aeltere Fassung im Tab wird ersetzt.
// 1.2.91 (08.12.2026): Basketball und die weiteren 2-Weg-Sportarten auch LIVE (siehe vorschlagLesen); Seiten-Script unveraendert orbit-back-3.
//
// AUSWAHL: bookRef.outcomeId = "<Markt>:<Auswahl>", z. B. "1.263704802:2426" (Orbits Nummern, Buch-Sicht, aus dem Edge-Dienst des Operators);
// bookRef.eventId = Orbits Spiel-Nummer. p.sel (home/draw/away) ist Buch-Sicht wie bei Interwetten (bettorBuchSel): der Tab prueft, dass die
// Nummer bei Orbit auf genau dieser Seite sitzt, sonst wird nicht gesetzt (Falle bettor-heim-gast-luecke). Die Engine sucht nie selbst.
// MINDESTQUOTE: p.minOdds ist EFFEKTIV nach 3 % Provision wie im Board; Limit der Order = effektiv → roh → aufwaerts auf Orbits Leiter.
// ABLAUF: EIN BACK-Limit zur Mindestquote, warten (vor dem Anpfiff 4 s; live betDelay + 2,5 s, hoechstens 15 s), Stand lesen, Rest stornieren.
// ERGEBNIS: stake = gematchter Betrag, odds = effektiver Schnitt. Nichts gematcht = failed (keine Wette). Antwort, Stand oder Storno unklar = uncertain.
// NACHLESEN (04.11.2026): Storno nicht bestaetigt = bis 20 s weiter lesen; bleibt es unsicher, liest der Status-Takt bis 3 h nach und berichtigt die Quittung.
// AUFTRAGS-NUMMER: fest je Vorschlag (aus proposalId) und VOR dem Senden auf Platte. Die Engine gibt die Sperre nach failed frei und ruft nach
// 45 s erneut: ein Vorschlag, der einmal gesendet wurde, sendet nie wieder und bekommt das erste Ergebnis zurueck. blocked verbraucht die Nummer nicht.
// 1.2.92 (09.12.2026): VOR DEM ANPFIFF GEDULDIG (Abschnitt GEDULD unten, Seiten-Script orbit-back-4). Live und bei weniger als 20 s Restzeit des
// Vorschlags bleibt der Ablauf oben unveraendert.
// 1.2.95 (28.12.2026): PASST DIE QUOTE, SOFORT NEHMEN + LIVE KURZ WARTEN (Abschnitt GEDULD, letzter Absatz; Seiten-Script orbit-back-6).
"use strict";

const ORIGIN = "https://orbitxch.com", ORIGIN_WWW = "https://www.orbitxch.com";
const TAB_MUSTER = [ORIGIN + "/*", ORIGIN_WWW + "/*"];
const SCRIPT = "content/orbitxch-place.js", KERN = "orbit-back-10";    // KERN wie im Script (1.2.100: -8 = Eishockey und Baseball über MONEY_LINE; 1.2.97: -7 = Aufschlag-Order; 1.2.95: -6 = live bis zur Mindestquote warten; 1.2.94: -5 = Fussball 1. Halbzeit; 1.2.88: -2 = Fussball und Basketball; 1.2.89: -3 = + weitere 2-Weg-Sportarten; 1.2.92: -4 = geduldige Order)
const PROVISION = 0.03;                                                // Orbit: 3 % auf den Netto-Gewinn (wie ORBIT_PROVISION im Operator)
const MIN_EINSATZ = 7, MAX_EINSATZ = 200;                              // Orbit minBetSize 7 €; 200 € = Grenze des Auftragswegs beim Operator
const BACK_FRIST_MS = 4000, LIVE_PUFFER_MS = 2500, LIVE_WARTEN_MAX_MS = 15000;   // so lange darf die Order matchen (ORBIT_BACK_FRIST_MS usw.)
const PING_MS = 5000, OFFEN_MS = 12000, STORNO_MS = 30000, SETZEN_MS = 40000, PROBE_ALLE_MS = 60000, STAND_GILT_MS = 180000;
// 04.11.2026: Nachlesen. Storno nicht bestaetigt: noch hoechstens 20 s alle 2 s lesen; danach liest der Status-Takt (nachlesen unten) bis 3 h nach dem Senden.
// 29.12.2026: Bei gesperrtem Markt (Tor, Videobeweis) lehnt Orbit jeden Storno ab (HTTP 400). Bisher blieb es bei dem einen Versuch, die Order stand nach der
// Sperre weiter im Buch. Jetzt: abgelehnt = alle 4 s ein neuer Versuch (sofortige Order 20 s, wartende 90 s lang, sie haelt niemanden auf), danach im Status-Takt
// alle 5 s, nach 10 min einmal je Minute, bis 3 h. Das Script liest vor jedem Storno und storniert nur einen offenen Rest dieser einen Order.
const STORNO_WARTEND_MS = 90000, STORNO_EILIG_MS = 10 * 60000, STORNO_EILIG_GILT_MS = 15000;
// Nach dem angenommenen Storno wird sofort und dann in diesen Abständen gelesen (vorher fest nach 1,2 s, dann alle
// 2 s), und ein Rückzug weckt die wartende Order nach höchstens WECK_MS. Sonst wartet eine andere Wette auf dasselbe Spiel auf das Ende der Aufschlag-Order.
const STORNO_LESEN_MS = [300, 500, 800, 1200, 2000, 2000], WECK_MS = 250, WEG_AB_MS = 2500;
const NACHLESEN_MS = 20000, NACHLESEN_TAKT_MS = 2000, SPAETER_BIS_MS = 3 * 3600e3, KORREKTUR_GILT_MS = 24 * 3600e3;
const MERKER = "orbitAuftraege", MERKER_MAX = 300, MERKER_TAGE_MS = 7 * 24 * 3600e3;
// 09.12.2026 GEDULD (Abschnitt unten): ab 20 s Restzeit; Lage alle 5 s; 60 % der Zeit (hoechstens 2 min) zum besseren Preis; Schluss 8 s vor dem Ablauf
// des Vorschlags und 1 min vor dem Anpfiff; 2 Stufen Fall = Schluss; 3 unlesbare Lagen in Folge = Schluss; eine verwaiste Order 15 s nach ihrem Ende aufraeumen.
const GEDULD_MIN_MS = 20000, GEDULD_TAKT_MS = 5000, GEDULD_BESSER_ANTEIL = 0.6, GEDULD_BESSER_MAX_MS = 120000;
const GEDULD_RESERVE_MS = 8000, VOR_ANPFIFF_MS = 60000, FALL_STUFEN = 2, LAGE_FEHLER_MAX = 3, WAISE_NACH_MS = 15000;
//. AUFSCHLAG_ZUERST = der Ablauf vom 09.12. (erst 2–5 % ueber dem Markt, dann zur Mindestquote); false = gleich zur Mindestquote.
// LIVE: die Order steht hoechstens 45 s (ab dem Senden, die Annahme-Verzoegerung zaehlt mit); ein Live-Vorschlag wird nur in den ersten 20 s angenommen, wie bisher.
const AUFSCHLAG_ZUERST = false;
const AUFSCHLAG_MS = 300000;                                           // 29.12.2026: eine Aufschlag-Order steht höchstens 5 min (Abschnitt GEDULD, Punkt D)
const LIVE_GEDULD_MS = 45000, LIVE_ANNAHME_MS = 20000, TAB_BELEGT_MS = 300, TAB_BELEGT_MAX = 40, TAB_BELEGT_KURZ_MAX = 12;
// Bis zu zehn Aufschlag-Orders stehen zugleich. Jede liest den Stand darum seltener, je mehr es sind (bis drei alle 5 s wie bisher, bei zehn alle 16 s): Orbit bekommt in der
// Summe nicht mehr Abfragen als vorher bei drei. Rückzug und Ende hängen nicht daran, der Betreiber sieht Fair-Quote, Tor und Lay selbst. Der Tab sendet immer nur eine Order zugleich, mehrere reihen sich ein:
// Aufschlag-Orders fragen alle 1,5 s nach (bis 18 s), jede andere Wette alle 0,3 s (bis 12 s) und hat Vorrang (_vorrang). Bisher fragte auch sie nur alle 1,5 s und gab nach 6 s auf: Live war sie damit
// verloren, vor dem Anpfiff kam sie 45 s später. Den Preis prüft das Seiten-Script bei jedem Versuch neu.
const AUFSCHLAG_LESEN_JE_MS = 1600, AUFSCHLAG_BELEGT_MS = 1500, AUFSCHLAG_BELEGT_MAX = 12;
// 02.01.2027 SITZUNG: Orbit beendet eine Anmeldung rund 10 h nach dem Login (gemessen: 9 h 56 min bis 10 h 01 min). Danach lässt sich eine stehende Order weder lesen noch stornieren.
// Darum endet jede wartende Order spätestens 9 h 50 min nach dem Login, und bis zur neuen Anmeldung geht keine neue wartende Order hinaus.
// Sofortige Wetten laufen weiter. Der Login ist bekannt, wenn der Agent Orbit vorher abgemeldet gesehen hat; sonst (0) gilt keine Grenze. Ist Orbit nach 10 h 10 min noch angemeldet, hat sich in der Zwischenzeit
// jemand neu angemeldet, ohne dass der Agent es sah. Am wahrscheinlichsten war das beim Ende der alten Anmeldung; als neuer Beginn gilt darum das Ende der alten (10 h). Rund um das Ende
// fragt der Agent Orbit bei jedem Heartbeat, damit auch eine kurze Ab- und Anmeldung auffällt.
const SITZUNG = "orbitSitzung", SITZUNG_SCHLUSS_MS = 590 * 60e3, SITZUNG_LAENGE_MS = 600 * 60e3, SITZUNG_IRRTUM_MS = 610 * 60e3, SITZUNG_LUECKE_MS = 10 * 60e3, PROBE_ENDE_MS = 15000, NACHFRAGE_MS = 2000;
const LEITER = [[2, 0.01], [3, 0.02], [4, 0.05], [6, 0.1], [10, 0.2], [20, 0.5], [30, 1], [50, 2], [100, 5], [1000, 10]];   // Orbits Preisleiter (wie im Seiten-Script)

export const id = "orbitxch";
export const sports = { fb: true, basket: true, tennis: true, icehockey: true, volleyball: true, amfootball: true, baseball: true };   // 1.2.88: Basketball, 1.2.89: die weiteren 2-Weg-Drop-Sportarten, 1.2.91: alle auch live (siehe vorschlagLesen); Handball fuehrt Orbit nicht
export const hosts = { orbit: { origin: ORIGIN, www: ORIGIN_WWW } };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r2 = (x) => Math.round((Number(x) || 0) * 100) / 100;
const effektiv = (roh, nk) => (roh > 1 ? Math.round((1 + (roh - 1) * (1 - PROVISION)) * (nk || 1000)) / (nk || 1000) : null);
// n Stufen unter p auf Orbits Leiter (p liegt auf der Leiter; die Stufe darunter gehoert zu dem Band, in dem p liegt: unter 2,00 kommt 1,99, unter 2,02 kommt 2,00).
function stufenAb(p, n) {
  let x = Number(p);
  for (let i = 0; i < n && x > 1.01; i++) { let st = 10; for (const [bis, s] of LEITER) if (x <= bis + 1e-9) { st = s; break; } x = Math.round((x - st) * 100) / 100; }
  return x;
}
const uhrzeit = (ts) => new Date(ts).toISOString().slice(11, 19);
function tabsQuery(q) { return new Promise((rs) => { try { chrome.tabs.query(q, (t) => rs(t || [])); } catch (_) { rs([]); } }); }
function tabCreate(props) { return new Promise((rs) => { try { chrome.tabs.create(props, (t) => rs(t)); } catch (_) { rs(null); } }); }
function tabGet(tabId) { return new Promise((rs) => { try { chrome.tabs.get(tabId, (x) => rs(chrome.runtime.lastError ? null : x)); } catch (_) { rs(null); } }); }
async function waitComplete(tabId, ms) {
  const t0 = Date.now();
  for (;;) {
    const t = await tabGet(tabId);
    if (!t) return false;
    if (t.status === "complete") return true;
    if (Date.now() - t0 > ms) return false;
    await sleep(300);
  }
}
// Auftrag im Seitenkontext des Tabs. Keine Nachricht, kein Inhaltsskript: executeScript gibt das Ergebnis (auch eines Promise) direkt zurueck.
// Ohne Antwort innerhalb der Frist: { error } — was das heisst, entscheidet der Aufrufer (vor dem Senden blocked, danach uncertain).
async function imTab(tabId, auftrag, fristMs) {
  let t = null;
  const frist = new Promise((rs) => { t = setTimeout(() => rs({ error: "no answer from the tab within " + Math.round(fristMs / 1000) + " s" }), fristMs); });
  const lauf = (async () => {
    const res = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: (a) => (window.__engineOrbit ? window.__engineOrbit.auftrag(a) : { gesendet: false, fehltKern: true }), args: [auftrag] });
    return (res && res[0] && res[0].result) || { error: "empty answer from the tab" };
  })().catch((e) => ({ error: String((e && e.message) || e).slice(0, 120) }));
  try { return await Promise.race([lauf, frist]); } finally { clearTimeout(t); }
}
// Script im Tab und passende Fassung? Eine andere Fassung wird durch das Einspritzen ersetzt. Rueckgabe null oder der Grund.
async function kernBereit(tabId) {
  let p = await imTab(tabId, { art: "ping" }, PING_MS);
  if (p && p.ok && p.kern === KERN) return null;
  try { await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", files: [SCRIPT] }); }
  catch (e) { return "script injection failed: " + String((e && e.message) || e).slice(0, 80); }
  p = await imTab(tabId, { art: "ping" }, PING_MS);
  return p && p.ok && p.kern === KERN ? null : "page script did not answer" + (p && p.error ? " (" + p.error + ")" : "");
}
// 29.12.2026: Laedt die Orbit-Seite neu, waehrend eine Order wartet, ist das Script weg (fehltKern); wird der Tab geschlossen, meldet Chrome „No tab with id“. In
// beiden Faellen wurde nichts ausgefuehrt. Vorher endete das Warten nach drei solchen Lesungen, und auch der Storno kam nie an: die Order blieb bei Orbit stehen.
// Darum fuer Lesen und Stornieren (nie fuer „setzen“): Script neu einspritzen bzw. einen anderen Orbit-Tab nehmen und denselben Auftrag einmal wiederholen.
// Mit ctx (nur beim Storno) wird notfalls ein Orbit-Tab im Hintergrund geoeffnet.
const nichtAusgefuehrt = (r) => !!r && (r.fehltKern === true || /No tab with id/i.test(String(r.error || "")));
async function imTabFest(tabId, auftrag, fristMs, ctx) {
  const r = await imTab(tabId, auftrag, fristMs);
  if (!nichtAusgefuehrt(r)) return r;
  let ziel = tabId, grund = "";
  if (r.fehltKern !== true) { const t = ctx ? await seitenTab(ctx) : { tabId: ((await offeneTabs())[0] || {}).id }; ziel = t.tabId; grund = t.error || ""; }
  if (ziel != null && !grund) grund = (await kernBereit(ziel)) || "";
  if (ziel == null || grund) return Object.assign({}, r, { error: grund || r.error || "no Orbit tab open" });
  const n = await imTab(ziel, auftrag, fristMs);
  return nichtAusgefuehrt(n) ? Object.assign({}, n, { error: n.error || "the Orbit page was reloaded" }) : n;
}
async function offeneTabs() {
  const tabs = (await tabsQuery({ url: TAB_MUSTER })).filter((t) => t && t.id != null && !t.discarded);
  return tabs.sort((a, b) => (String(b.url || "").indexOf(ORIGIN + "/") === 0 ? 1 : 0) - (String(a.url || "").indexOf(ORIGIN + "/") === 0 ? 1 : 0));   // orbitxch.com vor www (HAR, Sitzung)
}
// Jeder offene Orbit-Tab genuegt (die Abrufe brauchen kein Spiel auf dem Schirm); ist keiner offen, wird einer im Hintergrund geoeffnet.
async function seitenTab(ctx) {
  let tab = (await offeneTabs())[0] || null, neu = false;
  if (!tab) {
    tab = await tabCreate({ url: ORIGIN + "/customer/sport/1", active: false });
    if (!tab || tab.id == null) return { error: "could not open a tab for " + ORIGIN };
    neu = true; ctx.log("orbitxch: kein Orbit-Tab offen — im Hintergrund geoeffnet");
  }
  if (neu || tab.status !== "complete") { await waitComplete(tab.id, 25000); if (neu) await sleep(1500); }
  const grund = await kernBereit(tab.id);
  return grund ? { error: grund } : { tabId: tab.id };
}

// ---- Stand fuer die Anzeige und den Heartbeat ------------------------------------------------------------------------------------------------
let _auth = { ready: false, ts: 0, why: "" };
function standMerken(ready, why) { _auth = { ready, ts: Date.now(), why }; }
// Beginn der Anmeldung (Abschnitt SITZUNG oben): ab = zuletzt abgemeldet gelesen, seit = Login, beide 0 = unbekannt. Nur eindeutige Auskünfte von Orbit zählen; „Tab zu“ oder „nicht lesbar“ ändern nichts.
let _sitz = { seit: 0, ab: 0 }, _sitzGeladen = false, _sitzNeu = false;
function sitzungLesung(an) {
  const j = Date.now();
  if (!an) _sitz = { seit: 0, ab: j };
  // Zwischen „abgemeldet“ und „angemeldet“ liegt sonst höchstens eine Minute: der Login war frühestens bei der letzten abgemeldeten Auskunft. Nach einer langen Lücke (Browser war zu) zählt diese Auskunft selbst.
  else if (_sitz.ab > 0) _sitz = { seit: j - _sitz.ab <= SITZUNG_LUECKE_MS ? _sitz.ab : j, ab: 0 };
  else if (_sitz.seit > 0 && j - _sitz.seit > SITZUNG_IRRTUM_MS) _sitz = { seit: j - _sitz.seit < 2 * SITZUNG_LAENGE_MS ? _sitz.seit + SITZUNG_LAENGE_MS : 0, ab: 0 };   // viel später: nichts mehr bekannt
  else return;
  _sitzNeu = true;
}
async function sitzungLaden(ctx) {
  if (_sitzGeladen || !ctx || typeof ctx.storageGet !== "function") return;
  let v; try { v = await ctx.storageGet(SITZUNG); } catch (_) { return; }
  if (_sitzGeladen) return;
  _sitzGeladen = true;
  if (!_sitzNeu && v && Number(v.seit) >= 0 && Number(v.ab) >= 0) _sitz = { seit: Math.min(Number(v.seit), Date.now()), ab: Math.min(Number(v.ab), Date.now()) };
}
async function sitzungMerken(ctx) {
  if (!_sitzNeu || !ctx || typeof ctx.storageSet !== "function") return;
  _sitzNeu = false;
  try { await ctx.storageSet(SITZUNG, Object.assign({}, _sitz)); } catch (_) { _sitzNeu = true; }
}
const sitzungSchluss = () => (_sitz.seit > 0 ? _sitz.seit + SITZUNG_SCHLUSS_MS : Infinity);
const ortszeit = (ts) => { const d = new Date(ts); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };   // für den Kontoinhaber, darum die Uhr seines Rechners
async function probeAuth(ctx) {
  await sitzungLaden(ctx);
  const tab = (await offeneTabs())[0];
  if (!tab) { standMerken(false, "Orbit tab not open — open orbitxch.com and sign in"); return _auth; }
  const grund = await kernBereit(tab.id);
  if (grund) { standMerken(false, "Orbit: " + grund); return _auth; }
  let a = await imTab(tab.id, { art: "anmeldung" }, OFFEN_MS);
  // Die erste Auskunft „abgemeldet“ zählt nicht allein: Eine einzelne Fehlerseite verschöbe sonst den bekannten Beginn der Anmeldung. Bestätigt wird sie nach 2 s.
  if (a && a.ok && a.angemeldet !== true && !(_sitz.ab > 0)) { await sleep(NACHFRAGE_MS); a = await imTab(tab.id, { art: "anmeldung" }, OFFEN_MS); }
  if (!a || !a.ok) standMerken(false, "Orbit: sign-in state not readable" + (a && (a.grund || a.error) ? " (" + (a.grund || a.error) + ")" : ""));
  else if (a.http === 403) standMerken(false, "Orbit refuses this network exit (HTTP 403)");
  else { if (a.angemeldet === true || (Number(a.http) < 500 && a.http !== 429)) sitzungLesung(a.angemeldet === true); /* ein Serverfehler ist keine Abmeldung. Den genauen Code, mit dem Orbit „abgemeldet“ sagt, kennen wir nicht; darum zählt jede andere Antwort */ standMerken(a.angemeldet === true, a.angemeldet === true ? "signed in" : "signed out — sign in at orbitxch.com"); }
  await sitzungMerken(ctx);
  return _auth;
}
export function arm() { /* nichts vorzuwaermen — die Sitzung lebt in der Seite */ }
export function status() {
  if (!_auth.ts || Date.now() - _auth.ts > STAND_GILT_MS) return { ready: false, detail: "sign-in not checked yet (keep orbitxch.com open and signed in)" };
  const detail = _auth.why || (_auth.ready ? "signed in" : "not signed in");
  return { ready: !!_auth.ready, detail: _auth.ready && _sitz.seit > 0 ? detail + " · Orbit ends this sign-in at about " + ortszeit(_sitz.seit + SITZUNG_LAENGE_MS) : detail };
}
// Der Heartbeat ruft balance() fuer aktive Buecher: hier nur als Anmelde-Probe (wie Superbet). Den Kontostand fuehrt Orbit nur im General-Socket → null.
export async function balance(_buch, ctx) {
  const amEnde = _sitz.seit > 0 && Date.now() - _sitz.seit > SITZUNG_SCHLUSS_MS - 5 * 60e3;
  if (Date.now() - _auth.ts >= (amEnde ? PROBE_ENDE_MS : PROBE_ALLE_MS)) await probeAuth(ctx);
  return null;
}

// ---- Auftrags-Nummer, auf Platte ---------------------------------------------------------------------------------------------------------------
function auftragNr(p) {
  const s = String(p && p.proposalId != null ? p.proposalId : "").replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 130);
  return s.length >= 4 ? "o-" + s : null;
}
let _kette = Promise.resolve();
function merkerAendern(ctx, f) {
  const lauf = _kette.then(async () => {
    const m = Object.assign({}, (await ctx.storageGet(MERKER)) || {});
    f(m);
    const jetzt = Date.now(), alle = Object.keys(m).sort((a, b) => (Number(m[a] && m[a].ts) || 0) - (Number(m[b] && m[b].ts) || 0));
    for (let i = 0; i < alle.length; i++) if (alle.length - i > MERKER_MAX || jetzt - (Number(m[alle[i]] && m[alle[i]].ts) || 0) > MERKER_TAGE_MS) delete m[alle[i]];
    await ctx.storageSet(MERKER, m);
  });
  _kette = lauf.catch(() => {});
  return lauf;
}
// Steht die Nummer wirklich auf Platte? store.set der Engine schluckt Fehler, also wird zurueckgelesen. Ohne Beleg wird nicht gesendet.
async function merkeSenden(ctx, nr) {
  try {
    await merkerAendern(ctx, (m) => { m[nr] = { stand: "senden", ts: Date.now() }; });
    const v = await ctx.storageGet(MERKER);
    return !!(v && v[nr] && v[nr].stand === "senden");
  } catch (_) { return false; }
}
async function merkeFertig(ctx, nr, res) { try { await merkerAendern(ctx, (m) => { m[nr] = { stand: "fertig", ts: Date.now(), res }; }); } catch (_) { ctx.log("orbitxch: Ergebnis zur Auftrags-Nummer nicht gespeichert"); } }
async function vergiss(ctx, nr) { try { await merkerAendern(ctx, (m) => { delete m[nr]; }); } catch (_) {} }

// ---- Vorschlag pruefen (vor jedem Tab-Zugriff) ---------------------------------------------------------------------------------------------------
const AUSWAHL_FORM = /^(1\.\d{5,12}):(\d{1,12})$/;
function vorschlagLesen(p, stakeEur) {
  const nein = (fehler) => ({ fehler });
  const feed = (p.sport == null || p.sport === "") ? "fb" : String(p.sport);
  if (!sports[feed]) return nein("Orbit: sport " + feed + " is not connected (football, basketball, tennis, ice hockey, volleyball, American football, baseball)");
  // – „Überall ist am besten!“): alle
  // 2-Weg-Sportarten auch live. Das Seiten-Script (orbit-back-3) prueft die Phase selbst und unabhaengig von der Sportart: live nur, wenn Orbits
  // Preisbild inPlay meldet, Markt OPEN, Laeufer ACTIVE; gewartet wird wie im Fussball (betDelay + 2,5 s, hoechstens 15 s).
  const live = p.live === true || !!(p.eventIdentity && p.eventIdentity.live === true);
  if ((p.mkt || "ml") !== "ml") return nein("Orbit: market " + String(p.mkt) + " is not connected (match winner only)");
  // Fussball 1. Halbzeit (scope h1) = Orbits Markt
  // HALF_TIME „Half Time“. Gemessen 16.12. im Konto (Fleetwood – Everton): eigene Markt-Nummer, dieselben drei Laeufer mit denselben
  // Auswahl-Nummern wie Match Odds („The Draw“ 58805), Provision 3, turnInPlayEnabled. Das Seiten-Script prueft den Markt-Typ je scope.
  const scope = (p.scope == null || p.scope === "") ? "match" : String(p.scope);
  if (!(scope === "match" || (scope === "h1" && feed === "fb"))) return nein("Orbit: scope " + scope.slice(0, 12) + " is not connected (whole match; 1st half only in football)");
  if (p.line != null || p.legs != null) return nein("Orbit: lines and parlays are not connected");
  if (p.side != null && String(p.side).toUpperCase() !== "BACK") return nein("Orbit: only BACK is connected");
  if (!(p.sel === "home" || p.sel === "draw" || p.sel === "away")) return nein("Orbit: selection side " + String(p.sel).slice(0, 8) + " unknown");
  if (feed !== "fb" && p.sel === "draw") return nein("Orbit: " + (feed === "basket" ? "basketball" : feed) + " has no draw (home or away only)");
  const eventId = String((p.bookRef && p.bookRef.eventId) == null ? "" : p.bookRef.eventId);
  if (!/^\d{5,15}$/.test(eventId)) return nein("Orbit: bookRef.eventId missing");
  const m = AUSWAHL_FORM.exec(String((p.bookRef && p.bookRef.outcomeId) == null ? "" : p.bookRef.outcomeId));
  if (!m) return nein("Orbit: bookRef.outcomeId missing or not <market>:<selection> (without the exact selection of the operator nothing is placed)");
  if (!(Number(p.minOdds) > 1)) return nein("Orbit: minimum odds missing");
  const einsatz = r2(stakeEur);
  if (!(einsatz >= MIN_EINSATZ)) return nein("Orbit: stake " + einsatz + " € below the Orbit minimum " + MIN_EINSATZ + " €");
  if (einsatz > MAX_EINSATZ) return nein("Orbit: stake " + einsatz + " € above " + MAX_EINSATZ + " €");
  return { eventId, marketId: m[1], selectionId: m[2], sel: p.sel, sport: feed, scope, einsatz, minOdds: Number(p.minOdds), live, aufschlag: istAufschlag(p) };
}

// Eine Order lesen (nur diese Nummer). { lesbar, anzahl, wette } — wette nur, wenn genau eine Zeile.
async function wetteLesen(tabId, marketId, ticket) {
  const o = await imTabFest(tabId, { art: "offen", marketId, offerId: ticket }, OFFEN_MS);
  if (!o || !o.ok || !Array.isArray(o.wetten)) return { lesbar: false, grund: (o && (o.grund || o.error)) || "empty" };
  const z = o.wetten.filter((x) => x && String(x.offerId) === String(ticket));
  return { lesbar: true, anzahl: z.length, wette: z.length === 1 ? z[0] : null };
}
// Rest einer Order stornieren und den Stand danach bestimmen. Ein neuer Storno nur, wenn Orbit den vorigen nicht angenommen hat. Rueckgabe { bestaetigt, stand, s, nachgelesen }.
// (09.12.2026 aus setzenEinmal herausgezogen, damit die geduldige Order genau denselben Weg nimmt; Ablauf unveraendert.)
async function restWeg(tabId, v, ticket, wt, ctx, dauer = NACHLESEN_MS) {
  const lies = () => wetteLesen(tabId, v.marketId, ticket), storno = (schnell) => imTabFest(tabId, Object.assign({ art: "storno", marketId: v.marketId, offerId: ticket }, schnell ? { schnell: true } : {}), STORNO_MS, ctx);
  let s = await storno(true);
  // 31.12.2026: Ein Rückzug wartet nur noch die Annahme-Verzögerung ab, nicht mehr das erste Lesen. Steht die Order so früh noch nicht im Buch, gleich noch einmal, höchstens dreimal.
  for (let i = 0; i < 3 && s && s.fehlt === true; i++) { await sleep(1000); s = await storno(true); }
  let bestaetigt = !!(s && s.ok === true), stand = (s && s.danach) || (s && s.davor) || wt, nachgelesen = false;
  // Storno angenommen, Rest aber noch im Buch: nur noch einmal LESEN, kein zweiter Storno. In orbit-auftraege.ndjson zeigte das Lesen nach 1,2 s
  // bei 30 von 170 BACK-Stornos noch PLACED; zwei spaetere Lesungen (58 s) zeigten CANCELLED.
  if (!bestaetigt && s && s.angenommen === true) {
    for (let i = 0, fehlt = 0, seit = 0; !bestaetigt && i < STORNO_LESEN_MS.length; i++) {
      await sleep(STORNO_LESEN_MS[i]); seit += STORNO_LESEN_MS[i];
      const n = await lies();
      if (n.wette) { fehlt = 0; stand = n.wette; bestaetigt = !(Number(n.wette.sizeRemaining) > 0); }
      else if (n.lesbar && !n.anzahl && !(Number(stand.sizeMatched) > 0) && ++fehlt >= 2 && seit >= WEG_AB_MS) { stand = Object.assign({}, stand, { sizeRemaining: 0, offerState: "GONE" }); bestaetigt = true; }   // eine fehlende Zeile gilt erst beim zweiten Mal und frühestens WEG_AB_MS nach dem Storno: Vorher kann ein genommener Teil noch unsichtbar sein
    }
  }
  if (!bestaetigt && s && s.angenommen === true) s = Object.assign({}, s, { grund: "cancel not confirmed (rest " + r2(stand.sizeRemaining) + " €)" });
  // Pohang–Gamba, Unentschieden live: Orbit lehnte den Storno ab (HTTP 400), gemeldet
  // wurden 0,27 statt 10 €, der Rest wurde danach doch angenommen. Darum weiter LESEN, bis kein Rest mehr im Buch steht (angenommen, gestrichen
  // oder verfallen). Fehlt die Zeile, wird nichts geraten. 29.12.2026: Hat Orbit den Storno nicht angenommen, ist jede zweite Runde ein neuer Versuch.
  if (!bestaetigt) {
    ctx.log(`orbitxch: Storno nicht bestaetigt (${String((s && (s.grund || s.error)) || "?").slice(0, 60)}) · Order ${ticket} · lese bis ${dauer / 1000} s nach${s && s.angenommen === true ? "" : ", storniere erneut"}`);
    const ab = Date.now();
    for (let i = 1; i <= dauer / NACHLESEN_TAKT_MS && Date.now() - ab < dauer && Number(stand.sizeRemaining) > 0; i++) {
      await sleep(NACHLESEN_TAKT_MS);
      if (i % 2 === 0 && !(s && s.angenommen === true)) {
        s = await storno();
        if (s && (s.danach || s.davor)) stand = s.danach || s.davor;
        if (s && s.ok === true && s.nichtsOffen !== true) ctx.log(`orbitxch: Storno angenommen · Order ${ticket} · nach ${(i * NACHLESEN_TAKT_MS) / 1000} s`);
        continue;
      }
      const n = await lies();
      if (n.wette) stand = n.wette;
      else if (n.lesbar && !n.anzahl) break;
    }
    bestaetigt = !(Number(stand.sizeRemaining) > 0) && String(stand.offerId) === String(ticket) && String(stand.side) === "BACK" && String(stand.selectionId) === v.selectionId;
    nachgelesen = bestaetigt;
  }
  return { bestaetigt, stand, s, nachgelesen };
}

// ---- 09.12.2026 GEDULD vor dem Anpfiff ---------------------------------------------------------------------------------------------------------
// Betreiber: „Man muss die Order einstellen und dann mal ein paar Minuten warten, logischerweise canceln, wenn die Quote wieder fallen sollte. Aber man kann
// da mehr probieren Orders zu einem höheren Preis angenommen zu bekommen … ICH würde manuell niemals nur den angezeigten Preis einstellen, nicht mal bei
// hoher Liqui.“ — „Baue mal einfach das was du denkst was uns mehr Wetten ermöglicht und eventuell bessere Quoten bei Orbit, auch wenn mal was nicht
// angenommen wird.“ — „Smart und Endstand bitte.“
// Befund 30.11.–09.12. (Protokolle der Agents): 135 Absagen „below min“ (Median 3 % unter der Mindestquote, 53 innerhalb 2 %), 57 Orders ohne Fuellung
// in 4 s. Die Geduld des Arb-Hedges (gleiche Rechnung, Lay-Seite) brachte im Median +0,83 % gegen den Markt.
// NUR vor dem Anpfiff und nur, wenn der Vorschlag noch mindestens 20 s gilt (Ende = 8 s vor seinem Ablauf, spaetestens 1 min vor dem Anpfiff).
// Ein Vorschlag lebt nur so lange, wie die Fair-Quote des Betreibers als frisch gilt: laenger steht keine Order.
//   1. Order zum besseren Preis (Seiten-Script geduldPreis: Markt + 5/3/2 % nach Tiefe, vorne in der Schlange, nie unter der Mindestquote). Liegt der
//      Markt unter der Mindestquote, steht sie zur Mindestquote und wartet (vorher: Absage). Stufe 1 dauert 60 % der Zeit, hoechstens 2 min.
//   2. Danach: Rest bestaetigt stornieren, dann den Rest als zweite Order zur Mindestquote. Liegt der Markt darueber, fuellt die Boerse sofort zum
//      Markt (wie bisher); sonst steht sie zur Mindestquote bis zum Ende. Steht Order 1 schon zur Mindestquote, bleibt sie einfach stehen. Ist der
//      Rest kleiner als Orbits Mindesteinsatz, bleibt Order 1 zu ihrem Preis stehen.
//   3. Alle 5 s Lage (Stand + Preisbild). Schluss: alles gematcht; Markt nicht OPEN, in-play, Auswahl nicht aktiv. QUOTE FAELLT: In Stufe 1 faellt der
//      Back-Preis unter den hoechsten Stand ueber der Mindestquote → liegt er noch darueber, sofort Stufe 2 (sichern), sonst Schluss (falls der Markt
//      zu Beginn ueber der Mindestquote lag). Immer Schluss, wenn er 2 Stufen unter den Stand beim Beginn der Stufe faellt.
//   4. Schluss: alle Reste stornieren (derselbe Weg wie oben). Ergebnis: gematchte Summe, effektiver Schnitt; nichts gematcht = failed (keine Wette).
// Nie zwei Orders zugleich mit Rest im Buch: die zweite geht erst raus, wenn der Rest der ersten bestaetigt weg ist. Nummern und Ende stehen sofort
// auf Platte (Merker „laeuft“). Bricht der Worker mitten im Warten ab, storniert nachlesen() die Reste 15 s nach dem Ende und meldet das Ergebnis.
//
//. Bilanz 09.–28.12.: 49 Orders lagen beim Start schon ueber der Mindestquote; 8 brachten den
// besseren Preis (+1,9 %), 22 gingen danach zum Markt weg, 19 gar nicht, meist weil die Quote waehrend des Wartens fiel. Live seit 19.12.: 74 Absagen knapp
// unter der Mindestquote (45 davon hoechstens 2 %), 42 Orders nach 6–8 s ohne Fuellung storniert.
//   A. SOFORT NEHMEN: Punkt 1 oben entfaellt (AUFSCHLAG_ZUERST = false). Die erste Order geht zur Mindestquote: Liegt der Markt darueber, fuellt die Boerse
//      sofort zum Markt; nur ein Rest, oder die ganze Order bei einem Markt darunter, steht zur Mindestquote. Das Ende gilt wie in Punkt 3 und 4.
//   B. LIVE KURZ WARTEN: dieselbe Order auch im laufenden Spiel, hoechstens 45 s und nur, wenn der Markt hoechstens 2 % unter der Mindestquote liegt (prueft
//      das Seiten-Script). Der Vorschlag muss dafuer lang genug gelten (75 s); mit 20 s Frist laeuft live wie bisher.
//   C. RUECKZUG: Steigt die Fair-Quote, waere die Order zu billig. Der Betreiber sieht das und nimmt den Vorschlag aus seiner Liste; die Engine
//      merkt es beim naechsten Abruf (ctx.zurueckgezogen), der Rest wird sofort storniert. Die Fair-Quote selbst erfaehrt der Agent nie.
// 29.12.2026 AUFSCHLAG:
//
//   D. Trägt der Vorschlag das signierte Feld aufschlag, ist die Mindestquote der Order-Preis: zwischen Back und Lay, nie über dem Lay (bot-core.js orbitAufschlag beim Betreiber). Eine Order,
//      vor dem Anpfiff und live bis zu 5 min. Der Fall des Marktes beendet sie nicht (sie steht mit Absicht darüber), alle anderen Enden gelten: Markt nicht OPEN (Tor), Anpfiff, Auswahl
//      nicht aktiv, Lage nicht lesbar. ZURÜCKZIEHEN kann der Betreiber hier auch vor dem Anpfiff. Dazu gilt die Order nur auf Zeit (aufschlag.gilt, rund 60 s): Der Betreiber verlängert,
//      solange EV und Pinnacle-Preis da sind (engine-sw.js). Fällt er aus, storniert der Agent von selbst.
const istAufschlag = (p) => !!(p && p.aufschlag && typeof p.aufschlag === "object" && Number(p.aufschlag.gilt) > 0);
const istLive = (p) => !!p && (p.live === true || !!(p.eventIdentity && p.eventIdentity.live === true));
function geduldBis(p, jetzt) {
  if (!p) return 0;
  const ts = Number(p.tsCreated), ttl = Number(p.ttlMs), start = Number(p.startsTs), schluss = sitzungSchluss();   // 02.01.2027: keine wartende Order über das Ende der Anmeldung hinaus
  if (!(ts > 0) || !(ttl > 0)) return 0;
  if (istAufschlag(p)) { const b = Math.min(schluss, ts + ttl - GEDULD_RESERVE_MS, jetzt + AUFSCHLAG_MS, !istLive(p) && start > 0 ? start - VOR_ANPFIFF_MS : Infinity); return b - jetzt >= GEDULD_MIN_MS ? b : 0; }
  if (istLive(p)) { const b = Math.min(schluss, ts + ttl - GEDULD_RESERVE_MS, jetzt + LIVE_GEDULD_MS); return b - jetzt >= GEDULD_MIN_MS ? b : 0; }
  const bis = Math.min(schluss, ts + ttl - GEDULD_RESERVE_MS, start > 0 ? start - VOR_ANPFIFF_MS : Infinity);
  return bis - jetzt >= GEDULD_MIN_MS ? bis : 0;
}
// Die Engine laesst einen langen Auftrag nebenher laufen (engine-sw.js), damit die anderen Buecher nicht warten.
export function lange(p) { return geduldBis(p, Date.now()) > 0; }
function vorschlagKurz(p) {   // fuer die Quittung einer verwaisten Order: nur, was buildReceipt liest
  return { proposalId: String(p.proposalId), book: p.book, sport: p.sport, mkt: p.mkt, scope: p.scope || "match", sel: p.sel, line: p.line != null ? p.line : null, minOdds: p.minOdds, bookRef: { eventId: p.bookRef && p.bookRef.eventId != null ? String(p.bookRef.eventId) : null } };
}
async function merkeLauf(ctx, nr, lauf) { try { await merkerAendern(ctx, (m) => { m[nr] = { stand: "laeuft", ts: (m[nr] && m[nr].ts) || Date.now(), lauf }; }); } catch (_) { ctx.log("orbitxch: laufende Order nicht gespeichert"); } }
function uebernehmen(o, wetten, v) {
  const z = (wetten || []).filter((x) => x && String(x.offerId) === o.ticket);
  if (z.length !== 1) return;
  const w = z[0];
  if (String(w.side) !== "BACK" || String(w.selectionId) !== v.selectionId) { o.fremd = true; return; }
  o.zeile = w; o.gelesen = true; o.m = r2(w.sizeMatched); o.r = r2(w.sizeRemaining); o.avg = Number(w.averagePrice) > 1 ? Number(w.averagePrice) : null; o.cur = fremdWaehrung(w);
}
const RUECKZUG = "withdrawn by the operator";
function zurueckgezogen(ctx) { try { return !!ctx && typeof ctx.zurueckgezogen === "function" && ctx.zurueckgezogen() === true; } catch (_) { return false; } }
const summeGematcht = (orders) => r2(orders.reduce((s, o) => s + (Number(o.m) || 0), 0));
const pct = (x) => (Number(x) > 0 ? Math.round(x * 1000) / 10 + " %" : "—");

let _aufStehen = 0, _vorrang = 0;                                        // so viele Aufschlag-Orders stehen gerade; so viele andere Wetten sind gerade am Tab (solange fragt keine Aufschlag-Order)
async function geduldWarten(p, v, ctx, nr, tabId, bis, a1, fertig, spaeter) {
  if (!v.aufschlag) return await geduldLauf(p, v, ctx, nr, tabId, bis, a1, fertig, spaeter);
  _aufStehen++;
  try { return await geduldLauf(p, v, ctx, nr, tabId, bis, a1, fertig, spaeter); } finally { _aufStehen--; }
}
const leseTakt = (v) => (v.aufschlag ? Math.max(GEDULD_TAKT_MS, _aufStehen * AUFSCHLAG_LESEN_JE_MS) : GEDULD_TAKT_MS);
async function geduldLauf(p, v, ctx, nr, tabId, bis, a1, fertig, spaeter) {
  const t0 = Date.now(), grenze = Number(a1.grenze), B0 = Number(a1.roh) > 1 ? Number(a1.roh) : null;
  const neu = (a, stufe, wunsch) => ({ ticket: String(a.offerId), preis: Number(a.preis) || grenze, stufe, wunsch, m: 0, r: wunsch, avg: null, gelesen: false, fertig: false });
  const orders = [neu(a1, Number(a1.preis) > grenze + 1e-9 ? "besser" : "markt", v.einsatz)], o1 = orders[0];   // Stufe nach dem Preis: zur Mindestquote = „markt“
  const lauf = { pid: String(p.proposalId), marketId: v.marketId, selectionId: v.selectionId, tickets: [o1.ticket], wunsch: v.einsatz, grenze, bis, vorschlag: vorschlagKurz(p), aufschlag: v.aufschlag || undefined };
  await merkeLauf(ctx, nr, lauf);
  ctx.log(`orbitxch: geduldig · Order ${o1.ticket} · BACK ${v.einsatz} € @ ${o1.preis} roh (Markt ${B0 || "—"} · Lay ${a1.lay || "—"} · Tiefe ${a1.tiefe != null ? a1.tiefe : "?"} € · k ${pct(a1.k)}${a1.schlange ? " · Schlange" : ""}) · Mindestquote ${grenze} roh · steht bis ${uhrzeit(bis)} UTC`);
  let stufe = o1.preis > grenze + 1e-9 ? "besser" : "markt", wechsel = t0 + Math.min(GEDULD_BESSER_MAX_MS, (bis - t0) * GEDULD_BESSER_ANTEIL);
  let Bref = B0, Bhoch = B0 && B0 >= grenze - 1e-9 ? B0 : null, fehler = 0, ende = "", unsicher = "", ohneNachlesen = false, erstes = true;
  // Rueckzug durch den Betreiber: live und bei einer Aufschlag-Order (sonst bleibt es vor dem Anpfiff bei den Regeln oben).
  const weg = () => (v.live || v.aufschlag) && zurueckgezogen(ctx);
  const schlafe = async (ms, ab = 0) => { if (!v.live && !v.aufschlag) return await sleep(ms); for (let r = ms; r > 0 && !(weg() && ms - r >= ab); r -= WECK_MS) await sleep(Math.min(WECK_MS, r)); };   // ab: vorher steht die Order noch nicht sicher im Buch
  // Live steht die Order erst nach der Annahme-Verzoegerung (betDelay) im Buch: vorher gibt es nichts zu lesen und nichts zu stornieren.
  const verz = v.live ? Math.max(0, Number(a1.betDelay) || 0) * 1000 : 0, erst = verz > 0 ? Math.min(LIVE_WARTEN_MAX_MS, Math.max(BACK_FRIST_MS, verz + LIVE_PUFFER_MS)) : BACK_FRIST_MS;
  const senden1 = (stufeX, betrag, auftragId) => imTab(tabId, { art: "setzen", auftragId, armed: true, sport: v.sport, scope: v.scope, eventId: v.eventId, marketId: v.marketId, selectionId: v.selectionId, sel: v.sel, live: v.live, amount: betrag, minOdds: v.minOdds, geduld: true, stufe: stufeX }, SETZEN_MS);
  // Der Tab setzt immer nur einen Auftrag zugleich; laeuft dort gerade ein anderer (nichts gesendet), bis zu dreimal kurz warten.
  const senden = async (stufeX, betrag, auftragId) => {
    let r = await senden1(stufeX, betrag, auftragId);
    for (let i = 0; i < 3 && r && r.gesendet === false && /another order is running/.test(String(r.reason || "")); i++) { await sleep(1500); r = await senden1(stufeX, betrag, auftragId); }
    return r;
  };

  // Stufe 2: Rest der ersten Order bestaetigt weg, dann der Rest zur Mindestquote. Rueckgabe { ende?, unsicher?, bleibt?, B? }.
  const zumMarkt = async () => {
    const offen = r2(v.einsatz - summeGematcht(orders));
    if (offen < MIN_EINSATZ) { ctx.log(`orbitxch: Order ${o1.ticket} · Rest ${offen} € unter Orbits Mindesteinsatz ${MIN_EINSATZ} € — bleibt zu ${o1.preis} stehen`); return { bleibt: true }; }
    const w = await restWeg(tabId, v, o1.ticket, o1.zeile || { offerId: o1.ticket, side: "BACK", selectionId: v.selectionId, sizeMatched: o1.m, sizeRemaining: o1.r }, ctx);
    if (w.stand) uebernehmen(o1, [w.stand], v);
    if (!w.bestaetigt) { o1.storniert = true; o1.grund = String((w.s && (w.s.grund || w.s.error)) || "?").slice(0, 80); return { ende: "cancelling order " + o1.ticket + " NOT confirmed (" + String((w.s && (w.s.grund || w.s.error)) || "?").slice(0, 60) + ")" }; }
    o1.r = 0; o1.fertig = true;
    const rest = r2(v.einsatz - summeGematcht(orders));
    if (rest < MIN_EINSATZ) return { ende: rest > 0.009 ? "rest " + rest + " € below Orbit's minimum stake" : "fully matched" };
    const a2 = await senden("markt", rest, nr + "-2");
    if (a2 && a2.gesendet === false && !a2.error) { ctx.log("orbitxch: zweite Order nicht gesendet · " + String(a2.reason || "?").slice(0, 160)); return { ende: "second order not sent (" + String(a2.reason || "?").replace(/ — nothing sent$/, "").slice(0, 90) + ")" }; }
    if (!a2 || a2.error || a2.gesendet !== true || a2.unklar || (!a2.abgelehnt && (a2.ok !== true || !a2.offerId))) {
      ohneNachlesen = true;   // die Nummer der zweiten Order ist unbekannt: spaeter laesst sich nichts sicher nachlesen
      return { ende: "second order unclear", unsicher: "Orbit: second order (" + rest + " € at the minimum) UNCLEAR (" + String((a2 && (a2.grund || a2.error)) || "no order number").slice(0, 80) + ") — check Orbit" };
    }
    if (a2.abgelehnt) { ctx.log("orbitxch: zweite Order abgelehnt · " + String(a2.grund || "?").slice(0, 120)); return { ende: "second order refused (" + String(a2.grund || "?").slice(0, 80) + ")" }; }
    const o2 = neu(a2, "markt", rest); orders.push(o2);
    await merkeLauf(ctx, nr, Object.assign({}, lauf, { tickets: orders.map((o) => o.ticket) }));
    ctx.log(`orbitxch: Stufe 2 · Order ${o1.ticket}: ${o1.m} € zu ${o1.preis}, Rest storniert · Order ${o2.ticket}: ${rest} € zur Mindestquote ${grenze} (Markt ${Number(a2.roh) > 1 ? a2.roh : "—"}) · nach ${Math.round((Date.now() - t0) / 1000)} s`);
    return { B: Number(a2.roh) > 1 ? Number(a2.roh) : null };
  };

  try {
    for (;;) {
      if (Date.now() >= bis) { ende = "time up"; break; }
      if (erstes) await schlafe(Math.max(0, Math.min(erst, bis - Date.now())), verz + 2 * WECK_MS); else await schlafe(Math.max(0, Math.min(leseTakt(v), bis - Date.now())));
      erstes = false;
      if (weg()) { ende = RUECKZUG; break; }   // 31.12.2026: sofort stornieren, der Storno liest den Stand selbst
      const l = await imTabFest(tabId, { art: "lage", sport: v.sport, scope: v.scope, marketId: v.marketId, eventId: v.eventId, selectionId: v.selectionId, offerIds: orders.map((o) => o.ticket) }, OFFEN_MS);
      if (!l || !l.ok || !Array.isArray(l.wetten)) { if (weg()) { ende = RUECKZUG; break; } if (++fehler >= LAGE_FEHLER_MAX) { ende = "state not readable (" + String((l && (l.grund || l.error)) || "empty").slice(0, 60) + ")"; break; } continue; }
      fehler = 0;
      for (const o of orders) if (!o.fertig) uebernehmen(o, l.wetten, v);
      if (orders.some((o) => o.fremd)) { ende = "an order does not match the order sent"; unsicher = "Orbit: order " + orders.find((o) => o.fremd).ticket + " does not match the order sent — check Orbit"; ohneNachlesen = true; break; }
      if (orders.every((o) => o.fertig || (o.gelesen && !(o.r > 0)))) { ende = "no rest open"; break; }
      if (weg()) { ende = RUECKZUG; break; }
      const mk = l.markt;
      if (mk) {
        if (!mk.passt) { ende = "price picture belongs to another market"; break; }
        if (mk.status !== "OPEN") { ende = "market " + String(mk.status).slice(0, 12); break; }
        if (!v.live && mk.inPlay) { ende = "game went in-play"; break; }
        if (v.live && !mk.inPlay) { ende = "game is not in-play any more"; break; }
        if (!mk.aktiv) { ende = "selection not active"; break; }
        const Bj = Number(mk.back) > 1 ? Number(mk.back) : null;
        if (Bj && stufe === "besser") {
          if (Bj >= grenze - 1e-9 && (!Bhoch || Bj > Bhoch)) Bhoch = Bj;
          if (Bhoch && Bj < Bhoch - 1e-9) {
            if (Bj >= grenze - 1e-9) { if (wechsel > 0) ctx.log(`orbitxch: Order ${o1.ticket} · Markt faellt ${Bhoch} → ${Bj} · jetzt zum Markt sichern`); wechsel = 0; }
            else if (B0 && B0 >= grenze - 1e-9) { ende = "price fell below the minimum (" + Bhoch + " → " + Bj + ")"; break; }
          }
        }
        if (!v.aufschlag && Bj && Bref && Bj < grenze - 1e-9 && Bj <= stufenAb(Bref, FALL_STUFEN) + 1e-9) { ende = "price fell (" + Bref + " → " + Bj + ")"; break; }
      }
      if (stufe === "besser" && Date.now() >= wechsel) {
        const w = await zumMarkt();
        if (w.ende) { ende = w.ende; if (w.unsicher) unsicher = w.unsicher; break; }
        stufe = "markt";
        if (w.B) Bref = w.B;
      }
    }
  } catch (e) { ende = "error"; unsicher = "Orbit: " + String((e && e.message) || e).slice(0, 100) + " — check Orbit (orders " + orders.map((o) => o.ticket).join(", ") + ")"; }

  // Schluss: alle Reste stornieren (derselbe Weg wie beim sofortigen Setzen). Eine Order ohne bestaetigtes Ende macht das Ergebnis unsicher.
  let grund = "";
  for (const o of orders) {
    if (o.fertig || (o.gelesen && !(o.r > 0))) { o.fertig = true; continue; }
    if (o.fremd || o.storniert) continue;   // schon versucht (weiter geht es in nachlesen); eine fremde Zeile wird nicht angefasst
    try {
      const w = await restWeg(tabId, v, o.ticket, o.zeile || { offerId: o.ticket, side: "BACK", selectionId: v.selectionId, sizeMatched: o.m, sizeRemaining: o.r }, ctx, STORNO_WARTEND_MS);
      if (w.stand) uebernehmen(o, [w.stand], v);
      if (o.fremd) { unsicher = unsicher || "Orbit: order " + o.ticket + " does not match the order sent — check Orbit"; ohneNachlesen = true; continue; }
      if (w.bestaetigt) { o.fertig = true; o.r = 0; } else grund = grund || String((w.s && (w.s.grund || w.s.error)) || "?").slice(0, 80);
    } catch (e) { grund = grund || String((e && e.message) || e).slice(0, 80); }
  }
  grund = grund || (orders.find((o) => o.grund) || {}).grund || "?";
  const gematcht = summeGematcht(orders), sek = Math.round((Date.now() - t0) / 1000);
  const summe = orders.reduce((s, o) => s + (Number(o.m) || 0) * (o.avg > 1 ? o.avg : o.preis), 0);
  const schnitt = gematcht > 0 ? Math.round((summe / gematcht) * 10000) / 10000 : null;
  const tickets = orders.map((o) => o.ticket), haupt = (orders.slice().sort((x, y) => (y.m || 0) - (x.m || 0))[0] || o1).ticket;
  const teile = orders.map((o) => o.stufe + " " + o.preis + ": " + r2(o.m) + " €").join(", ");
  const cur = (orders.find((o) => o.cur) || {}).cur;
  const vergleich = schnitt && B0 && (v.aufschlag || B0 >= grenze - 1e-9) ? " · " + (schnitt >= B0 ? "+" : "") + Math.round((schnitt / B0 - 1) * 1000) / 10 + " % vs market at start " + B0 : (B0 ? " · market at start " + B0 : "");
  const offenGeblieben = orders.some((o) => !o.fertig);
  ctx.log(`orbitxch: geduldig Ende · ${ende}${unsicher || offenGeblieben ? " · UNSICHER" : ""} · ${gematcht} von ${v.einsatz} €${schnitt ? " · Schnitt " + schnitt + " roh" : ""} · ${teile} · nach ${sek} s${vergleich}`);
  if (unsicher || offenGeblieben) {
    const n = ohneNachlesen ? undefined : Object.assign(spaeter(o1.ticket, grenze), orders.length > 1 ? { tickets } : {});
    return await fertig({ status: "uncertain", reason: unsicher || ("Orbit: cancelling the unmatched rest NOT confirmed (" + grund + ") — check Orbit, a resting order may still match (the Agent keeps trying to cancel it)"), ticket: haupt,
      odds: schnitt ? effektiv(schnitt, 10000) : effektiv(B0 || grenze), stake: gematcht > 0 ? gematcht : undefined, cur, note: gematcht > 0 ? "Orbit matched " + gematcht + " of " + v.einsatz + " € so far (" + teile + ")" : undefined, nachlesen: n });
  }
  const art = v.aufschlag ? "premium order" : "patient order";
  if (!(gematcht > 0)) return await fertig({ status: "failed", reason: "Orbit: nothing matched at ≥ " + grenze + " (" + art + " " + teile + ", " + sek + " s, " + ende + ") — order cancelled, no bet", ticket: o1.ticket });
  if (schnitt < grenze - 1e-6) return await fertig({ status: "uncertain", reason: "Orbit: orders " + tickets.join(", ") + " show an average " + schnitt + " below the limit " + grenze + " — check Orbit", ticket: haupt, stake: gematcht, odds: effektiv(schnitt, 10000), cur });
  const teil = gematcht < v.einsatz - 0.01;
  return await fertig({ status: "placed", stake: gematcht, odds: effektiv(schnitt, 10000), ticket: haupt, verified: true, rawOdds: schnitt, cur,
    note: "Orbit " + art + ": matched " + gematcht + " of " + v.einsatz + " € @ " + schnitt + " (" + teile + ") after " + sek + " s" + vergleich + (teil ? " · rest cancelled (" + ende + ")" : "") + (tickets.length > 1 ? " · orders " + tickets.join(", ") : "") });
}

async function setzenEinmal(p, stakeEur, ctx, nr) {
  const nein = (reason, extra) => Object.assign({ status: "blocked", reason: /nothing sent/.test(reason) ? reason : reason + " — nothing sent" }, extra || {});
  if (!ctx || typeof ctx.storageGet !== "function" || typeof ctx.storageSet !== "function") return nein("Orbit: no storage for the order number");
  let alt; try { alt = await ctx.storageGet(MERKER); } catch (_) { return nein("Orbit: order numbers not readable"); }
  const frueher = alt && alt[nr];
  if (frueher) {
    ctx.log("orbitxch: Auftrags-Nummer " + nr + " schon gesendet — nichts Neues gesendet");
    return frueher.res || { status: "uncertain", reason: "Orbit: this order was already sent and its result is unknown — check Orbit, nothing sent again" };
  }
  const v = vorschlagLesen(p, stakeEur);
  if (v.fehler) return nein(v.fehler);
  await sitzungLaden(ctx);
  const offenTab = await seitenTab(ctx);
  if (offenTab.error) { standMerken(false, "Orbit: " + offenTab.error); return nein("Orbit: " + offenTab.error); }
  const tabId = offenTab.tabId;
  // 28.12.2026: Der laengere Live-Vorschlag (75 s) ist nur zum Warten da. Angenommen wird er wie bisher nur in den ersten 20 s, der Preis waere sonst alt.
  if (v.live && Number(p.ttlMs) > LIVE_ANNAHME_MS && Date.now() - Number(p.tsCreated) > LIVE_ANNAHME_MS) return nein("Orbit: live proposal not reached within " + LIVE_ANNAHME_MS / 1000 + " s");
  if ((v.live || v.aufschlag) && zurueckgezogen(ctx)) return nein("Orbit: " + RUECKZUG);
  const bis = ctx.lang === false ? 0 : geduldBis(p, Date.now());   // 02.01.2027: ctx.lang = Entscheidung der Engine (lange oben). Läuft der Auftrag nicht nebenher, darf er auch nicht warten, sonst stünde der ganze Takt. 09.12.2026: mit genug Restzeit geduldig (Abschnitt GEDULD); 28.12.2026 auch live
  if (v.aufschlag && !bis) return nein(sitzungSchluss() - Date.now() < GEDULD_MIN_MS ? "Orbit: no new waiting orders, Orbit ends this sign-in at about " + ortszeit(_sitz.seit + SITZUNG_LAENGE_MS) + " — sign in again at orbitxch.com" : "Orbit: too little time left for a premium order");
  ctx.log(`orbitxch: Auswahl ${v.selectionId} · Markt ${v.marketId} · Spiel ${v.eventId} (${v.sel}${v.scope === "h1" ? ", 1. Halbzeit (HALF_TIME)" : ""}, Buch-Sicht) · ${v.live ? "live" : "vor dem Anpfiff"} · BACK ${v.einsatz} € @ ≥${v.minOdds} effektiv${bis ? " · geduldig bis " + uhrzeit(bis) + " UTC" : ""}`);
  if (!(await merkeSenden(ctx, nr))) return nein("Orbit: order number could not be saved");

  // AB HIER kann die Order bei Orbit sein: nur eine Antwort des Tabs mit gesendet:false ist noch ein sicheres „nicht gesendet“.
  const fertig = async (res) => { if (res && zeiten) res.zeiten = zeiten; await merkeFertig(ctx, nr, res); if (res && res.nachlesen) _eiligBis = Date.now() + STORNO_EILIG_GILT_MS; return res; };
  // Merker fuer das spaetere Nachlesen einer unsicheren Order mit Ticket: nur Nummern und Betraege, nichts vom Konto.
  const spaeter = (ticket, grenze) => ({ pid: String(p.proposalId), marketId: v.marketId, selectionId: v.selectionId, ticket: String(ticket), wunsch: v.einsatz, grenze: Number(grenze) || null, bis: Date.now() + SPAETER_BIS_MS });
  const t0 = Date.now(); let zeiten = null;   // Dauer in ms bis zur Annahme durch Orbit, geht mit der Quittung (engine-core.js buildReceipt)
  const auftrag1 = Object.assign({ art: "setzen", auftragId: nr, armed: true, sport: v.sport, scope: v.scope, eventId: v.eventId, marketId: v.marketId, selectionId: v.selectionId, sel: v.sel, live: v.live, amount: v.einsatz, minOdds: v.minOdds },
    bis ? { geduld: true, stufe: AUFSCHLAG_ZUERST && !v.live && !v.aufschlag ? "besser" : "markt" } : {}, v.aufschlag ? { aufschlag: true } : {});
  // 28.12.2026: Live-Orders laufen jetzt nebeneinander, der Tab sendet aber immer nur eine zugleich. Ist er belegt (nichts gesendet), kurz warten statt absagen.
  const belegtMs = v.aufschlag ? AUFSCHLAG_BELEGT_MS : TAB_BELEGT_MS, belegtMax = v.aufschlag ? AUFSCHLAG_BELEGT_MAX : bis ? TAB_BELEGT_MAX : TAB_BELEGT_KURZ_MAX;
  const senden = async () => (v.aufschlag && _vorrang > 0 ? { gesendet: false, reason: "Orbit: another order is running in this tab — nothing sent" } : await imTab(tabId, auftrag1, SETZEN_MS));
  let a; if (!v.aufschlag) _vorrang++;
  try {
    a = await senden();
    for (let i = 0; i < belegtMax && a && a.gesendet === false && !a.error && /another order is running/.test(String(a.reason || "")) && !((v.live || v.aufschlag) && zurueckgezogen(ctx)); i++) { await sleep(belegtMs); a = await senden(); }
  } finally { if (!v.aufschlag) _vorrang--; }
  if (a && a.gesendet === false && !a.error) {
    await vergiss(ctx, nr);
    const reason = a.fehltKern ? "Orbit: the page was reloaded before the order — nothing sent" : String(a.reason || "Orbit: not sent — nothing sent");
    if (/not signed in/.test(reason)) { standMerken(false, "signed out — sign in at orbitxch.com"); _auth.ts -= PROBE_ALLE_MS; }   // der nächste Heartbeat fragt gleich nach, damit der neue Login auffällt
    else if (/HTTP 403/.test(reason)) standMerken(false, "Orbit refuses this network exit (HTTP 403)");
    ctx.log("orbitxch: nicht gesendet · " + reason.slice(0, 200));
    return nein(reason, { odds: a.odds, cur: a.cur });
  }
  if (a && a.gesendet === true && a.zeiten) zeiten = { konto: a.zeiten.konto, markt: a.zeiten.markt, bild: a.zeiten.bild, bereit: a.zeiten.bereit === true, senden: a.zeiten.senden, ganz: Date.now() - t0 };
  if (!a || a.error || a.gesendet !== true) return await fertig({ status: "uncertain", reason: "Orbit: no answer from the page while sending (" + String((a && a.error) || "empty") + ") — check Orbit" });
  const roh = Number(a.roh), grenze = Number(a.grenze), oddsMarkt = effektiv(roh);
  if (a.unklar) return await fertig({ status: "uncertain", reason: "Orbit: order UNCLEAR (" + String(a.grund || "?").slice(0, 100) + ") — check Orbit", odds: oddsMarkt });
  if (a.abgelehnt) {
    if (/not signed in/.test(String(a.grund))) { standMerken(false, "signed out — sign in at orbitxch.com"); _auth.ts -= PROBE_ALLE_MS; }
    return await fertig({ status: "failed", reason: "Orbit refused the order: " + String(a.grund || "?").slice(0, 140) });
  }
  if (a.ok !== true || !a.offerId) return await fertig({ status: "uncertain", reason: "Orbit: order accepted without an order number — check Orbit", odds: oddsMarkt });
  const ticket = String(a.offerId), zt = a.zeiten || {};
  sitzungLesung(true); standMerken(true, "signed in"); await sitzungMerken(ctx);
  ctx.log(`orbitxch: Order ${ticket} angenommen nach ${Date.now() - t0} ms · Konto ${zt.konto != null ? zt.konto : "?"} ms · Markt ${zt.markt != null ? zt.markt : "?"} ms · Preisbild ${zt.bild != null ? zt.bild : "?"} ms${zt.bereit ? " (Leitung stand bereit)" : ""} · Senden ${zt.senden != null ? zt.senden : "?"} ms`);
  if (bis) return await geduldWarten(p, v, ctx, nr, tabId, bis, a, fertig, spaeter);
  try {
    // Live: Orbit nimmt die Order erst nach der Annahme-Verzoegerung an (betDelay s) — vorher steht sie nicht im Buch
    const verz = Math.max(0, Number(a.betDelay) || 0) * 1000, warten = Math.min(LIVE_WARTEN_MAX_MS, Math.max(BACK_FRIST_MS, verz > 0 ? verz + LIVE_PUFFER_MS : 0));
    ctx.log(`orbitxch: Order ${ticket} gesendet · Limit ${grenze} · Markt ${roh} · Annahme-Verzoegerung ${verz / 1000} s · lese nach ${warten / 1000} s`);
    await sleep(warten);
    const lies = () => wetteLesen(tabId, v.marketId, ticket);
    let l = await lies();
    for (let i = 0; !l.wette && i < 2; i++) { await sleep(2000); l = await lies(); }
    let wt = l.wette, nachgelesen = false;
    if (!wt) return await fertig({ status: "uncertain", reason: "Orbit: state of order " + ticket + " not readable (" + String(l.lesbar ? (l.anzahl ? "several rows" : "not among the current bets") : l.grund).slice(0, 80) + ") — check Orbit (a rest may still be open)", ticket, odds: oddsMarkt, nachlesen: spaeter(ticket, grenze) });
    if (String(wt.side) !== "BACK" || String(wt.selectionId) !== v.selectionId) return await fertig({ status: "uncertain", reason: "Orbit: order " + ticket + " does not match the order sent — check Orbit", ticket, odds: oddsMarkt });
    if (Number(wt.sizeRemaining) > 0) {
      const w = await restWeg(tabId, v, ticket, wt, ctx), s = w.s, stand = w.stand;
      let bestaetigt = w.bestaetigt;
      nachgelesen = w.nachgelesen;
      if (!bestaetigt) {
        const m = r2(stand.sizeMatched);
        return await fertig({ status: "uncertain", reason: "Orbit: cancelling the unmatched rest NOT confirmed (" + String((s && (s.grund || s.error)) || "?").slice(0, 80) + ") — check Orbit, a resting order may still match (the Agent keeps trying to cancel it)", ticket,
          odds: m > 0 && Number(stand.averagePrice) > 1 ? effektiv(Number(stand.averagePrice), 10000) : oddsMarkt, stake: m > 0 ? m : undefined, cur: fremdWaehrung(stand), note: m > 0 ? "Orbit matched " + m + " of " + v.einsatz + " € so far" : undefined,
          nachlesen: spaeter(ticket, grenze) });
      }
      if (stand && String(stand.offerId) === ticket) wt = stand;
    }
    const gematcht = r2(wt.sizeMatched), schnitt = Number(wt.averagePrice) > 1 ? Number(wt.averagePrice) : grenze;
    if (!(gematcht > 0)) {
      ctx.log(`orbitxch: nichts gematcht · Order ${ticket} · Limit ${grenze} · nach ${Date.now() - t0} ms`);
      return await fertig({ status: "failed", reason: "Orbit: nothing matched at ≥ " + grenze + " within " + Math.round(warten / 1000) + " s — order cancelled, no bet", ticket });
    }
    if (schnitt < grenze - 1e-6) return await fertig({ status: "uncertain", reason: "Orbit: order " + ticket + " shows an average " + schnitt + " below its limit " + grenze + " — check Orbit", ticket, stake: gematcht, odds: effektiv(schnitt, 10000), cur: fremdWaehrung(wt) });
    ctx.log(`orbitxch: gesetzt · Order ${ticket} · ${gematcht} von ${v.einsatz} € · Schnitt ${schnitt} roh · nach ${Date.now() - t0} ms${nachgelesen ? " · nachgelesen" : ""}`);
    const teil = gematcht < v.einsatz - 0.01;
    return await fertig({ status: "placed", stake: gematcht, odds: effektiv(schnitt, 10000), ticket, verified: true, rawOdds: schnitt, cur: fremdWaehrung(wt),
      note: nachgelesen ? (teil ? "Orbit matched " + gematcht + " of " + v.einsatz + " € @ " + schnitt + " (cancel not confirmed, no rest left when read again)" : "Orbit: cancel not confirmed, the rest matched afterwards (read again)")
        : (teil ? "Orbit matched " + gematcht + " of " + v.einsatz + " € @ " + schnitt + " (rest cancelled)" : undefined) });
  } catch (e) {
    return await fertig({ status: "uncertain", reason: "Orbit: " + String((e && e.message) || e).slice(0, 100) + " — check Orbit (order " + ticket + ")", ticket, odds: oddsMarkt, nachlesen: spaeter(ticket, grenze) });
  }
}

// Steht bei Orbit noch der Rest einer beendeten Order, fragt die Engine alle paar Sekunden statt einmal je Minute (engine-sw.js nachlesenAlle).
let _eiligBis = 0;
export const nachlesenEilig = () => Date.now() < _eiligBis;
// ---- Spaeter nachlesen (04.11.2026) ------------------------------------------------------------------------------------------------------------
// Die Engine ruft das im Status-Takt hoechstens einmal je Minute (engine-sw.js nachlesenAlle). Unsichere Orders mit Merker werden bis 3 h nach dem
// Senden in der Liste der laufenden Wetten gesucht. Endgueltig ist nur eine Zeile ohne Rest, BACK, dieselbe Auswahl: gematcht > 0 = placed mit dem
// echten Betrag, sonst failed. Fehlt die Zeile, bleibt es unsicher (abgerechnet oder gestrichen ist von hier nicht zu unterscheiden), ebenso ein
// Schnitt unter dem Limit. Benutzt nur einen schon offenen Orbit-Tab. Rueckgabe [{ proposalId, res }]: alle Klaerungen der letzten 24 h, nicht nur
// die neuen — die Engine berichtigt nur Quittungen, die noch uncertain sind; ging ein Schreiben verloren, klappt es beim naechsten Takt.
// 09.12.2026: Endstand einer oder mehrerer Orders (Merker n mit ticket oder tickets, die geduldige Order hat bis zu zwei). Endgueltig nur, wenn JEDE Order
// genau eine Zeile hat, BACK, dieselbe Auswahl, kein Rest. Rueckgabe { gematcht, schnitt, cur, tickets, haupt } oder null (noch offen / nicht lesbar).
async function endstand(tabId, n) {
  const tickets = Array.isArray(n.tickets) && n.tickets.length ? n.tickets.map(String) : [String(n.ticket)];
  let gematcht = 0, summe = 0, cur, haupt = tickets[0], hoechst = -1, einzeln = null;
  for (const t of tickets) {
    const o = await imTabFest(tabId, { art: "offen", marketId: n.marketId, offerId: t }, OFFEN_MS);
    if (!o || !o.ok || !Array.isArray(o.wetten)) return null;
    const z = o.wetten.filter((x) => x && String(x.offerId) === t);
    if (z.length !== 1) return null;
    const w = z[0];
    if (String(w.side) !== "BACK" || String(w.selectionId) !== String(n.selectionId) || Number(w.sizeRemaining) > 0) return null;
    const m = r2(w.sizeMatched), preis = Number(w.averagePrice) > 1 ? Number(w.averagePrice) : (tickets.length > 1 && Number(w.price) > 1 ? Number(w.price) : Number(n.grenze));
    gematcht += m; summe += m * preis; einzeln = preis; cur = cur || fremdWaehrung(w);
    if (m > hoechst) { hoechst = m; haupt = t; }
  }
  gematcht = r2(gematcht);
  const schnitt = gematcht > 0 ? (tickets.length > 1 ? Math.round((summe / gematcht) * 10000) / 10000 : einzeln) : null;
  return { gematcht, schnitt, cur, tickets, haupt };
}
function ergebnisSpaeter(st, n, waise) {
  const extra = Object.assign({ nachgelesen: true, pid: n.pid }, waise ? { waise: true } : {});
  const mehr = st.tickets.length > 1 ? " (orders " + st.tickets.join(", ") + ")" : "";
  return st.gematcht > 0
    ? Object.assign({ status: "placed", stake: st.gematcht, odds: effektiv(st.schnitt, 10000), ticket: st.haupt, verified: true, rawOdds: st.schnitt, cur: st.cur, note: "read again later: Orbit matched " + st.gematcht + " of " + n.wunsch + " € @ " + st.schnitt + mehr }, extra)
    : Object.assign({ status: "failed", reason: "Orbit: read again later — nothing matched and the order is no longer open, no bet", ticket: st.haupt }, extra);
}
export async function nachlesen(ctx) {
  if (!ctx || typeof ctx.storageGet !== "function") return [];
  let m; try { m = (await ctx.storageGet(MERKER)) || {}; } catch (_) { return []; }
  const jetzt = Date.now(), aus = [], offen = [], waisen = [];
  for (const nr of Object.keys(m)) {
    const e = m[nr], res = e && e.res;
    // 09.12.2026: eine geduldige Order, deren Lauf nicht mehr lebt (Worker neu gestartet), 15 s nach ihrem Ende: Reste stornieren, Ergebnis melden.
    if (e && e.stand === "laeuft" && e.lauf && Array.isArray(e.lauf.tickets) && e.lauf.tickets.length && !_laufend.has(nr) && (e.lauf.aufschlag === true || jetzt > Number(e.lauf.bis) + WAISE_NACH_MS) /* 29.12.2026: eine Aufschlag-Order ohne Lauf sieht keinen Rueckzug mehr, sofort aufraeumen */ && jetzt - (Number(e.ts) || 0) < SPAETER_BIS_MS) { waisen.push(nr); continue; }
    if (!e || e.stand !== "fertig" || !res) continue;
    // Eine verwaiste Order bringt den Vorschlag mit: die Engine legt damit die Quittung an, falls es keine gibt (der Worker brach vor der Quittung ab).
    const mehr = e.lauf && e.lauf.vorschlag ? { vorschlag: e.lauf.vorschlag, wunsch: e.lauf.wunsch } : {};
    if (res.nachgelesen === true && res.pid && jetzt - (Number(e.ts) || 0) < KORREKTUR_GILT_MS) aus.push(Object.assign({ proposalId: res.pid, res }, mehr));
    else if (res.status === "uncertain" && res.nachlesen && res.nachlesen.ticket && jetzt < Number(res.nachlesen.bis)) { offen.push(nr); if (res.waise === true && mehr.vorschlag) aus.push(Object.assign({ proposalId: res.nachlesen.pid, res }, mehr)); }
  }
  if (!offen.length && !waisen.length) return aus;
  let tab = (await offeneTabs())[0];
  // 30.12.2026: Eine verwaiste Order steht noch bei Orbit und niemand sieht nach ihr. Ohne offenen Tab blieb sie liegen, bis jemand Orbit öffnete. Nur für sie wird einer im Hintergrund geöffnet
  // (wie beim Setzen); ist er offen, wird er wiederverwendet. Zum bloßen Nachlesen bleibt es beim vorhandenen Tab.
  if (!tab && waisen.length) { const t = await seitenTab(ctx); if (t.error) { ctx.log("orbitxch: verwaiste Order wartet · " + t.error); return aus; } tab = { id: t.tabId }; }
  if (!tab || (await kernBereit(tab.id))) return aus;
  // 31.12.2026: Sind es mehrere, zuerst alle zugleich stornieren, dann einzeln den Endstand lesen. Der Reihe nach stand die zehnte noch rund 25 s unbewacht.
  // Danach 1,2 s warten wie bei einem einzelnen Storno: Orbit zeigt den Rest sonst noch als offen, und das Ergebnis hieße „unklar“.
  if (waisen.length > 1) { await Promise.all(waisen.flatMap((nr) => m[nr].lauf.tickets.map((t) => imTab(tab.id, { art: "storno", marketId: m[nr].lauf.marketId, offerId: String(t), schnell: true }, STORNO_MS)))); await sleep(1200); }
  for (const nr of waisen) {
    const l = m[nr].lauf, tickets = l.tickets.map(String);
    for (const t of tickets) await imTab(tab.id, { art: "storno", marketId: l.marketId, offerId: t }, STORNO_MS);   // nichts offen = nichts zu tun (das Script prueft selbst)
    const n = Object.assign({ pid: String(l.pid), marketId: l.marketId, selectionId: String(l.selectionId), ticket: tickets[0], wunsch: l.wunsch, grenze: l.grenze, bis: Date.now() + SPAETER_BIS_MS }, tickets.length > 1 ? { tickets } : {});
    const st = await endstand(tab.id, n), gut = st && !(st.gematcht > 0 && !(st.schnitt >= Number(n.grenze) - 1e-6));
    const res = gut ? ergebnisSpaeter(st, n, true)
      : { status: "uncertain", reason: "Orbit: the Agent stopped while a patient order was resting — rest cancelled, final state not readable yet; check Orbit (orders " + tickets.join(", ") + ")", ticket: tickets[0], nachlesen: n, waise: true };
    await merkerAendern(ctx, (mm) => { mm[nr] = { stand: "fertig", ts: Date.now(), res, lauf: l }; });
    ctx.log(`orbitxch: verwaiste Order ${tickets.join(", ")} aufgeraeumt · ${gut ? (st.gematcht > 0 ? st.gematcht + " von " + l.wunsch + " € gematcht" : "nichts gematcht") : "Stand noch offen, lese spaeter nach"}`);
    aus.push({ proposalId: String(l.pid), res, vorschlag: l.vorschlag, wunsch: l.wunsch });
  }
  for (const nr of offen) {
    const e = m[nr], n = e.res.nachlesen;
    // 29.12.2026: Diese Order ist beendet, ein offener Rest gehoert weg: bei jedem Nachlesen stornieren, bis Orbit es annimmt. Das Script liest vorher; ist nichts mehr offen, geht nichts hinaus.
    let offenerRest = false;
    for (const t of Array.isArray(n.tickets) && n.tickets.length ? n.tickets.map(String) : [String(n.ticket)]) {
      const s = await imTabFest(tab.id, { art: "storno", marketId: n.marketId, offerId: t }, STORNO_MS);
      if (s && s.ok === true) { if (s.nichtsOffen !== true) ctx.log(`orbitxch: Storno nachgeholt · Order ${t}`); } else offenerRest = true;
    }
    if (offenerRest && jetzt - (Number(e.ts) || 0) < STORNO_EILIG_MS) _eiligBis = Date.now() + STORNO_EILIG_GILT_MS;
    const st = await endstand(tab.id, n);
    if (!st) continue;
    if (st.gematcht > 0 && !(st.schnitt >= Number(n.grenze) - 1e-6)) continue;
    const res = ergebnisSpaeter(st, n, e.res.waise === true);
    await merkerAendern(ctx, (mm) => { mm[nr] = Object.assign({ stand: "fertig", ts: Date.now(), res }, e.lauf ? { lauf: e.lauf } : {}); });
    ctx.log(`orbitxch: nachgelesen · Order ${st.tickets.join(", ")} · ${st.gematcht > 0 ? st.gematcht + " von " + n.wunsch + " € gematcht" : "nichts gematcht"}`);
    aus.push(Object.assign({ proposalId: n.pid, res }, e.lauf && e.lauf.vorschlag ? { vorschlag: e.lauf.vorschlag, wunsch: e.lauf.wunsch } : {}));
  }
  return aus;
}
// res.cur nur, wenn die Wette NICHT in Euro lief (engine-core echterEinsatz): vor dem Senden geprueft, die Zeile der Wette hat das letzte Wort.
function fremdWaehrung(w) { const c = w && typeof w.currency === "string" ? w.currency.toUpperCase() : ""; return c && c !== "EUR" ? c : undefined; }

const _laufend = new Map();    // Auftrags-Nr. → laufendes Ergebnis (derselbe Vorschlag zweimal zugleich: ein Lauf, ein Ergebnis)
export function place(p, stakeEur, ctx) {
  const nr = auftragNr(p);
  if (!nr) return Promise.resolve({ status: "blocked", reason: "Orbit: proposalId missing — nothing sent" });
  if (_laufend.has(nr)) return _laufend.get(nr);
  // 29.12.2026: Eine Aufschlag-Order auch nicht, der Betreiber rechnet Preis und Aufschlag neu.
  // 28.12.2026: Live gibt es keinen zweiten Versuch. Bisher sorgte die Frist von 20 s dafuer (naechster Versuch der Engine nach 45 s); mit 75 s muss es hier stehen.
  const lauf = setzenEinmal(p, stakeEur, ctx, nr).then((r) => ((istLive(p) || istAufschlag(p)) && r && (r.status === "blocked" || r.status === "failed") ? Object.assign({}, r, { endgueltig: true }) : r)).finally(() => { _laufend.delete(nr); });
  _laufend.set(nr, lauf);
  return lauf;
}
