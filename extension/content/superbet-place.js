// superbet-place.js — PLACEMENT ONLY content script für Superbet.gr (Plattform „betler").
// Läuft auf https://superbet.gr/*. Der Engine-Service-Worker (books/superbet.js) liest die Quoten und
// baut das Ticket-Item; DIESES Script setzt in der Login-Session (credentials:include, same-site zur
// api-Subdomain) und BESTÄTIGT die Wette.
//
// Bestätigung (zwei Stufen, nie fälschlich „placed" = Phantom-Bet-Schutz):
//   1) submitTicket-Verdikt: {code:0, data:{ticketId, status:"approved"}} → placed (Server hat bestätigt).
//   2) Fehlt ein klares Verdikt (Verbindung abgerissen, Serverfehler …), liest SBKOMBI.einzelSuchen das Konto: genau dieser Schein
//      (Einsatz + Quoten-Kennung, nach dem Absenden) → placed, sonst uncertain. (Seit 25.12.2026; der fruehere Read-back konnte nie bestaetigen.)
// HAR-verifiziert 01.09.2026, LIVE-Platzierung bewiesen 02.09.2026.
(() => {
  "use strict";
  const V = (() => { try { return chrome.runtime.getManifest().version; } catch (_) { return "?"; } })();
  if (window.__engineSbPlace) return;
  window.__engineSbPlace = V;

  const BET_API = "https://api.web.production.betler.superbet.gr";
  const SUBMIT = BET_API + "/legacy-web/betting/submitTicket?clientSourceType=Desktop_new";

  function uuid() {
    try { return crypto.randomUUID(); } catch (_) {}
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = Math.random() * 16 | 0; return (c === "x" ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }
  function deviceId() {
    const rx = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i) || "";
        if (/device.?id|deviceidentifier|seon|fingerprint/i.test(k)) {
          const m = String(localStorage.getItem(k) || "").match(rx);
          if (m) return m[0];
        }
      }
    } catch (_) {}
    try { const m = String(document.cookie).match(/device[_-]?id=([^;]+)/i); if (m) { const v = decodeURIComponent(m[1]); if (rx.test(v)) return v.match(rx)[0]; } } catch (_) {}
    return uuid();
  }
  const melde = () => { try { chrome.runtime.sendMessage({ cmd: "sbNachlesen" }).catch(() => {}); } catch (_) {} };   // haelt den Service Worker der Engine wach, solange nachgelesen wird
  // 25.12.2026 (Audit 2.1 + 2.4) — NACH DEM ABSENDEN ZAEHLT DAS KONTO. Bisher galt jede Serverfehler-Antwort (HTTP 5xx) als „nicht gesetzt“,
  // die Wette wurde freigegeben und ein zweites Mal gesendet. Jetzt: sauberes Ja → gesetzt, saubere Absage → nicht gesetzt, ALLES andere
  // (Verbindung weg, 408/5xx, unlesbar, „Schein in Arbeit“) → im Konto nachlesen; steht der Schein dort → gesetzt, sonst „unklar“ (die Wette
  // bleibt gesperrt). Ein zweites Mal gesendet wird hier nie.
  // autoAcceptChanges geht nicht mehr mit: die Seite sendet es nur, wenn „Aenderungen annehmen“ eingeschaltet ist. Gemessen 05.10.2026: 2 von
  // 125 Scheinen lagen dadurch UNTER der Mindestquote. Aendert sich der Preis, sagt das Buch jetzt ab, und der naechste Lauf prueft neu.
  const NACHLESEN_MS = 3000, NACHLESEN_MAX = 4, NACHLESEN_ARBEIT_MAX = 7;
  async function unklar(grund, item, einsatz, start, laeufe) {
    const K = (typeof SBKOMBI !== "undefined") ? SBKOMBI : null, quote = Number(item.value) || null;
    let konto = null, gelesen = 0;
    if (K && typeof K.einzelSuchen === "function") {
      for (let i = 0; i < laeufe; i++) {
        await new Promise((r) => setTimeout(r, NACHLESEN_MS));
        melde("Superbet: Antwort unklar, lese im Konto nach", { grund, lauf: i + 1 });
        let a = null;
        try { a = await K.einzelSuchen({ einsatz, kennungen: [String(item.oddUuid)] }, start, konto); } catch (_) { a = null; }
        if (!a) continue;
        konto = a.konto; if (a.gelesen) gelesen++;
        if (a.treffer) return { status: "placed", odds: a.treffer.quote || quote, ticket: a.treffer.ticket, verified: true, note: "im Konto bestätigt (" + grund + ")" };
      }
    }
    return { status: "uncertain", reason: "superbet: " + grund + (gelesen ? " — im Konto steht bisher kein passender Schein, bitte prüfen" : " — Konto nicht lesbar, bitte im Konto prüfen"), odds: quote };
  }

  async function place(msg) {
    const item = msg.item;
    if (!item || !item.oddUuid) return { status: "blocked", reason: "superbet: unvollständiges Ticket-Item" };
    const dev = deviceId(), einsatz = Number(msg.total) || 0;
    const body = {
      ticketOnline: "online", total: einsatz, betType: "prematch", combs: "",
      items: [item], clientSourceType: "Desktop_new", paymentBonusType: 1, locale: "en-GR",
      requestDetails: { deviceId: dev }, geoLocation: "develop", deviceIdentifier: dev,
      ticketUuid: uuid(),
    };
    const start = Date.now();
    let r;
    try {
      r = await fetch(SUBMIT, { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    } catch (e) {
      // Anfrage evtl. schon raus, als die Verbindung abriss → das Konto entscheidet, nie „nicht gesetzt“.
      return await unklar("Verbindung beim Absenden abgerissen (" + String((e && e.message) || e).slice(0, 120) + ")", item, einsatz, start, NACHLESEN_MAX);
    }
    if (r.status === 401 || r.status === 403) return { status: "blocked", reason: "superbet: nicht angemeldet (HTTP " + r.status + ") — auf superbet.gr einloggen" };
    let j = null; try { j = await r.json(); } catch (_) {}
    if (!j || typeof j !== "object") j = null;
    // Gegenangebot (anderer Preis oder Einsatz): nichts ist gesetzt, solange es niemand annimmt. Hier wird immer abgelehnt.
    if (j && j.negotiationData && typeof j.negotiationData === "object") {
      const K = (typeof SBKOMBI !== "undefined") ? SBKOMBI : null;
      try { if (K && typeof K.lehneAb === "function") await K.lehneAb(j.ticketData != null && j.ticketData !== "" ? j.ticketData : null); } catch (_) {}
      let was = ""; try { was = K._angebotText(j.negotiationData, { einsatz, spiele: [String(item.eventId)] }); } catch (_) {}
      return { status: "blocked", reason: "superbet: Gegenangebot des Buchs" + (was ? " (" + was + ")" : "") + " — nicht angenommen, nichts gesetzt", odds: Number(item.value) || null };
    }
    if (j && j.code === 0 && j.error !== true && j.data && j.data.ticketId) {
      // Status und gebuchte Quote stehen in data.ticketData (Mitschnitte 01.09.); direkt in data fehlen sie.
      const d = j.data, td = d.ticketData && typeof d.ticketData === "object" ? d.ticketData : d, stand = String(td.status == null ? "" : td.status).toLowerCase();
      return { status: "placed", odds: Number(td.sumCoefficient) || Number(item.value) || null, ticket: String(d.ticketId), note: (stand === "approved" || stand === "active") ? undefined : ("Status: " + (stand || "nicht genannt") + " — im Konto prüfen") };
    }
    const kode = j ? String(j.code == null ? "" : j.code) + " " + String(j.errorCode == null ? "" : j.errorCode) : "";
    if (/TICKETINPROGRESS/i.test(kode)) return await unklar("das Buch bearbeitet den Schein noch", item, einsatz, start, NACHLESEN_ARBEIT_MAX);
    if (r.status === 408 || r.status >= 500) return await unklar("Serverfehler nach dem Absenden (HTTP " + r.status + ")", item, einsatz, start, NACHLESEN_MAX);
    if (!r.ok || (j && (j.error === true || (j.code != null && j.code !== 0)))) {
      // Echte Meldung bevorzugen; wenn error nur `true` ist (Superbet liefert Boolean), den vollen Body dumpen.
      let m = j && (j.message || (typeof j.error === "string" && j.error) || (j.data && (j.data.message || j.data.reason)) || (Array.isArray(j.errors) && j.errors.map((x) => (x && (x.message || x.code)) || x).join("; ")));
      if (!m || typeof m !== "string") m = j ? JSON.stringify(j) : "";
      const reason = "HTTP " + r.status + (j && j.code != null ? " · code " + j.code : "") + (m ? " · " + m : "");
      return { status: "blocked", reason: "superbet: " + reason.slice(0, 400), odds: Number(item.value) || null };
    }
    // POST war raus, aber kein klares Verdikt → das Konto entscheidet (nie fälschlich „placed“, nie „nicht gesetzt“).
    return await unklar("kein eindeutiges Verdikt (HTTP " + r.status + ")", item, einsatz, start, NACHLESEN_MAX);
  }

  // 1.2.71 (05.10.2026) — KOMBIWETTE: der ganze Ablauf steht in content/superbet-kombi.js (SBKOMBI; byte-gleich mit
  // superbet-kombi.js des Operators, VOR dieser Datei eingespritzt). Die Einzelwette (sbPlace) bleibt unberuehrt.
  const kombiDa = () => (typeof SBKOMBI !== "undefined" && !!SBKOMBI && typeof SBKOMBI.place === "function" && typeof SBKOMBI.nachfragen === "function");

  // 15.11.2026 — SIEGER-MARKT DER WEITEREN SPORTARTEN (Drop-Sportarten in die Setz-Agents; Betreiber: „… Superbet im GR-Chrome. Und dann gleich
  // einbauen.“). Der Auftrag nennt Spiel-Nr., Sportart, Tipp in BUCH-Sicht ("1" = erste Mannschaft des Buchs) und die Ausgangs-Nr. aus dem Katalog
  // des Operators. Das frische Angebot DIESES Spiels (oeffentlich, volles Spiel) prueft der Kombi-Baustein Bein fuer Bein (SBKOMBI._einzelAus:
  // Sportart, nicht angepfiffen, Vorspiel offen, keine Sonderregeln, genau der Sieger-Markt mit genau seinen Ausgaengen, Quoten-Text nennt die
  // Mannschaft, Kennungen lesbar, Quote ≥ Mindestquote) und baut den Eintrag des Scheins wie die mitgeschnittenen Einzelwetten. Die Ausgangs-Nr.
  // muss die des Auftrags sein. Abgegeben wird wie die Fussball-Einzelwette (place).
  const ANGEBOT_EIN = "https://production-superbet-offer-gr.freetls.fastly.net/v3/en-GR/events?events=";
  async function placeSieger(msg) {
    const K = (typeof SBKOMBI !== "undefined") ? SBKOMBI : null;
    if (!K || typeof K._einzelAus !== "function" || !K.SIEGER) return { status: "blocked", reason: "superbet: winner-market script (superbet-kombi.js) not loaded — reload the superbet.gr tab, nothing sent" };
    const sport = String(msg.sport || ""), tip = String(msg.tip || ""), nr = String(msg.outcomeId == null ? "" : msg.outcomeId), id = String(msg.eventId == null ? "" : msg.eventId);
    if (!Object.prototype.hasOwnProperty.call(K.SIEGER, sport)) return { status: "blocked", reason: "superbet: sport " + sport + " is not connected" };
    if (tip !== "1" && tip !== "2") return { status: "blocked", reason: "superbet: only home or away is placed in " + sport };
    if (!/^\d{1,12}$/.test(nr)) return { status: "blocked", reason: "superbet: outcome number of the order missing — nothing placed without it" };
    if (!/^\d{4,12}$/.test(id)) return { status: "blocked", reason: "superbet: game number unreadable" };
    let ev = null;
    try {
      const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 12000);
      const r = await fetch(ANGEBOT_EIN + id, { credentials: "omit", cache: "no-store", signal: ctl.signal }).finally(() => clearTimeout(t));
      if (!r.ok) return { status: "blocked", reason: "superbet: offer HTTP " + r.status };
      const j = await r.json(); ev = ((j && j.events) || []).find((e) => e && String(e.event_id) === id) || null;
    } catch (e) { return { status: "blocked", reason: "superbet: offer not readable (" + String((e && e.message) || e).slice(0, 80) + ")" }; }
    if (!ev) return { status: "blocked", reason: "superbet: the game is not offered (any more)" };
    const namen = String((ev.fixture && ev.fixture.event_name) || "").split("·").map((x) => x.trim());
    const b = K._einzelAus(ev, { eventId: id, tip, minOdds: Number(msg.minOdds), team1: namen[0] || "", team2: namen[1] || "", sport }, Date.now());
    if (b.fehler) return { status: "blocked", reason: "superbet: " + b.fehler, odds: b.preis != null ? b.preis : undefined };
    if (String(b.ausgang) !== nr) return { status: "blocked", reason: "superbet: the outcome number of the order (" + nr + ") is not outcome " + tip + " of the winner market (" + b.ausgang + ") — nothing sent" };
    return await place({ item: b.eintrag, total: msg.total, minOdds: msg.minOdds, ident: { eventId: id, betradarId: String(b.eintrag.betRadarId || "") } });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, send) => {
    if (!msg || !msg.cmd) return;
    if (msg.cmd === "ping") { send({ ok: true, bm: "superbet", v: V, kombi: kombiDa() }); return; }
    if (msg.cmd === "sbPlaceCombo" || msg.cmd === "sbKombiNachfragen") {
      if (!kombiDa()) { send({ status: "blocked", reason: "superbet combo: placement script not loaded (reload the superbet.gr tab) — nothing sent" }); return; }
      const lauf = msg.cmd === "sbKombiNachfragen" ? SBKOMBI.nachfragen(msg.warteId) : SBKOMBI.place(msg, {});
      Promise.resolve(lauf).then(send).catch((e) => send({ status: "uncertain", reason: "superbet combo: " + String((e && e.message) || e) + " — check the bet history" }));
      return true;
    }
    if (msg.cmd === "sbPlace") { place(msg).then(send).catch((e) => send({ status: "uncertain", reason: "superbet: " + String((e && e.message) || e) })); return true; }
    if (msg.cmd === "sbPlaceSieger") { placeSieger(msg).then(send).catch((e) => send({ status: "uncertain", reason: "superbet: " + String((e && e.message) || e) })); return true; }
  });
})();
