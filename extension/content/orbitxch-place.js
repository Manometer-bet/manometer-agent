// content/orbitxch-place.js — Manometer Agent (31.10.2026). Orbit Exchange (orbitxch.com, Betfair-Boerse) fuer External Bettors: nur BACK.
//
//
// Laeuft im SEITENKONTEXT des Orbit-Tabs (world MAIN, eingespritzt von books/orbitxch.js; aufgerufen per executeScript): dort ist die
// Sitzung des Kontoinhabers angemeldet, gemessen 26.09. (ein Socket aus dem Service Worker oder dem isolierten Inhaltsskript gilt bei Orbit
// als nicht angemeldet). Hier gibt es kein chrome.*: das Script kennt nur Orbit und antwortet nur dem Aufrufer. Geheimnisse der Engine
// kommen hier nie an, Sitzungs-Keks und CSRF-Wert gehen hier nie hinaus (zurueck gehen nur die genannten Felder).
//
// Gegenstueck beim Operator: edge-gr-sink/orbit-ws-main.js (placeBets / currentBets / cancelBets, Form aus der HAR „orbitxch.com real bet.har“)
// und der Lese-Teil von collectors/orbitxch.js (event/details, Preis-Socket). Der Operator liest den Preis aus seinem Edge-Dienst; den hat der
// Kontoinhaber nicht, also liest dieser Tab Markt und Preis selbst und unmittelbar vor dem Senden.
//
// art „setzen“ = pruefen und genau EIN placeBets. Vor dem Senden ist jeder Zweifel { gesendet:false, status:"blocked" }. Danach gilt
// gesendet:true; eine fehlende oder unlesbare Antwort ist unklar:true (der Service Worker macht daraus uncertain), nur eine ausdrueckliche
// Absage des Buchs ist abgelehnt:true. Jeder Auftrag traegt eine Nummer (auftragId): dieselbe Nummer sendet im Tab nie zweimal.
// Warten und Nachfragen macht der Service Worker: Zeitgeber eines Hintergrund-Tabs drosselt Chrome.
// 09.12.2026 (orbit-back-4, Betreiber: „Baue mal einfach das was du denkst was uns mehr Wetten ermöglicht und eventuell bessere Quoten bei Orbit, auch wenn
// mal was nicht angenommen wird.“): GEDULDIGE Order vor dem Anpfiff. setzen mit geduld:true und stufe „besser“ stellt die Order ueber den besten
// Back-Preis (geduldPreis), stufe „markt“ zur Mindestquote; beide duerfen stehen bleiben, auch wenn der Markt gerade unter der Mindestquote liegt.
// art „lage“ liest Stand der eigenen Orders und das Preisbild in einem Zug. Live und ohne geduld bleibt alles wie in orbit-back-3.
(() => {
  "use strict";
  const KERN = "orbit-back-10";            // Fassung dieses Scripts, muss zu books/orbitxch.js passen; eine neue Fassung ersetzt die alte im Tab (-9: Konto, Markt und Preis zugleich lesen, bereitstehende Preis-Leitung, schneller Storno, 31.12.2026; -7: Aufschlag-Order, 29.12.2026; -6: live zur Mindestquote warten, 28.12.2026; -5: Fussball 1. Halbzeit = Markt HALF_TIME, 16.12.2026; -4: geduldige Order vor dem Anpfiff, 09.12.2026; -3: + weitere 2-Weg-Sportarten, 15.11.2026; -2: + Basketball, 13.11.2026)
  if (window.__engineOrbit && window.__engineOrbit.kern === KERN) return;
  try { if (window.__engineOrbit && typeof window.__engineOrbit.zu === "function") window.__engineOrbit.zu(); } catch (_) {}   // die abgelöste Fassung schließt ihre bereitstehende Leitung

  // Wie handleOrbitPlace (background.js): 3 % Provision auf den Netto-Gewinn, Grenzen des Auftragswegs, Orbits Preisleiter.
  const LIVE_LUFT = 0.02;                 // 28.12.2026: so weit darf der Markt live unter der Mindestquote liegen, damit die Order dort wartet
  const PROVISION = 0.03, MIN_EINSATZ = 7, MAX_EINSATZ = 200;
  const LEITER = [[2, 0.01], [3, 0.02], [4, 0.05], [6, 0.1], [10, 0.2], [20, 0.5], [30, 1], [50, 2], [100, 5], [1000, 10]];
  const LESEN_MS = 8000, SENDEN_MS = 15000, BILD_MS = 5000;
  // Kleinster Preis auf der Leiter ≥ p (fuer den Backer: mindestens diese Quote)
  function leiterAuf(p) {
    if (!(p > 1)) return 1.01; if (p > 1000) return null;
    let unten = 1.01;
    for (const [bis, st] of LEITER) {
      if (p <= bis + 1e-9) { const n = Math.ceil((p - unten) / st - 1e-9); return Math.round((unten + Math.max(0, n) * st) * 100) / 100; }
      unten = bis;
    }
    return 1000;
  }
  function aufLeiter(p) { if (!(p >= 1.01 && p <= 1000)) return false; let u = 1.01; for (const [bis, st] of LEITER) { if (p <= bis + 1e-9) { const n = (p - u) / st; return Math.abs(n - Math.round(n)) < 1e-6; } u = bis; } return false; }
  const eff = (roh) => (roh > 1 ? Math.round((1 + (roh - 1) * (1 - PROVISION)) * 1000) / 1000 : null);
  const rohMin = (e) => 1 + (Number(e) - 1) / (1 - PROVISION);
  const warte = (ms) => new Promise((r) => setTimeout(r, ms));
  // Groesster Preis auf der Leiter ≤ p; die Stufe darunter / darueber (p liegt auf der Leiter).
  function leiterAb(p) {
    if (!(p >= 1.01)) return null; if (p >= 1000) return 1000;
    let unten = 1.01;
    for (const [bis, st] of LEITER) {
      if (p <= bis + 1e-9) { const n = Math.floor((p - unten) / st + 1e-9); return Math.round((unten + n * st) * 100) / 100; }
      unten = bis;
    }
    return 1000;
  }
  const stufeUnter = (p) => leiterAb(p - 1e-6), stufeUeber = (p) => leiterAuf(p + 1e-6);

  // 09.12.2026 GEDULD: Preis der ersten Order. Wie besserPreis in arb-core.js (Lay-Seite, vom Betreiber am 19./20.10. so bestellt) gespiegelt fuer BACK:
  // „Versuche doch mal da einfach ein paar Prozent mehr herauszuholen … Bei wenig Liqui kann man forsch sein, bei sehr hoher eher nur 2 %“ und
  // „ICH würde manuell niemals nur den angezeigten Preis einstellen, nicht mal bei hoher Liqui.“
  //   Ziel = bester Back-Preis × (1 + k), k nach Tiefe beider Seiten 5 / 3 / 2 % (unter 300 € / unter 2000 € / darueber), abwaerts auf die Leiter.
  //   Hoechstens die Stufe UNTER dem besten Lay-Preis: dort steht die Order vorne in der Schlange der Layer. Ist zwischen Back und Lay keine Stufe
  //   frei, stellt sie sich AM besten Lay-Preis an (schlange). Mindestens eine Stufe ueber dem besten Back-Preis. Nie unter der Mindestquote (grenze).
  //   Ohne Back-Preis (kein Layer im Markt): zur Mindestquote.
  function besserSatz(tiefe) { return tiefe < 300 ? 0.05 : (tiefe < 2000 ? 0.03 : 0.02); }
  function geduldPreis(back, lay, grenze, tiefe) {
    const B = Number(back) > 1 ? Number(back) : null, L = Number(lay) > 1 ? Number(lay) : null, G = Number(grenze), k = besserSatz(Number(tiefe) || 0);
    if (!B || !(B < 1000)) return { preis: G, k, schlange: false, ziel: null };
    let ziel = leiterAb(B * (1 + k)), schlange = false;
    if (L && L > B + 1e-9) { const innen = stufeUnter(L); schlange = !(innen > B + 1e-9); ziel = Math.min(ziel, schlange ? L : innen); }
    ziel = Math.max(ziel, stufeUeber(B));
    if (L && L > B + 1e-9) ziel = Math.min(ziel, L);
    return { preis: Math.round(Math.max(G, ziel) * 100) / 100, k, schlange, ziel };   // Orbits Leiter hat hoechstens zwei Stellen
  }

  function csrf() {
    const m = document.cookie.match(/(?:^|;\s*)CSRF-TOKEN=([^;]+)/);
    if (m) return decodeURIComponent(m[1]);
    const tok = (crypto.randomUUID && crypto.randomUUID()) || String(Math.random()).slice(2);
    document.cookie = "CSRF-TOKEN=" + tok + "; path=/";                      // Double-Submit: Keks und Kopf gleich
    return tok;
  }
  function kopf(json) { const h = { accept: "application/json, text/plain, */*", "x-csrf-token": csrf(), "x-device": "DESKTOP" }; if (json) h["content-type"] = "application/json"; return h; }
  async function api(pfad, opts, fristMs) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), fristMs || LESEN_MS);
    try {
      const r = await fetch("/customer/api/" + pfad, Object.assign({ credentials: "include", cache: "no-store", signal: ctl.signal }, opts || {}));
      const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch (_) {}
      return { status: r.status, ok: r.ok, j };
    } finally { clearTimeout(t); }
  }
  const lies = (pfad) => api(pfad, { method: "GET", headers: kopf(false) });
  const hinweisFehler = (e) => String((e && e.message) || e).slice(0, 80);

  let angemeldet = null;              // zuletzt gelesene Anmeldung: nur dann steht eine Preis-Leitung bereit (vorratAuf)
  // Anmeldung, Waehrung, Mindesteinsatz. account/info traegt auch den Kontonamen: gelesen wird nur die Waehrung.
  async function kontoLesen() {
    const [an, info, wg] = await Promise.all([lies("account/login/status"), lies("account/info"), lies("currency")]);
    angemeldet = an.ok && an.j === true;
    if (an.status === 403) return { fehler: "Orbit: the site refuses this address (HTTP 403) — this tab needs a network exit Orbit allows" };
    if (!an.ok || an.j !== true) return { fehler: "Orbit: not signed in (sign in at orbitxch.com)" };
    const wKonto = info.ok && info.j && typeof info.j.currency === "string" ? info.j.currency.toUpperCase() : null;
    const wStufe = wg.ok && wg.j && typeof wg.j.currencyCode === "string" ? wg.j.currencyCode.toUpperCase() : null;
    if (!wKonto || !wStufe) return { fehler: "Orbit: account currency not readable" };
    if (wKonto !== "EUR" || wStufe !== "EUR") return { fehler: "Orbit: account currency " + wKonto + " — only EUR accounts are connected", cur: wKonto };
    const min = Number(wg.j.minBetSize), max = Number(wg.j.maxBetSize);
    if (!(min > 0)) return { fehler: "Orbit: minimum stake not readable" };
    return { min, max: max > 0 ? max : Infinity };
  }

  // Sieger-Markt des Spiels (Form wie parseDetails in collectors/orbitxch.js): Reihenfolge der Laeufer = Buch-Sicht, 0 Heim, 1 Gast, 2 Remis.
  // 13.11.2026 (orbit-back-2): a.sport "basket" = Basketball — eventType Basketball und genau ZWEI Laeufer Heim / Gast, keiner heisst Remis
  // (gemessen an Orbits Spiel-Details: Match Odds ohne Remis-Laeufer = inklusive Verlaengerung). Ohne Angabe oder "fb": Fussball wie bisher.
  // 15.11.2026 (orbit-back-3): dazu die weiteren 2-Weg-Drop-Sportarten, Feed-Name → eventType bei Orbit. Je genau ZWEI Laeufer, keiner
  // heisst Remis (Match Odds ohne Remis = inklusive Verlaengerung / Tie-Break / Extra-Innings). Handball fuehrt Orbit nicht.
  const ZWEIWEG = { basket: "basketball", tennis: "tennis", icehockey: "ice hockey", volleyball: "volleyball", amfootball: "american football", baseball: "baseball" };
  // 16.12.2026 (orbit-back-5): scope „h1“ = Fussball 1. Halbzeit, Markt HALF_TIME „Half Time“ (gemessen im Konto: dieselben drei Laeufer und
  // Auswahl-Nummern wie Match Odds). Ohne scope oder „match“ wie bisher MATCH_ODDS. Jede andere Angabe hat books/orbitxch.js schon abgewiesen.
  // Eishockey und Baseball führt Orbit nicht als MATCH_ODDS, sondern als MONEY_LINE „Moneyline“ (zwei Läufer Heim / Gast, inklusive
  // Verlängerung; gemessen Krefeld – Bremerhaven, daneben „60 Minute 3 Way Match Odds“ mit „Tie“). Hier fehlte er: Jeder Versuch
  // endete mit „no unique match odds market“. Welcher Markt es ist, sagt weiter die Markt-Nummer des Betreibers; Sportart, Läufer und Seite werden geprüft wie überall.
  const GELDLINIE = { icehockey: true, baseball: true };
  function marktTypen(a) { return a && a.scope === "h1" ? ["HALF_TIME"] : a && GELDLINIE[String(a.sport)] === true ? ["MATCH_ODDS", "MONEY_LINE"] : ["MATCH_ODDS"]; }
  async function marktLesen(a) {
    const r = await lies("event/details/" + encodeURIComponent(a.eventId));
    if (!r.ok || !r.j || !Array.isArray(r.j.marketCatalogues)) return { fehler: "Orbit: game " + a.eventId + " not readable (HTTP " + r.status + ")" };
    const typen = marktTypen(a), typName = typen[0] === "HALF_TIME" ? "half time" : typen.length > 1 ? "match odds or moneyline" : "match odds";
    const liste = r.j.marketCatalogues.filter((m) => m && m.description && typen.indexOf(m.description.marketType) >= 0);
    if (!liste.length || typen.some((t) => liste.filter((m) => m.description.marketType === t).length > 1)) return { fehler: "Orbit: no unique " + typName + " market for game " + a.eventId };   // je Art höchstens einer
    const m = liste.find((x) => String(x.marketId) === a.marketId);
    if (!m) return { fehler: "Orbit: market " + a.marketId + " is not the " + typName + " market of game " + a.eventId };
    if (!m.event || String(m.event.id) !== a.eventId) return { fehler: "Orbit: market belongs to another game" };
    const basket = Object.prototype.hasOwnProperty.call(ZWEIWEG, String(a.sport));   // 2-Weg-Sieger (Name aus Basketball-Zeiten)
    if (basket) { if (!m.eventType || String(m.eventType.name).toLowerCase() !== ZWEIWEG[a.sport]) return { fehler: "Orbit: game is not " + ZWEIWEG[a.sport] }; }
    else if (!m.eventType || String(m.eventType.name).toLowerCase() !== "soccer") return { fehler: "Orbit: game is not football" };
    const c = Number(m.commission);
    if (!(c >= 0) || m.commission == null) return { fehler: "Orbit: commission not readable" };
    // 31.10.2026: Die Zahl hängt am Konto. Gemessen: als Gast commission 2 (36 von 36 Märkten), im angemeldeten Konto des Betreibers 3, marketBaseRate beide Male 2. Gerechnet wird mit 3 %. Wer weniger zahlt, bekommt nie weniger, als der Vorschlag annimmt. Darüber wird nicht gesetzt.
    if (c > PROVISION * 100 + 1e-9) return { fehler: "Orbit: commission " + c + " % is above the " + (PROVISION * 100) + " % this Agent calculates with — effective odds would be wrong" };
    const rs = Array.isArray(m.runners) ? m.runners : [];
    const remis = (r) => /^(the )?draw$/i.test(String(r && r.runnerName));
    if (basket) { if (rs.length !== 2 || remis(rs[0]) || remis(rs[1])) return { fehler: "Orbit: runners are not home / away (" + ZWEIWEG[a.sport] + " winner market incl. overtime)" }; }
    else if (rs.length !== 3 || !remis(rs[2]) || remis(rs[0]) || remis(rs[1])) return { fehler: "Orbit: runners are not home / away / draw" };
    const seite = (basket ? { home: rs[0], away: rs[1] } : { home: rs[0], away: rs[1], draw: rs[2] })[a.sel];
    if (!seite) return { fehler: "Orbit: selection side " + String(a.sel).slice(0, 8) + " unknown" };
    // Die Nummer des Operators muss in Buch-Sicht auf derselben Seite sitzen wie sel (Falle Heim/Gast: bettor-heim-gast-luecke).
    if (String(seite.selectionId) !== a.selectionId) return { fehler: "Orbit: selection " + a.selectionId + " is not " + a.sel + " at Orbit (" + String(seite.runnerName).slice(0, 40) + ") — wrong side" };
    const start = Number(m.marketStartTime) || Number(m.event.openDate) || 0;
    if (a.live !== true && start > 0 && start <= Date.now()) return { fehler: "Orbit: game has started — this is a pre-match order" };
    return { name: String(seite.runnerName) };
  }

  // Preisbild EINES Markts aus dem Socket (wie der Sammler: o → applicationType → Abo; erster Rahmen je Markt = marketDefinition + rc, Beleg HAR).
  // Das Anfangsbild kommt in Zehntelsekunden und stimmt mit einer laufenden Verbindung ueberein (Gegenprobe 16.09.). Nur lesen, danach zu.
  // Das Verbinden dauerte länger als
  // das Bild selbst. Darum steht eine verbundene Leitung OHNE Markt bereit (vorrat). Jede wird genau einmal benutzt und danach ersetzt, das Bild kommt also weiter immer aus dem ersten
  // Rahmen einer Leitung, die vorher kein Spiel hatte. Liefert sie nicht binnen VORRAT_FRIST_MS, öffnet sich zusätzlich eine neue wie bisher, und das erste Bild zählt. Nur beim Setzen;
  // das Nachsehen einer stehenden Order (lage) öffnet wie vorher jedes Mal eine eigene. Sie steht nur, solange angemeldet
  // gelesen wurde (eine Leitung von vor der Anmeldung wäre die eines Gastes), und höchstens VORRAT_ALT_MS.
  const VORRAT_FRIST_MS = 250, VORRAT_ALT_MS = 10 * 60000;
  let vorrat = null;
  function leitungAuf() {
    const srv = String(Math.floor(Math.random() * 1000)).padStart(3, "0"), sess = Array.from(crypto.getRandomValues(new Uint8Array(8))).map((b) => b.toString(16).padStart(2, "0")).join("");
    const l = { ws: new WebSocket("wss://" + location.host + "/customer/ws/multiple-market-prices/" + srv + "/" + sess + "/websocket"), seit: Date.now(), offen: false, beiOffen: null, beiRahmen: null, beiEnde: null };
    const tot = (grund) => { leitungZu(l); if (vorrat === l) vorrat = null; if (l.beiEnde) l.beiEnde(grund); };
    l.ws.onmessage = (ev) => {
      const s = typeof ev.data === "string" ? ev.data : "";
      if (s === "o") { l.offen = true; try { l.ws.send(JSON.stringify([JSON.stringify([{ applicationType: "WEB" }])])); if (l.beiOffen) l.beiOffen(); } catch (_) { tot("price socket failed"); } return; }
      if (s[0] === "c") { tot("price socket closed"); return; }
      if (s[0] === "a" && l.beiRahmen) l.beiRahmen(s);
    };
    l.ws.onclose = () => tot("price socket closed");
    l.ws.onerror = () => tot("price socket failed");
    return l;
  }
  function leitungZu(l) { clearTimeout(l.ende); try { l.ws.onmessage = l.ws.onclose = l.ws.onerror = null; l.ws.close(); } catch (_) {} }
  function vorratWeg() { if (vorrat) leitungZu(vorrat); vorrat = null; }
  function vorratAuf() {
    if (vorrat && Date.now() - vorrat.seit < (vorrat.offen ? VORRAT_ALT_MS : 2 * BILD_MS)) return;   // kam nie eine Verbindung zustande: neu
    vorratWeg();
    try { const l = vorrat = leitungAuf(); l.ende = setTimeout(() => { if (vorrat === l) vorratWeg(); }, VORRAT_ALT_MS); } catch (_) { vorrat = null; }   // schließt sich von selbst, auch wenn niemand mehr fragt
  }
  // Rueckgabe { erst, stand, zu }: erst = Promise des ersten Bilds { def, rc } oder { fehler }; stand() = das Bild von jetzt (spaetere Rahmen eingerechnet, fehlende Felder gelten
  // weiter wie im Sammler) oder null, wenn die Leitung inzwischen weg ist; zu() schliesst.
  function bildStrom(a, eilig) {
    let def = null, fertig = false, neuAuf = false, melde = null, t = 0, t2 = 0; const rc = {}, alle = [];
    const erst = new Promise((r) => { melde = r; });
    const aus = (r) => { if (fertig) return; fertig = true; clearTimeout(t); clearTimeout(t2); melde(r); };
    const zu = () => { fertig = true; clearTimeout(t); clearTimeout(t2); for (const l of alle.splice(0)) leitungZu(l); };
    const nimm = (l, frisch) => {
      alle.push(l);
      l.beiRahmen = (s) => {
        let arr; try { arr = JSON.parse(s.slice(1)); } catch (_) { return; }
        for (const str of arr) {
          let m; try { m = JSON.parse(str); } catch (_) { continue; }
          if (!m || String(m.id) !== a.marketId) continue;
          if (m.marketDefinition) def = Object.assign({}, def || {}, m.marketDefinition);
          if (Array.isArray(m.rc)) for (const x of m.rc) if (x && x.id != null) rc[String(x.id)] = Object.assign({}, rc[String(x.id)] || {}, x);
        }
        if (!fertig && def && (def.status !== "OPEN" || Object.keys(rc).length)) { for (const x of alle.splice(0)) if (x !== l) leitungZu(x); alle.push(l); aus({ def, rc, bereit: !frisch }); }
      };
      l.beiEnde = (grund) => { const i = alle.indexOf(l); if (i >= 0) alle.splice(i, 1); if (fertig) return; if (!neuAuf) neu(); else if (!alle.length) aus({ fehler: grund }); };
      const abo = () => l.ws.send(JSON.stringify([JSON.stringify([{ marketId: a.marketId, eventId: a.eventId, applicationType: "WEB" }])]));
      if (l.offen) { try { abo(); } catch (_) { leitungZu(l); l.beiEnde("price socket failed"); } } else l.beiOffen = abo;
    };
    const neu = () => { if (neuAuf || fertig) return; neuAuf = true; let l; try { l = leitungAuf(); } catch (e) { if (!alle.length) aus({ fehler: hinweisFehler(e) }); return; } nimm(l, true); };
    t = setTimeout(() => aus(def ? { def, rc } : { fehler: "no price picture within " + BILD_MS / 1000 + " s" }), BILD_MS);
    const v = eilig && vorrat && Date.now() - vorrat.seit < VORRAT_ALT_MS ? vorrat : null;
    if (v) { vorrat = null; t2 = setTimeout(neu, VORRAT_FRIST_MS); nimm(v, false); } else neu();
    return { erst, stand: () => (def && alle.length ? { def, rc } : null), zu };
  }
  function bildLesen(a) { const b = bildStrom(a); return b.erst.then((r) => { b.zu(); return r; }); }

  // Alles vor dem Senden. Rueckgabe { grenze, roh } oder { fehler, odds?, cur? }.
  // MINDESTQUOTE: p.minOdds ist EFFEKTIV (nach 3 % Provision), wie in handleOrbitPlace und im Board. Geprueft und gesetzt wird der ROHE Preis:
  // effektiv → roh → aufwaerts auf die Leiter = Limit der Order. Der beste Back-Preis muss mindestens dieses Limit sein; die Boerse fuellt zu den
  // besten Preisen ≥ Limit.
  // 09.12.2026: a.geduld (nur vor dem Anpfiff): ein Back-Preis unter der Mindestquote (oder gar keiner) ist kein Grund zur Absage, die Order darf zur
  // Mindestquote stehen und warten. Alle anderen Pruefungen gelten unveraendert. Zurueck kommen dazu bester Lay-Preis und Tiefe fuer geduldPreis.
  // a.geduld auch live, aber nur, wenn der Markt hoechstens LIVE_LUFT (2 %) unter der Mindestquote liegt.
  // Weiter weg oder ohne Back-Preis bleibt es live bei der Absage.
  // a.aufschlag = Order bewusst über dem Markt, vor dem Anpfiff und live.
  // Der Preis kommt vom Betreiber (Mindestquote). Ohne Back-Preis, ohne Lay-Preis oder über dem Lay wird nichts gesendet: Darüber nimmt sie niemand (31.12.2026, vorher höchstens 13 % über dem Markt).
  async function pruefen(a) {
    const auf = a.aufschlag === true, geduld = a.geduld === true, liveGeduld = geduld && a.live === true && !auf;
    const einsatz = Math.round(Number(a.amount) * 100) / 100, minEff = Number(a.minOdds);
    if (!(einsatz >= MIN_EINSATZ)) return { fehler: "Orbit: stake " + einsatz + " € below the Orbit minimum " + MIN_EINSATZ + " €" };
    if (einsatz > MAX_EINSATZ) return { fehler: "Orbit: stake " + einsatz + " € above " + MAX_EINSATZ + " €" };
    if (!(minEff > 1)) return { fehler: "Orbit: minimum odds missing" };
    const grenze = leiterAuf(rohMin(minEff));
    if (!(grenze >= 1.01) || !aufLeiter(grenze)) return { fehler: "Orbit: no price for min " + minEff };
    // 31.12.2026: Das Preisbild wird zugleich mit Konto und Markt gelesen, nicht mehr danach. Geprüft wird in derselben Reihenfolge wie vorher. Dauern Konto und Markt länger, läuft die
    // Leitung weiter: Es zählt der Preis im Moment des Sendens (stand), nicht der erste.
    const t0 = Date.now(), strom = bildStrom(a, true), zeiten = {}; strom.erst.then((r) => { zeiten.bild = Date.now() - t0; if (r.bereit === true) zeiten.bereit = true; });
    let konto, markt, bild;
    try {
      try { [konto, markt] = await Promise.all([kontoLesen().finally(() => { zeiten.konto = Date.now() - t0; }), marktLesen(a).finally(() => { zeiten.markt = Date.now() - t0; })]); }
      catch (e) { return { fehler: "Orbit: account or game not readable (" + hinweisFehler(e) + ")" }; }
      if (konto.fehler) return konto;
      if (markt.fehler) return markt;
      if (einsatz < konto.min) return { fehler: "Orbit: stake " + einsatz + " € below the account minimum " + konto.min + " €" };
      if (einsatz > konto.max) return { fehler: "Orbit: stake " + einsatz + " € above the account maximum " + konto.max + " €" };
      bild = await strom.erst;
      if (!bild.fehler) bild = strom.stand() || await bildLesen(a);
    } catch (e) { return { fehler: "Orbit: price not readable (" + hinweisFehler(e) + ")" }; }
    finally { strom.zu(); }
    if (bild.fehler) return { fehler: "Orbit: price not readable (" + bild.fehler + ")" };
    const d = bild.def;
    if (marktTypen(a).indexOf(d.marketType) < 0 || String(d.eventId) !== a.eventId) return { fehler: "Orbit: price picture belongs to another market" };
    if (d.status !== "OPEN") return { fehler: "Orbit: market suspended (" + String(d.status).slice(0, 12) + ")" };
    if (typeof d.inPlay !== "boolean") return { fehler: "Orbit: in-play state not readable" };
    if (a.live === true && d.inPlay !== true) return { fehler: "Orbit: game is not in-play at Orbit — no live bet" };
    if (a.live !== true && d.inPlay === true) return { fehler: "Orbit: game is live — this is a pre-match order" };
    const lauf = Array.isArray(d.runners) ? d.runners.find((x) => x && String(x.id != null ? x.id : x.selectionId) === a.selectionId) : null;
    if (!lauf || lauf.status !== "ACTIVE") return { fehler: "Orbit: selection " + a.selectionId + " is not active" };
    const zeile = bild.rc[a.selectionId], beste = zeile && Array.isArray(zeile.bdatb) ? zeile.bdatb[0] : null, roh = beste ? Number(beste.odds) : 0;
    if (!zeile || zeile.locked === true) return { fehler: "Orbit: outcome not offered (" + a.sel + ")" };
    const lb = Array.isArray(zeile.bdatl) ? zeile.bdatl[0] : null, lay = lb && Number(lb.odds) > 1 ? Number(lb.odds) : null;
    const tiefe = [].concat(Array.isArray(zeile.bdatb) ? zeile.bdatb : [], Array.isArray(zeile.bdatl) ? zeile.bdatl : []).reduce((s, x) => s + (x && Number(x.amount) > 0 ? Number(x.amount) : 0), 0);
    if (auf && !(roh > 1)) return { fehler: "Orbit: no back price for " + a.sel + " (premium order)" };
    if (auf && !(lay > 0 && grenze <= lay + 1e-9)) return { fehler: "Orbit: market moved away, " + (lay ? "lay " + lay : "no lay price") + " against the premium price " + grenze, odds: eff(roh) };
    if (!geduld || liveGeduld) {
      if (!(roh > 1)) return { fehler: "Orbit: no back price for " + a.sel };
      if (liveGeduld ? eff(roh) < minEff * (1 - LIVE_LUFT) - 1e-9 : roh < grenze - 1e-9) return { fehler: "Orbit back " + roh + " (" + eff(roh) + " after commission) below min " + minEff.toFixed(2), odds: eff(roh) };
    }
    return { grenze, roh: roh > 1 ? roh : null, einsatz, lay, tiefe: Math.round(tiefe), zeiten };
  }

  async function setzen(a) {
    if (a.armed !== true) return { gesendet: false, status: "blocked", reason: "Orbit: order not armed — nothing sent" };
    const g = await pruefen(a);
    if (g.fehler) return { gesendet: false, status: "blocked", reason: g.fehler + " — nothing sent", odds: g.odds, cur: g.cur };
    // Preis der Order: sonst die Mindestquote (die Boerse fuellt zu den besten Preisen darueber). 09.12.2026 geduld + stufe „besser“: geduldPreis aus dem
    // Bild, das eben gelesen wurde; stufe „markt“: die Mindestquote, die Order darf stehen bleiben.
    const plan = a.geduld === true && a.stufe === "besser" ? geduldPreis(g.roh, g.lay, g.grenze, g.tiefe) : null, preis = plan ? plan.preis : g.grenze;
    if (!(preis >= g.grenze - 1e-9) || !aufLeiter(preis)) return { gesendet: false, status: "blocked", reason: "Orbit: price " + preis + " not on the ladder — nothing sent" };
    const betUuid = Date.now() + "-" + Math.random().toString(36).slice(2, 7);
    // Seite fest BACK: dieses Script kennt keinen anderen Auftrag. persistenceType LAPSE: was beim Anpfiff nicht gefuellt ist, verfaellt bei Orbit von selbst.
    const wette = { selectionId: Number(a.selectionId), handicap: 0, price: preis, size: g.einsatz, side: "BACK", betUuid, betType: "EXCHANGE", netPLBetslipEnabled: false, netPLMarketPageEnabled: true,
      quickStakesEnabled: true, confirmBetsEnabled: false, applicationType: "WEB", mobile: false, isEachWay: false, eachWayData: {}, page: "multi-market", persistenceType: "LAPSE", placedUsingEnterKey: false };
    const auch = { gesendet: true, grenze: g.grenze, roh: g.roh, einsatz: g.einsatz, preis, lay: g.lay, tiefe: g.tiefe, zeiten: g.zeiten };
    if (plan) Object.assign(auch, { k: plan.k, schlange: plan.schlange });
    let r; const tSenden = Date.now();
    try { r = await api("placeBets", { method: "POST", headers: kopf(true), body: JSON.stringify({ [a.marketId]: [wette] }) }, SENDEN_MS); }
    catch (e) { return Object.assign(auch, { unklar: true, grund: "no answer while sending (" + hinweisFehler(e) + ")" }); }
    g.zeiten.senden = Date.now() - tSenden;   // nur Dauer in ms, fuer das Protokoll
    // Ausdrueckliche Absage: 4xx (gemessen 405 {"code":405} = nicht angemeldet; 403 = Leitung) und status FAIL (gemessen WALLET_NOT_ENOUGH_MONEY_EXCEPTION).
    if (r.status >= 400 && r.status < 500) return Object.assign(auch, { abgelehnt: true, grund: r.status === 405 ? "not signed in (HTTP 405)" : "HTTP " + r.status });
    const x = r.j && r.j[a.marketId];
    if (!r.ok || !x || typeof x !== "object") return Object.assign(auch, { unklar: true, grund: "unreadable answer (HTTP " + r.status + ")" });
    if (x.status === "FAIL") return Object.assign(auch, { abgelehnt: true, grund: String(x.error || "FAIL").slice(0, 80) });
    if (x.status !== "OK") return Object.assign(auch, { unklar: true, grund: "answer status " + String(x.status).slice(0, 24) });
    const ids = x.offerIds && typeof x.offerIds === "object" ? Object.values(x.offerIds) : [];
    if (ids.length !== 1 || !/^\d{5,15}$/.test(String(ids[0]))) return Object.assign(auch, { unklar: true, grund: "order accepted without one order number" });
    return Object.assign(auch, { ok: true, offerId: String(ids[0]), betDelay: Number(x.betDelay) || 0 });
  }

  // Offener Rest einer Zeile. Fehlt das Feld, aus den übrigen Beträgen gerechnet; fehlen auch die, null: Die Zeile gilt dann als noch nicht da, nie als „nichts offen“.
  function restVon(b) {
    const z = (x) => Number(x) || 0, r = b.sizeRemaining != null ? Number(b.sizeRemaining) : b.sizePlaced != null ? Math.max(0, Math.round((Number(b.sizePlaced) - z(b.sizeMatched) - z(b.sizeCancelled) - z(b.sizeLapsed) - z(b.sizeVoided)) * 100) / 100) : NaN;
    return Number.isFinite(r) ? r : null;
  }
  // Nur diese Felder einer Wette verlassen den Tab (die rohe Zeile traegt u. a. betUuid und Spielnamen).
  function kurz(b) {
    return { offerId: b.offerId != null ? String(b.offerId) : null, marketId: b.marketId, selectionId: b.selectionId, side: b.side, price: Number(b.price), averagePrice: Number(b.averagePrice) || null,
      sizePlaced: Number(b.sizePlaced) || 0, sizeMatched: Number(b.sizeMatched) || 0, sizeRemaining: restVon(b) || 0, sizeCancelled: Number(b.sizeCancelled) || 0,
      sizeLapsed: Number(b.sizeLapsed) || 0, offerState: b.offerState || null, currency: typeof b.currency === "string" ? b.currency : null };
  }
  async function wetteLesen(marketId, offerId) {
    let r; try { r = await lies("currentBets"); } catch (e) { return { ok: false, grund: "currentBets: " + hinweisFehler(e) }; }
    if (!r.ok || !Array.isArray(r.j)) return { ok: false, grund: "currentBets HTTP " + r.status };
    return { ok: true, roh: r.j.filter((b) => b && String(b.marketId) === String(marketId) && String(b.offerId) === String(offerId) && restVon(b) != null) };
  }
  async function offen(a) { const o = await wetteLesen(a.marketId, a.offerId); return o.ok ? { ok: true, wetten: o.roh.map(kurz) } : o; }
  // Rest stornieren: Wette aus currentBets, betType dazu (Form aus Orbits Seiten-Code, in orbit-auftraege.ndjson 162-mal bestaetigt). Nur diese eine Order.
  // 31.12.2026: a.schnell (books/orbitxch.js restWeg): nach dem angenommenen Storno sofort lesen statt nach 1,2 s. Ist der Rest noch da oder fehlt die Zeile, liest der Service Worker weiter
  // (seine Zeitgeber bremst Chrome nicht); eine fehlende Zeile gilt hier nie als Beleg.
  async function storno(a) {
    const o = await wetteLesen(a.marketId, a.offerId);
    if (!o.ok) return o;
    if (o.roh.length !== 1) return { ok: false, fehlt: o.roh.length === 0, grund: "order " + a.offerId + " not uniquely among the current bets" };
    const b = o.roh[0], davor = kurz(b);
    if (!(davor.sizeRemaining > 0)) return { ok: true, nichtsOffen: true, danach: davor };
    let r; try { r = await api("cancelBets", { method: "POST", headers: kopf(true), body: JSON.stringify({ [a.marketId]: [Object.assign({}, b, { betType: "EXCHANGE" })] }) }, SENDEN_MS); }
    catch (e) { return { ok: false, davor, grund: "no answer to the cancel (" + hinweisFehler(e) + ")" }; }
    const x = r.j && r.j[a.marketId], angenommen = r.ok && !(x && x.status && x.status !== "OK");
    if (!angenommen) return { ok: false, davor, grund: "cancel refused (HTTP " + r.status + (x && x.status ? " " + String(x.status).slice(0, 12) : "") + ")" };
    if (a.schnell !== true) await warte(1200);
    const n = await wetteLesen(a.marketId, a.offerId);
    const d = n.ok && n.roh.length === 1 ? kurz(n.roh[0]) : null;
    if (d && !(d.sizeRemaining > 0)) return { ok: true, angenommen, danach: d };
    if (a.schnell === true) return { ok: false, angenommen, davor, danach: d, grund: "cancel accepted, not confirmed yet" };
    // Ganz aus currentBets verschwunden: weg, solange nichts gefuellt war. War etwas gefuellt, bliebe die Zeile stehen — dann ist der Stand unklar.
    if (n.ok && n.roh.length === 0 && !(davor.sizeMatched > 0)) return { ok: true, angenommen, danach: Object.assign(davor, { sizeRemaining: 0, sizeCancelled: davor.sizeRemaining, offerState: "GONE" }) };
    return { ok: false, angenommen, davor, danach: d, grund: "cancel not confirmed (rest " + (d ? d.sizeRemaining : "?") + " €)" };
  }
  // 09.12.2026: Lage einer geduldigen Order in einem Zug: Stand der eigenen Orders (nur diese Nummern, nur die Felder aus kurz) und das Preisbild
  // (Status, in-play, Auswahl aktiv, bester Back- und Lay-Preis). Nur lesen. Ein fehlendes Bild ist kein Fehler der Lage: markt bleibt dann null.
  async function lage(a) {
    const ids = (Array.isArray(a.offerIds) ? a.offerIds : []).map(String).filter((x) => /^\d{5,15}$/.test(x)).slice(0, 4);
    if (!ids.length) return { ok: false, grund: "no order numbers" };
    let r, bild;
    try { [r, bild] = await Promise.all([lies("currentBets"), bildLesen(a)]); } catch (e) { return { ok: false, grund: "currentBets: " + hinweisFehler(e) }; }
    if (!r.ok || !Array.isArray(r.j)) return { ok: false, grund: "currentBets HTTP " + r.status };
    const wetten = r.j.filter((b) => b && String(b.marketId) === String(a.marketId) && ids.indexOf(String(b.offerId)) >= 0 && restVon(b) != null).map(kurz);
    let markt = null;
    if (bild && !bild.fehler && bild.def) {
      const d = bild.def, z = bild.rc[String(a.selectionId)], lauf = Array.isArray(d.runners) ? d.runners.find((x) => x && String(x.id != null ? x.id : x.selectionId) === String(a.selectionId)) : null;
      const b0 = z && Array.isArray(z.bdatb) && z.bdatb[0] ? Number(z.bdatb[0].odds) : 0, l0 = z && Array.isArray(z.bdatl) && z.bdatl[0] ? Number(z.bdatl[0].odds) : 0;
      markt = { passt: marktTypen(a).indexOf(d.marketType) >= 0 && String(d.eventId) === String(a.eventId), status: String(d.status), inPlay: d.inPlay === true,
        aktiv: !!(lauf && lauf.status === "ACTIVE") && !(z && z.locked === true), back: b0 > 1 ? b0 : null, lay: l0 > 1 ? l0 : null };
    }
    return { ok: true, wetten, markt, bildFehler: bild && bild.fehler ? String(bild.fehler).slice(0, 60) : null };
  }
  async function anmeldung() {
    try { const r = await lies("account/login/status"), da = r.ok && r.j === true; angemeldet = da; if (da) vorratAuf(); else vorratWeg(); return { ok: true, http: r.status, angemeldet: da }; }
    catch (e) { return { ok: false, grund: hinweisFehler(e) }; }
  }

  let laeuft = false;
  const _laeufe = new Map();          // Auftrags-Nr. → Promise des Ergebnisses (dieselbe Nummer sendet nie zweimal)
  function einmal(a) {
    const nr = String(a.auftragId);
    if (_laeufe.has(nr)) return _laeufe.get(nr);
    if (laeuft) return Promise.resolve({ gesendet: false, status: "blocked", reason: "Orbit: another order is running in this tab — nothing sent" });
    laeuft = true;
    const p = setzen(a).then((r) => { if (r && r.gesendet === false) _laeufe.delete(nr); return r; }, (e) => ({ gesendet: true, unklar: true, grund: hinweisFehler(e) })).finally(() => { laeuft = false; if (angemeldet === true) vorratAuf(); else vorratWeg(); });
    _laeufe.set(nr, p);
    while (_laeufe.size > 40) _laeufe.delete(_laeufe.keys().next().value);
    return p;
  }
  // Nachrichten-Weg gibt es hier nicht: books/orbitxch.js ruft auftrag() per executeScript und bekommt das Ergebnis direkt zurueck.
  function auftrag(a) {
    if (!a || typeof a !== "object") return Promise.resolve({ ok: false, grund: "no order" });
    if (a.art === "ping") return Promise.resolve({ ok: true, kern: KERN });
    if (a.art === "anmeldung") return anmeldung();
    // 16.12.2026: scope nur ganzes Spiel oder Fussball 1. Halbzeit — sonst nichts lesen und nichts senden.
    if (!(a.scope == null || a.scope === "match" || (a.scope === "h1" && (a.sport == null || a.sport === "fb")))) return Promise.resolve(a.art === "setzen" ? { gesendet: false, status: "blocked", reason: "Orbit: scope " + String(a.scope).slice(0, 12) + " unknown in this page script — nothing sent" } : { ok: false, grund: "scope unknown" });
    if (!/^1\.\d{5,12}$/.test(String(a.marketId || ""))) return Promise.resolve(a.art === "setzen" ? { gesendet: false, status: "blocked", reason: "Orbit: market number unreadable — nothing sent" } : { ok: false, grund: "market number unreadable" });
    if (a.art === "offen" && /^\d{5,15}$/.test(String(a.offerId || ""))) return offen(a);
    if (a.art === "storno" && /^\d{5,15}$/.test(String(a.offerId || ""))) return storno(a);
    if (a.art === "lage" && /^\d{5,15}$/.test(String(a.eventId || "")) && /^\d{1,12}$/.test(String(a.selectionId || ""))) return lage(a);
    if (a.art !== "setzen") return Promise.resolve({ ok: false, grund: "order type or number unknown" });
    if (a.geduld != null && !(a.geduld === true && (a.stufe === "markt" || (a.stufe === "besser" && a.live !== true)))) return Promise.resolve({ gesendet: false, status: "blocked", reason: "Orbit: patient order unclear (stage markt; besser only pre-match) — nothing sent" });
    if (a.aufschlag != null && !(a.aufschlag === true && a.geduld === true && a.stufe === "markt")) return Promise.resolve({ gesendet: false, status: "blocked", reason: "Orbit: premium order unclear — nothing sent" });
    if (!/^[A-Za-z0-9_.:-]{6,140}$/.test(String(a.auftragId == null ? "" : a.auftragId))) return Promise.resolve({ gesendet: false, status: "blocked", reason: "Orbit: order number missing — nothing sent" });
    if (!/^\d{5,15}$/.test(String(a.eventId || "")) || !/^\d{1,12}$/.test(String(a.selectionId || ""))) return Promise.resolve({ gesendet: false, status: "blocked", reason: "Orbit: game or selection number unreadable — nothing sent" });
    if (!(a.sport == null || a.sport === "fb" || Object.prototype.hasOwnProperty.call(ZWEIWEG, String(a.sport)))) return Promise.resolve({ gesendet: false, status: "blocked", reason: "Orbit: sport " + String(a.sport).slice(0, 12) + " unknown in this page script — nothing sent" });
    return einmal(a);
  }
  window.__engineOrbit = { kern: KERN, auftrag, geduldPreis, zu: vorratWeg };   // geduldPreis: reine Rechnung ohne Netz (fuer die Tests)
})();
