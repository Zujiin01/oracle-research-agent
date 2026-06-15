// ─────────────────────────────────────────────────────────────────────────────
// PREDATOR ENGINE V3 — Rule-based gatekeeper rule-based (deterministic, testable)
//
// Runs BEFORE Sonnet. Decides if Sonnet should be called and with what bias.
//
// 4 STATES (most restrictive → least restrictive):
//   NO_CONTEXT    — champs critiques manquants               → pas d'appel Sonnet
//   NO_EDGE       — erreurs techniques (API down / stale)    → pas d'appel Sonnet
//   ANALYSE_ONLY  — donnees OK, score insuffisant OU disqual → Sonnet appele, decide
//   TRADE         — edge fort + capital suffisant + no disq  → Sonnet appele, trade autorise
//
// IMPORTANT (Phase 1 ajustement final) : NO_EDGE n'est PLUS declenche par un score
// faible. Si les donnees sont presentes, on passe TOUJOURS la main a Sonnet (au pire
// en ANALYSE_ONLY). NO_EDGE est reserve aux pannes techniques reelles.
//
// 4 TRIGGERS (HIGH=2pts | MEDIUM=1pt | LOW=0pt | UNKNOWN=0pt) :
//   1. OB_VD_CONFLUENCE   — order book imbalance + volume delta confirme (LONG/SHORT)
//   2. VOLATILITY_SQUEEZE — bollinger bands compressees                  (NEUTRAL)
//   3. MACRO_POST_EVENT   — fenetre 5-60min apres event macro            (LONG/SHORT/NEUTRAL)
//   4. EMA200_PULLBACK    — prix proche EMA200 1D + slope confirme       (LONG/SHORT)
//
// 5 DISQUALIFIERS (most restrictive wins) :
//   1. OB_WITHOUT_VD       → forces ANALYSE_ONLY (orderbook desaligne du volume)
//   2. MACRO_FREEZE        → forces ANALYSE_ONLY (PRE_EVENT_FREEZE / DEAD_ZONE)
//   3. FUNDING_EXTREME     → forces ANALYSE_ONLY (|funding| > 0.10% per 8h)
//   4. SPOOFING_DETECTED   → forces ANALYSE_ONLY (manipulation order book)
//   5. RR_BELOW_THRESHOLD  → forces ANALYSE_ONLY (capital trop faible pour R:R 2:1 net)
//
// SCORE MACHINE (somme simple) :
//   score < 4                          → ANALYSE_ONLY (Sonnet decide)
//   score >= 4 AND >=1 trigger HIGH    → TRADE
//
// NO_EDGE est uniquement declenche par checkTechnicalErrors (API down, stale data).
//
// OPPORTUNITY QUALITY (signal pour Sonnet, derive du score) :
//   score >= 4 AND HIGH → HIGH    (edge fort, trade autorise)
//   score 2-3           → MEDIUM  (confluence partielle, Sonnet decide)
//   score 1             → LOW     (un seul signal faible)
//   score 0             → TRASH   (rien — Sonnet doit DECRIRE le marche, pas inventer un edge)
//
// DIRECTION BIAS (Q13 hybride) :
//   Chaque trigger directionnel vote pondere par ses points (LONG vs SHORT).
//   Squeeze ne vote pas (NEUTRAL).
//   Sonnet a le dernier mot — peut confirmer ou contester avec justification.
// ─────────────────────────────────────────────────────────────────────────────

// Time decay max par trigger (minutes)
const TRIGGER_TIME_DECAY_MIN = {
  OB_VD_CONFLUENCE: 15,    // orderbook bouge vite
  VOLATILITY_SQUEEZE: 120, // regime de volatilite plus stable
  MACRO_POST_EVENT: 15,    // macro periode
  EMA200_PULLBACK: 30      // EMA daily lente mais le prix doit etre proche
};

const POINTS = { HIGH: 2, MEDIUM: 1, LOW: 0, UNKNOWN: 0 };

const STATES = {
  NO_CONTEXT: 'NO_CONTEXT',
  NO_EDGE: 'NO_EDGE',
  ANALYSE_ONLY: 'ANALYSE_ONLY',
  TRADE: 'TRADE'
};

// Restrictivite croissante : NO_CONTEXT > NO_EDGE > ANALYSE_ONLY > TRADE
const STATE_RESTRICTIVENESS = {
  TRADE: 1,
  ANALYSE_ONLY: 2,
  NO_EDGE: 3,
  NO_CONTEXT: 4
};

// ─── Utility ─────────────────────────────────────────────────────────────────
function ageMin(fetchedAt, now) {
  if (!fetchedAt) return Infinity;
  return (now - fetchedAt) / 60000;
}

function num(x) {
  const n = parseFloat(x);
  return Number.isFinite(n) ? n : null;
}

// ─── NO_EDGE check : erreurs techniques (API down / stale) ───────────────────
// Retourne la liste des erreurs detectees. Si non vide → NO_EDGE.
// Couvre : champs source.error explicites, et compteurs _staleCount > 0.
function checkTechnicalErrors(marketData) {
  const errors = [];
  if (!marketData || typeof marketData !== 'object') {
    errors.push('marketData absent');
    return errors;
  }
  const sources = ['price', 'openInterest', 'orderbook', 'volumeDelta', 'macro', 'spoofing'];
  for (const key of sources) {
    const src = marketData[key];
    if (!src) continue;
    if (src.error) errors.push(`${key}.error: ${typeof src.error === 'string' ? src.error : 'true'}`);
    if (Number.isFinite(src._staleCount) && src._staleCount > 0) {
      errors.push(`${key}._staleCount=${src._staleCount}`);
    }
  }
  // Top-level explicit flags
  if (marketData._fetchError) errors.push(`_fetchError: ${marketData._fetchError}`);
  return errors;
}

// ─── NO_CONTEXT check : champs critiques ─────────────────────────────────────
function checkCriticalFields(marketData) {
  const missing = [];
  if (!num(marketData.price?.price)) missing.push('price.price');
  if (!num(marketData.price?.timeframes?.['1d']?.ema?.ema200)) missing.push('price.timeframes.1d.ema.ema200');
  // funding can be null or 0 → only flag if undefined / NaN
  const funding = marketData.openInterest?.fundingRate;
  if (funding === undefined || funding === null || Number.isNaN(parseFloat(funding))) missing.push('openInterest.fundingRate');
  const ob = marketData.orderbook;
  if (!ob || ((!ob.bidWalls || !ob.bidWalls.length) && (!ob.askWalls || !ob.askWalls.length))) missing.push('orderbook(bids|asks)');
  if (marketData.volumeDelta?.lastHourDelta === undefined || marketData.volumeDelta?.lastHourDelta === null) {
    missing.push('volumeDelta.lastHourDelta');
  }
  return missing;
}

// ─── Trigger 1 : OB_VD_CONFLUENCE ────────────────────────────────────────────
function evalOrderBookVD(marketData, now) {
  const ob = marketData.orderbook;
  const vd = marketData.volumeDelta;
  const name = 'OB_VD_CONFLUENCE';

  if (!ob || !vd) {
    return { name, confidence: 'UNKNOWN', points: 0, direction: null, reason: 'orderbook ou volumeDelta absent' };
  }

  const ageOb = ageMin(ob._fetchedAt, now);
  const ageVd = ageMin(vd._fetchedAt, now);
  const dataAge = Math.max(ageOb, ageVd);
  if (dataAge > TRIGGER_TIME_DECAY_MIN[name]) {
    return { name, confidence: 'UNKNOWN', points: 0, direction: null, reason: `stale (age ${dataAge.toFixed(1)}min > ${TRIGGER_TIME_DECAY_MIN[name]}min)`, dataAgeMin: dataAge };
  }

  const interp = ob.interpretation;
  const lastDelta = num(vd.lastHourDelta) ?? 0;
  const buyPct = num(vd.lastHourBuyPct) ?? 50;
  const divergence = vd.divergence;

  if (interp === 'BALANCED' || interp == null) {
    return { name, confidence: 'LOW', points: 0, direction: null, reason: `OB ${interp || 'unknown'}`, dataAgeMin: dataAge };
  }

  const obIsBuyers = interp === 'BUYERS_DOMINANT';
  const vdIsBuyers = lastDelta > 0;

  // VD must agree with OB
  if (obIsBuyers !== vdIsBuyers) {
    return { name, confidence: 'LOW', points: 0, direction: null, reason: `OB ${interp} mais VD oppose (delta=${lastDelta.toFixed(0)})`, dataAgeMin: dataAge };
  }

  const direction = obIsBuyers ? 'LONG' : 'SHORT';
  const buyPctExtreme = obIsBuyers ? buyPct > 60 : buyPct < 40;
  const noDivergence = divergence === 'NONE' || divergence == null;

  // HIGH : |delta| > 1000 BTC + buyPct extreme + no divergence
  if (Math.abs(lastDelta) > 1000 && buyPctExtreme && noDivergence) {
    return {
      name, confidence: 'HIGH', points: 2, direction,
      reason: `OB ${interp} + |VD 1h| ${Math.abs(lastDelta).toFixed(0)}>1000 BTC + buyPct ${buyPct.toFixed(0)}% + no div`,
      dataAgeMin: dataAge
    };
  }

  // MEDIUM : |delta| > 500 BTC
  if (Math.abs(lastDelta) > 500) {
    return {
      name, confidence: 'MEDIUM', points: 1, direction,
      reason: `OB ${interp} + |VD 1h| ${Math.abs(lastDelta).toFixed(0)}>500 BTC`,
      dataAgeMin: dataAge
    };
  }

  return {
    name, confidence: 'LOW', points: 0, direction: null,
    reason: `OB ${interp} mais |VD 1h| ${Math.abs(lastDelta).toFixed(0)}<500 BTC`,
    dataAgeMin: dataAge
  };
}

// ─── Trigger 2 : VOLATILITY_SQUEEZE ──────────────────────────────────────────
function evalVolatilitySqueeze(marketData, now) {
  const sq = marketData.price?.volatility_squeeze;
  const name = 'VOLATILITY_SQUEEZE';

  if (!sq) {
    return { name, confidence: 'UNKNOWN', points: 0, direction: null, reason: 'squeeze data absent' };
  }

  const dataAge = ageMin(marketData.price?._fetchedAt, now);
  if (dataAge > TRIGGER_TIME_DECAY_MIN[name]) {
    return { name, confidence: 'UNKNOWN', points: 0, direction: null, reason: `stale (age ${dataAge.toFixed(1)}min)`, dataAgeMin: dataAge };
  }

  if (!sq.detected) {
    return { name, confidence: 'UNKNOWN', points: 0, direction: null, reason: 'pas de squeeze actif', dataAgeMin: dataAge };
  }

  const intensity = sq.intensity;
  const ratioStr = num(sq.ratio) != null ? num(sq.ratio).toFixed(2) : '?';

  if (intensity === 'EXTREME') {
    return { name, confidence: 'HIGH', points: 2, direction: 'NEUTRAL', reason: `squeeze EXTREME (ratio ${ratioStr})`, dataAgeMin: dataAge };
  }
  if (intensity === 'STRONG') {
    return { name, confidence: 'MEDIUM', points: 1, direction: 'NEUTRAL', reason: `squeeze STRONG (ratio ${ratioStr})`, dataAgeMin: dataAge };
  }
  if (intensity === 'MODERATE') {
    return { name, confidence: 'LOW', points: 0, direction: 'NEUTRAL', reason: `squeeze MODERATE (ratio ${ratioStr})`, dataAgeMin: dataAge };
  }
  return { name, confidence: 'UNKNOWN', points: 0, direction: null, reason: `intensity inconnue (${intensity})`, dataAgeMin: dataAge };
}

// ─── Trigger 3 : MACRO_POST_EVENT ────────────────────────────────────────────
function evalMacroPostEvent(marketData, now) {
  const win = marketData.macro?.window;
  const name = 'MACRO_POST_EVENT';

  if (!win || win.state !== 'POST_EVENT_TRADE') {
    return { name, confidence: 'UNKNOWN', points: 0, direction: null, reason: `window state=${win?.state || 'absent'}` };
  }

  const dataAge = ageMin(marketData.macro?._fetchedAt, now);
  if (dataAge > TRIGGER_TIME_DECAY_MIN[name]) {
    return { name, confidence: 'UNKNOWN', points: 0, direction: null, reason: `stale (age ${dataAge.toFixed(1)}min)`, dataAgeMin: dataAge };
  }

  const minutesAgo = win.minutesAgo;
  const event = win.event;

  // Direction logic via forecast vs previous
  // HOT (forecast > previous) → BTC SHORT (hawkish proxy)
  // COOL (forecast < previous) → BTC LONG (dovish proxy)
  let direction = null;
  let dirReason = '';
  if (event && event.forecast != null && event.previous != null) {
    const fc = num(event.forecast);
    const pv = num(event.previous);
    if (fc != null && pv != null) {
      if (fc > pv)      { direction = 'SHORT'; dirReason = 'forecast>previous (HOT proxy)'; }
      else if (fc < pv) { direction = 'LONG';  dirReason = 'forecast<previous (COOL proxy)'; }
    }
  }

  // Real-movement detection : VD 1h |delta| > 500 BTC en post-event
  const lastDelta = num(marketData.volumeDelta?.lastHourDelta) ?? 0;
  const realMovement = Math.abs(lastDelta) > 500;

  // HIGH : 5-15min apres publication + mouvement reel
  if (minutesAgo >= 5 && minutesAgo <= 15 && realMovement) {
    const vdDir = lastDelta > 0 ? 'LONG' : 'SHORT';
    const finalDir = direction || vdDir; // priorise forecast, fallback VD
    return {
      name, confidence: 'HIGH', points: 2, direction: finalDir,
      reason: `${event?.title || 'event'} +${minutesAgo}min + VD ${lastDelta.toFixed(0)} BTC (${dirReason || 'no fcst, VD-driven'})`,
      dataAgeMin: dataAge
    };
  }

  // MEDIUM : 15-30min OR (5-15min sans mouvement reel)
  if ((minutesAgo > 15 && minutesAgo <= 30) || (minutesAgo >= 5 && minutesAgo <= 15)) {
    return {
      name, confidence: 'MEDIUM', points: 1, direction,
      reason: `${event?.title || 'event'} +${minutesAgo}min ${realMovement ? '(mouvement)' : '(pas de mouvement)'}`,
      dataAgeMin: dataAge
    };
  }

  // LOW : 30-60min
  if (minutesAgo > 30 && minutesAgo <= 60) {
    return {
      name, confidence: 'LOW', points: 0, direction,
      reason: `${event?.title || 'event'} +${minutesAgo}min (LOW)`,
      dataAgeMin: dataAge
    };
  }

  return { name, confidence: 'UNKNOWN', points: 0, direction: null, reason: `${event?.title || 'event'} +${minutesAgo}min hors fenetre`, dataAgeMin: dataAge };
}

// ─── Trigger 4 : EMA200_PULLBACK ─────────────────────────────────────────────
function evalEMA200Pullback(marketData, now) {
  const name = 'EMA200_PULLBACK';
  const price = num(marketData.price?.price);
  const ema200 = num(marketData.price?.timeframes?.['1d']?.ema?.ema200);
  const slopePct = num(marketData.price?.ema200Slope?.slopePct);

  if (price == null || ema200 == null) {
    return { name, confidence: 'UNKNOWN', points: 0, direction: null, reason: 'price ou ema200 absent' };
  }

  const dataAge = ageMin(marketData.price?._fetchedAt, now);
  if (dataAge > TRIGGER_TIME_DECAY_MIN[name]) {
    return { name, confidence: 'UNKNOWN', points: 0, direction: null, reason: `stale (age ${dataAge.toFixed(1)}min)`, dataAgeMin: dataAge };
  }

  const distPct = ((price - ema200) / ema200) * 100;
  const absDist = Math.abs(distPct);

  // Hors zone (>2%)
  if (absDist > 2) {
    return { name, confidence: 'UNKNOWN', points: 0, direction: null, reason: `prix ${distPct.toFixed(2)}% de l'EMA200 (>2%)`, dataAgeMin: dataAge };
  }

  if (slopePct == null) {
    return { name, confidence: 'LOW', points: 0, direction: null, reason: `prix ${distPct.toFixed(2)}% EMA200 mais slope inconnu`, dataAgeMin: dataAge };
  }

  const direction = slopePct > 0 ? 'LONG' : 'SHORT';

  // HIGH : ±0.5% + |slope| > 0.5%
  if (absDist <= 0.5 && Math.abs(slopePct) > 0.5) {
    return {
      name, confidence: 'HIGH', points: 2, direction,
      reason: `prix ${distPct.toFixed(2)}% EMA200 + slope ${slopePct.toFixed(2)}%`,
      dataAgeMin: dataAge
    };
  }

  // MEDIUM : ±1% + |slope| > 0.3%
  if (absDist <= 1 && Math.abs(slopePct) > 0.3) {
    return {
      name, confidence: 'MEDIUM', points: 1, direction,
      reason: `prix ${distPct.toFixed(2)}% EMA200 + slope ${slopePct.toFixed(2)}%`,
      dataAgeMin: dataAge
    };
  }

  // LOW : ±2% sans confirmation slope
  return {
    name, confidence: 'LOW', points: 0, direction: null,
    reason: `prix ${distPct.toFixed(2)}% EMA200 (slope ${slopePct.toFixed(2)}% insuffisant)`,
    dataAgeMin: dataAge
  };
}

// ─── Informational signals (NE BLOQUENT PAS l'execution) ────────────────────
// Quantum philosophy : ces signaux enrichissent l'analyse de Sonnet (faille a
// exploiter ou a fader) au lieu de couper le trade. La distribution doit etre
// piquee, pas tronquee.
function checkInformationalSignals(marketData) {
  const list = [];

  // OB_VD_DIVERGENCE : OB desequilibre mais VD oppose → signal contrarian
  const ob = marketData.orderbook;
  const vd = marketData.volumeDelta;
  if (ob && vd) {
    const imbalance = num(ob.bidAskImbalance);
    const lastDelta = num(vd.lastHourDelta) ?? 0;
    if (imbalance != null && (imbalance > 1.5 || imbalance < 0.67)) {
      const obBuyers = imbalance > 1;
      const vdBuyers = lastDelta > 0;
      if (obBuyers !== vdBuyers && Math.abs(lastDelta) > 100) {
        list.push({
          name: 'OB_VD_DIVERGENCE',
          info: `OB imbalance ${imbalance.toFixed(2)} (${obBuyers ? 'buyers' : 'sellers'}) mais VD oppose ${lastDelta.toFixed(0)} BTC — possible faille contrarian / exhaustion`
        });
      }
    }
  }

  // SPOOFING : ordres fantomes detectes → faille a fader (le spoofer veut nous tromper)
  if (marketData.spoofing?.detected) {
    list.push({
      name: 'SPOOFING_DETECTED',
      info: `Spoofing detecte : ${marketData.spoofing.reason || 'ordres fantomes'} — opportunite de fader le spoofer`
    });
  }

  return list;
}

// ─── Disqualifiers ───────────────────────────────────────────────────────────
// Ne contient que les vrais blockers d'execution (macro, funding, capital).
// SPOOFING et OB/VD divergence sont passes en informational (cf. ci-dessus).
function checkDisqualifiers(marketData, balanceUsd) {
  const list = [];

  // 2. MACRO_FREEZE : window state PRE_EVENT_FREEZE / DEAD_ZONE → ANALYSE_ONLY (cap)
  // Note : agent.js skip déjà ces cas en amont (shouldAnalyzeMarket), mais on
  // les check ici aussi pour cohérence si Predator est appelé directement.
  const winState = marketData.macro?.window?.state;
  if (winState === 'PRE_EVENT_FREEZE' || winState === 'DEAD_ZONE') {
    list.push({
      name: 'MACRO_FREEZE',
      forces: STATES.ANALYSE_ONLY,
      reason: `macro window ${winState}`
    });
  }

  // 3. FUNDING_EXTREME : |funding| > 0.10% per 8h (= 0.001 decimal) → ANALYSE_ONLY (cap)
  const funding = num(marketData.openInterest?.fundingRate);
  if (funding != null && Math.abs(funding) > 0.001) {
    list.push({
      name: 'FUNDING_EXTREME',
      forces: STATES.ANALYSE_ONLY,
      reason: `funding ${(funding * 100).toFixed(4)}% per 8h > 0.10% threshold`
    });
  }

  // 4. RR_BELOW_THRESHOLD : capital trop faible pour R:R 2:1 net → ANALYSE_ONLY
  // Avec setup A/B (perte nette $1, profit net $2), il faut au minimum ~$25 de capital
  // pour absorber la perte sans casser le risque par trade (max 4%).
  if (Number.isFinite(balanceUsd) && balanceUsd < 25) {
    list.push({
      name: 'RR_BELOW_THRESHOLD',
      forces: STATES.ANALYSE_ONLY,
      reason: `capital $${balanceUsd.toFixed(2)} < $25 (R:R 2:1 net mathematiquement non supporte)`
    });
  }

  return list;
}

// ─── Direction bias (Q13 hybride) ────────────────────────────────────────────
function computeDirectionBias(triggers) {
  let longPoints = 0;
  let shortPoints = 0;
  for (const t of triggers) {
    if (!t || t.points <= 0) continue;
    if (t.direction === 'LONG')  longPoints += t.points;
    else if (t.direction === 'SHORT') shortPoints += t.points;
    // NEUTRAL (squeeze) ne vote pas
  }
  let bias;
  if (longPoints > shortPoints)      bias = 'LONG';
  else if (shortPoints > longPoints) bias = 'SHORT';
  else                                bias = 'NEUTRAL';
  return { bias, longPoints, shortPoints };
}

// ─── Main entry ──────────────────────────────────────────────────────────────
function evaluatePredator(marketData, balanceUsd, now = Date.now()) {
  // 1. NO_CONTEXT — champs critiques manquants ?
  const missing = checkCriticalFields(marketData);
  if (missing.length > 0) {
    return {
      state: STATES.NO_CONTEXT,
      score: 0,
      hasHigh: false,
      quality: 'TRASH',
      triggers: [],
      disqualifiers: [],
      directionBias: 'NEUTRAL',
      longPoints: 0,
      shortPoints: 0,
      sonnetShouldBeCalled: false,
      reasonText: `[NO_CONTEXT] champs critiques manquants : ${missing.join(', ')}`
    };
  }

  // 1bis. NO_EDGE — erreurs techniques (API down / stale data) ?
  const techErrors = checkTechnicalErrors(marketData);
  if (techErrors.length > 0) {
    return {
      state: STATES.NO_EDGE,
      score: 0,
      hasHigh: false,
      quality: 'TRASH',
      triggers: [],
      disqualifiers: [],
      directionBias: 'NEUTRAL',
      longPoints: 0,
      shortPoints: 0,
      sonnetShouldBeCalled: false,
      reasonText: `[NO_EDGE] erreurs techniques : ${techErrors.join(', ')}`
    };
  }

  // 2. Triggers
  const triggers = [
    evalOrderBookVD(marketData, now),
    evalVolatilitySqueeze(marketData, now),
    evalMacroPostEvent(marketData, now),
    evalEMA200Pullback(marketData, now)
  ];

  const score = triggers.reduce((s, t) => s + (t.points || 0), 0);
  const hasHigh = triggers.some(t => t.confidence === 'HIGH');

  // 3. Disqualifiers + signaux informationnels
  const disqualifiers = checkDisqualifiers(marketData, balanceUsd);
  const informational = checkInformationalSignals(marketData);

  // 4. Direction bias
  const { bias, longPoints, shortPoints } = computeDirectionBias(triggers);

  // 5. Score → state
  // Donnees presentes (passe NO_CONTEXT + NO_EDGE) → on appelle TOUJOURS Sonnet.
  // Score >= 4 + HIGH → TRADE autorise. Sinon → ANALYSE_ONLY (Sonnet decide).
  let baseState;
  if (score >= 4 && hasHigh) baseState = STATES.TRADE;
  else                        baseState = STATES.ANALYSE_ONLY;

  // 5bis. Opportunity quality — derive du score, signal pour Sonnet
  let quality;
  if (score >= 4 && hasHigh) quality = 'HIGH';
  else if (score >= 2)        quality = 'MEDIUM';
  else if (score >= 1)        quality = 'LOW';
  else                        quality = 'TRASH';

  // 6. Apply disqualifiers — most restrictive wins
  let finalState = baseState;
  for (const d of disqualifiers) {
    if (STATE_RESTRICTIVENESS[d.forces] > STATE_RESTRICTIVENESS[finalState]) {
      finalState = d.forces;
    }
  }

  const sonnetShouldBeCalled = finalState === STATES.ANALYSE_ONLY || finalState === STATES.TRADE;

  // 7. Reason text — human-readable summary
  const triggersSummary = triggers
    .map(t => `${t.name}:${t.confidence}(${t.points}pt${t.direction ? ' ' + t.direction : ''})`)
    .join(' | ');
  const disqSummary = disqualifiers.length > 0
    ? ` | DISQ:[${disqualifiers.map(d => `${d.name}→${d.forces}`).join(',')}]`
    : '';
  const infoSummary = informational.length > 0
    ? ` | INFO:[${informational.map(i => i.name).join(',')}]`
    : '';
  const reasonText = `[${finalState}] quality=${quality} score=${score}${hasHigh ? '(HIGH)' : ''} bias=${bias}(L${longPoints}/S${shortPoints}) | ${triggersSummary}${disqSummary}${infoSummary}`;

  return {
    state: finalState,
    score,
    hasHigh,
    quality,
    triggers,
    disqualifiers,
    informational,
    directionBias: bias,
    longPoints,
    shortPoints,
    sonnetShouldBeCalled,
    reasonText
  };
}

module.exports = {
  evaluatePredator,
  STATES,
  TRIGGER_TIME_DECAY_MIN,
  // Exposed for tests
  checkCriticalFields,
  checkTechnicalErrors,
  evalOrderBookVD,
  evalVolatilitySqueeze,
  evalMacroPostEvent,
  evalEMA200Pullback,
  checkDisqualifiers,
  checkInformationalSignals,
  computeDirectionBias
};
