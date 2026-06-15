// ─────────────────────────────────────────────────────────────────────────────
// PREDATOR ENGINE V3 — Tests unitaires sur fixtures synthetiques
//
// Lance avec : node src/brain/predator.test.js
// Pas de framework — assertions natives + report manuel pour rester portable.
// ─────────────────────────────────────────────────────────────────────────────

const {
  evaluatePredator,
  STATES,
  checkCriticalFields,
  evalOrderBookVD,
  evalVolatilitySqueeze,
  evalMacroPostEvent,
  evalEMA200Pullback,
  checkDisqualifiers,
  computeDirectionBias
} = require('./predator');

const NOW = 1700000000000; // fixture time
const FRESH = NOW - 60_000; // 1 min ago — toujours frais

let passed = 0;
let failed = 0;
const failures = [];

function assert(condition, label) {
  if (condition) { passed++; }
  else {
    failed++;
    failures.push(label);
    console.log(`  FAIL : ${label}`);
  }
}

function assertEq(actual, expected, label) {
  const ok = actual === expected;
  if (ok) { passed++; }
  else {
    failed++;
    failures.push(`${label} (expected=${expected}, got=${actual})`);
    console.log(`  FAIL : ${label} (expected=${JSON.stringify(expected)}, got=${JSON.stringify(actual)})`);
  }
}

// ─── Fixture builder ─────────────────────────────────────────────────────────
function baseMarketData(overrides = {}) {
  return {
    price: {
      _fetchedAt: FRESH,
      price: 70000,
      timeframes: { '1d': { ema: { ema200: 68000 } } },
      ema200Slope: { slopePct: 0.7 },
      volatility_squeeze: { detected: false, intensity: 'NONE', ratio: 0.9 },
      atr: { current: 800, avg7d: 750 }
    },
    orderbook: {
      _fetchedAt: FRESH,
      bidWalls: [{ price: 69900, volume: 50 }],
      askWalls: [{ price: 70100, volume: 50 }],
      bidAskImbalance: '1.0',
      interpretation: 'BALANCED'
    },
    volumeDelta: {
      _fetchedAt: FRESH,
      lastHourDelta: 0,
      lastHourBuyPct: 50,
      divergence: 'NONE'
    },
    openInterest: {
      _fetchedAt: FRESH,
      fundingRate: '0.00005000' // 0.005% per 8h, normal
    },
    macro: {
      _fetchedAt: FRESH,
      window: { state: 'NORMAL', event: null, minutesAgo: null }
    },
    spoofing: { detected: false },
    ...overrides
  };
}

// ─── 1. NO_CONTEXT tests ─────────────────────────────────────────────────────
console.log('\n=== Test 1 : NO_CONTEXT ===');

(function testMissingPrice() {
  const md = baseMarketData();
  delete md.price.price;
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.state, STATES.NO_CONTEXT, 'price.price manquant → NO_CONTEXT');
  assertEq(r.sonnetShouldBeCalled, false, 'NO_CONTEXT → Sonnet non appele');
})();

(function testMissingEma200() {
  const md = baseMarketData();
  md.price.timeframes = {};
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.state, STATES.NO_CONTEXT, 'ema200 manquant → NO_CONTEXT');
})();

(function testMissingVdLastHour() {
  const md = baseMarketData();
  md.volumeDelta.lastHourDelta = null;
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.state, STATES.NO_CONTEXT, 'volumeDelta.lastHourDelta null → NO_CONTEXT');
})();

(function testMissingFunding() {
  const md = baseMarketData();
  md.openInterest.fundingRate = undefined;
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.state, STATES.NO_CONTEXT, 'fundingRate undefined → NO_CONTEXT');
})();

(function testMissingOrderbook() {
  const md = baseMarketData();
  md.orderbook = { _fetchedAt: FRESH, bidWalls: [], askWalls: [] };
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.state, STATES.NO_CONTEXT, 'orderbook vide → NO_CONTEXT');
})();

// ─── 2. NO_EDGE tests (erreurs techniques uniquement) ───────────────────────
console.log('\n=== Test 2 : NO_EDGE (technical errors only) ===');

(function testSourceError() {
  const md = baseMarketData();
  md.price.error = 'CoinGecko 503';
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.state, STATES.NO_EDGE, 'price.error → NO_EDGE');
  assertEq(r.sonnetShouldBeCalled, false, 'NO_EDGE → Sonnet non appele');
})();

(function testStaleCount() {
  const md = baseMarketData();
  md.orderbook._staleCount = 3;
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.state, STATES.NO_EDGE, 'orderbook._staleCount>0 → NO_EDGE');
})();

(function testFetchError() {
  const md = baseMarketData();
  md._fetchError = 'network unreachable';
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.state, STATES.NO_EDGE, '_fetchError top-level → NO_EDGE');
})();

(function testMarcheCompletementPlatNowAnalyse() {
  // Marche plat avec donnees presentes : score 0 mais Sonnet doit etre appele
  const md = baseMarketData({
    price: {
      _fetchedAt: FRESH,
      price: 80000,
      timeframes: { '1d': { ema: { ema200: 60000 } } },
      ema200Slope: { slopePct: 0.1 },
      volatility_squeeze: { detected: false, intensity: 'NONE', ratio: 0.9 },
      atr: { current: 500, avg7d: 500 }
    }
  });
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.state, STATES.ANALYSE_ONLY, 'marche plat + donnees OK → ANALYSE_ONLY (Sonnet decide)');
  assertEq(r.score, 0, 'score = 0 sur marche plat');
  assertEq(r.quality, 'TRASH', 'score 0 → quality TRASH');
  assertEq(r.sonnetShouldBeCalled, true, 'ANALYSE_ONLY → Sonnet appele');
})();

// ─── 3. ANALYSE_ONLY tests ───────────────────────────────────────────────────
console.log('\n=== Test 3 : ANALYSE_ONLY ===');

(function testScoreBetween2And4() {
  // 2 triggers MEDIUM = 2 points → ANALYSE_ONLY (pas de HIGH, score < 4)
  const md = baseMarketData({
    orderbook: {
      _fetchedAt: FRESH,
      bidWalls: [{ price: 69900, volume: 100 }],
      askWalls: [{ price: 70100, volume: 50 }],
      bidAskImbalance: '1.4',
      interpretation: 'BUYERS_DOMINANT'
    },
    volumeDelta: {
      _fetchedAt: FRESH,
      lastHourDelta: 700,  // > 500, < 1000 → MEDIUM
      lastHourBuyPct: 65,
      divergence: 'NONE'
    },
    price: {
      _fetchedAt: FRESH,
      price: 68500, // 0.74% au-dessus EMA200=68000 → MEDIUM (±1%)
      timeframes: { '1d': { ema: { ema200: 68000 } } },
      ema200Slope: { slopePct: 0.4 }, // > 0.3% → MEDIUM
      volatility_squeeze: { detected: false, intensity: 'NONE', ratio: 0.9 },
      atr: { current: 800, avg7d: 750 }
    }
  });
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.state, STATES.ANALYSE_ONLY, '2 MEDIUM triggers → ANALYSE_ONLY');
  assertEq(r.score, 2, 'score = 2');
  assertEq(r.hasHigh, false, 'pas de HIGH');
  assertEq(r.sonnetShouldBeCalled, true, 'ANALYSE_ONLY → Sonnet appele');
})();

(function testRRBelowThreshold() {
  // Score 4+ HIGH mais capital trop bas → forcé en ANALYSE_ONLY
  const md = baseMarketData({
    orderbook: {
      _fetchedAt: FRESH,
      bidWalls: [{ price: 69900, volume: 200 }],
      askWalls: [{ price: 70100, volume: 50 }],
      bidAskImbalance: '1.6',
      interpretation: 'BUYERS_DOMINANT'
    },
    volumeDelta: {
      _fetchedAt: FRESH,
      lastHourDelta: 1500, // > 1000 → HIGH
      lastHourBuyPct: 70,
      divergence: 'NONE'
    },
    price: {
      _fetchedAt: FRESH,
      price: 68100, // 0.15% au-dessus EMA200 → HIGH
      timeframes: { '1d': { ema: { ema200: 68000 } } },
      ema200Slope: { slopePct: 0.7 },
      volatility_squeeze: { detected: false, intensity: 'NONE', ratio: 0.9 },
      atr: { current: 800, avg7d: 750 }
    }
  });
  // Score = 2 (OB_VD HIGH) + 2 (EMA HIGH) = 4 + HIGH
  const r = evaluatePredator(md, 20, NOW); // capital < 25
  assertEq(r.state, STATES.ANALYSE_ONLY, 'score=4+HIGH mais capital<25 → ANALYSE_ONLY');
  assertEq(r.score >= 4, true, 'score >= 4');
  assertEq(r.disqualifiers.some(d => d.name === 'RR_BELOW_THRESHOLD'), true, 'RR_BELOW_THRESHOLD active');
})();

// ─── 4. TRADE tests ──────────────────────────────────────────────────────────
console.log('\n=== Test 4 : TRADE ===');

(function testFullStackLong() {
  const md = baseMarketData({
    orderbook: {
      _fetchedAt: FRESH,
      bidWalls: [{ price: 69900, volume: 200 }],
      askWalls: [{ price: 70100, volume: 50 }],
      bidAskImbalance: '1.6',
      interpretation: 'BUYERS_DOMINANT'
    },
    volumeDelta: {
      _fetchedAt: FRESH,
      lastHourDelta: 1500,
      lastHourBuyPct: 72,
      divergence: 'NONE'
    },
    price: {
      _fetchedAt: FRESH,
      price: 68100,
      timeframes: { '1d': { ema: { ema200: 68000 } } },
      ema200Slope: { slopePct: 0.7 },
      volatility_squeeze: { detected: true, intensity: 'EXTREME', ratio: 0.35 },
      atr: { current: 800, avg7d: 750 }
    }
  });
  const r = evaluatePredator(md, 100, NOW);
  // OB_VD HIGH (2) + EMA HIGH (2) + Squeeze HIGH (2) = 6
  assertEq(r.state, STATES.TRADE, 'OB_VD+EMA+Squeeze HIGH → TRADE');
  assertEq(r.score, 6, 'score = 6');
  assertEq(r.hasHigh, true, 'au moins 1 HIGH');
  assertEq(r.directionBias, 'LONG', 'bias LONG (squeeze ne vote pas)');
  assertEq(r.longPoints, 4, 'longPoints = 4 (OB_VD + EMA)');
  assertEq(r.shortPoints, 0, 'shortPoints = 0');
  assertEq(r.sonnetShouldBeCalled, true, 'TRADE → Sonnet appele');
})();

(function testFullStackShort() {
  const md = baseMarketData({
    orderbook: {
      _fetchedAt: FRESH,
      bidWalls: [{ price: 69900, volume: 50 }],
      askWalls: [{ price: 70100, volume: 200 }],
      bidAskImbalance: '0.6',
      interpretation: 'SELLERS_DOMINANT'
    },
    volumeDelta: {
      _fetchedAt: FRESH,
      lastHourDelta: -1500,
      lastHourBuyPct: 30,
      divergence: 'NONE'
    },
    price: {
      _fetchedAt: FRESH,
      price: 67900, // -0.15% sous EMA200=68000
      timeframes: { '1d': { ema: { ema200: 68000 } } },
      ema200Slope: { slopePct: -0.7 },
      volatility_squeeze: { detected: false, intensity: 'NONE', ratio: 0.9 },
      atr: { current: 800, avg7d: 750 }
    }
  });
  const r = evaluatePredator(md, 100, NOW);
  // OB_VD HIGH (2) + EMA HIGH (2) = 4 + HIGH → TRADE
  assertEq(r.state, STATES.TRADE, 'OB_VD SHORT HIGH + EMA SHORT HIGH → TRADE');
  assertEq(r.directionBias, 'SHORT', 'bias SHORT');
})();

// ─── 5. Disqualifiers tests ──────────────────────────────────────────────────
console.log('\n=== Test 5 : Disqualifiers ===');

(function testFundingExtreme() {
  const md = baseMarketData({
    openInterest: {
      _fetchedAt: FRESH,
      fundingRate: '0.00200000' // 0.20% per 8h → extreme
    },
    orderbook: {
      _fetchedAt: FRESH,
      bidWalls: [{ price: 69900, volume: 200 }],
      askWalls: [{ price: 70100, volume: 50 }],
      bidAskImbalance: '1.6',
      interpretation: 'BUYERS_DOMINANT'
    },
    volumeDelta: {
      _fetchedAt: FRESH,
      lastHourDelta: 1500,
      lastHourBuyPct: 72,
      divergence: 'NONE'
    }
  });
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.state, STATES.ANALYSE_ONLY, 'funding extreme → ANALYSE_ONLY (cap, Sonnet decide)');
  assertEq(r.disqualifiers.some(d => d.name === 'FUNDING_EXTREME'), true, 'FUNDING_EXTREME active');
  assertEq(r.sonnetShouldBeCalled, true, 'funding extreme → Sonnet appele quand meme');
})();

(function testSpoofingInformational() {
  // Spoofing → signal informationnel (faille a fader), PAS un disqualifier.
  // Cf. quantum philosophy : ne bloque pas l'execution, sert de contexte a Sonnet.
  const md = baseMarketData({
    spoofing: { detected: true, reason: 'walls disappeared', walls: [] },
    orderbook: {
      _fetchedAt: FRESH,
      bidWalls: [{ price: 69900, volume: 200 }],
      askWalls: [{ price: 70100, volume: 50 }],
      bidAskImbalance: '1.6',
      interpretation: 'BUYERS_DOMINANT'
    },
    volumeDelta: {
      _fetchedAt: FRESH,
      lastHourDelta: 1500,
      lastHourBuyPct: 72,
      divergence: 'NONE'
    }
  });
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.informational.some(i => i.name === 'SPOOFING_DETECTED'), true, 'SPOOFING_DETECTED en informational');
  assertEq(r.disqualifiers.some(d => d.name === 'SPOOFING_DETECTED'), false, 'SPOOFING plus dans disqualifiers');
  assertEq(r.sonnetShouldBeCalled, true, 'spoofing → Sonnet appele quand meme');
})();

(function testMacroFreeze() {
  const md = baseMarketData({
    macro: {
      _fetchedAt: FRESH,
      window: { state: 'PRE_EVENT_FREEZE', event: { title: 'CPI' }, minutesUntil: 20 }
    }
  });
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.state, STATES.ANALYSE_ONLY, 'PRE_EVENT_FREEZE → ANALYSE_ONLY (cap)');
})();

(function testObVdDivergenceInformational() {
  // OB tres long mais VD vendeur fort → signal informationnel (faille contrarian),
  // PAS un disqualifier (cf. quantum philosophy : ne bloque pas l'execution).
  const md = baseMarketData({
    orderbook: {
      _fetchedAt: FRESH,
      bidWalls: [{ price: 69900, volume: 300 }],
      askWalls: [{ price: 70100, volume: 50 }],
      bidAskImbalance: '1.8', // > 1.5 → desequilibre
      interpretation: 'BUYERS_DOMINANT'
    },
    volumeDelta: {
      _fetchedAt: FRESH,
      lastHourDelta: -800, // VD vendeur fort, oppose
      lastHourBuyPct: 35,
      divergence: 'NONE'
    }
  });
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.informational.some(i => i.name === 'OB_VD_DIVERGENCE'), true, 'OB_VD_DIVERGENCE en informational');
  assertEq(r.disqualifiers.some(d => d.name === 'OB_WITHOUT_VD'), false, 'OB_WITHOUT_VD plus dans disqualifiers');
})();

// ─── 6. Time decay tests ─────────────────────────────────────────────────────
console.log('\n=== Test 6 : Time decay ===');

(function testStaleOrderbook() {
  const STALE = NOW - 20 * 60 * 1000; // 20 min
  const md = baseMarketData({
    orderbook: {
      _fetchedAt: STALE,
      bidWalls: [{ price: 69900, volume: 200 }],
      askWalls: [{ price: 70100, volume: 50 }],
      bidAskImbalance: '1.6',
      interpretation: 'BUYERS_DOMINANT'
    },
    volumeDelta: {
      _fetchedAt: FRESH,
      lastHourDelta: 1500,
      lastHourBuyPct: 72,
      divergence: 'NONE'
    }
  });
  const r = evalOrderBookVD(md, NOW);
  assertEq(r.confidence, 'UNKNOWN', 'OB stale → UNKNOWN');
  assertEq(r.points, 0, 'OB stale → 0 points');
})();

(function testFreshSqueeze() {
  const md = baseMarketData({
    price: {
      _fetchedAt: FRESH,
      price: 70000,
      timeframes: { '1d': { ema: { ema200: 68000 } } },
      ema200Slope: { slopePct: 0.5 },
      volatility_squeeze: { detected: true, intensity: 'EXTREME', ratio: 0.35 },
      atr: { current: 800, avg7d: 750 }
    }
  });
  const r = evalVolatilitySqueeze(md, NOW);
  assertEq(r.confidence, 'HIGH', 'squeeze EXTREME frais → HIGH');
  assertEq(r.direction, 'NEUTRAL', 'squeeze direction NEUTRAL');
})();

// ─── 7. Direction bias tests ─────────────────────────────────────────────────
console.log('\n=== Test 7 : Direction bias ===');

(function testBiasNeutralOnTie() {
  const triggers = [
    { name: 'A', confidence: 'MEDIUM', points: 1, direction: 'LONG' },
    { name: 'B', confidence: 'MEDIUM', points: 1, direction: 'SHORT' }
  ];
  const r = computeDirectionBias(triggers);
  assertEq(r.bias, 'NEUTRAL', 'tie L/S → NEUTRAL');
})();

(function testBiasIgnoresUnknownAndLow() {
  const triggers = [
    { name: 'A', confidence: 'HIGH', points: 2, direction: 'LONG' },
    { name: 'B', confidence: 'LOW', points: 0, direction: 'SHORT' }, // ignore
    { name: 'C', confidence: 'UNKNOWN', points: 0, direction: null }  // ignore
  ];
  const r = computeDirectionBias(triggers);
  assertEq(r.bias, 'LONG', 'LOW/UNKNOWN ne votent pas');
  assertEq(r.longPoints, 2, 'longPoints = 2');
})();

(function testBiasNeutralFromSqueezeOnly() {
  const triggers = [
    { name: 'SQUEEZE', confidence: 'HIGH', points: 2, direction: 'NEUTRAL' }
  ];
  const r = computeDirectionBias(triggers);
  assertEq(r.bias, 'NEUTRAL', 'NEUTRAL ne vote pas → bias NEUTRAL');
})();

// ─── 7bis. Opportunity quality tests ─────────────────────────────────────────
console.log('\n=== Test 7bis : Opportunity Quality ===');

(function testQualityHighOnFullStack() {
  const md = baseMarketData({
    orderbook: {
      _fetchedAt: FRESH,
      bidWalls: [{ price: 69900, volume: 200 }],
      askWalls: [{ price: 70100, volume: 50 }],
      bidAskImbalance: '1.6',
      interpretation: 'BUYERS_DOMINANT'
    },
    volumeDelta: {
      _fetchedAt: FRESH,
      lastHourDelta: 1500,
      lastHourBuyPct: 72,
      divergence: 'NONE'
    },
    price: {
      _fetchedAt: FRESH,
      price: 68100,
      timeframes: { '1d': { ema: { ema200: 68000 } } },
      ema200Slope: { slopePct: 0.7 },
      volatility_squeeze: { detected: false, intensity: 'NONE', ratio: 0.9 },
      atr: { current: 800, avg7d: 750 }
    }
  });
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.quality, 'HIGH', 'score>=4 + HIGH → quality HIGH');
})();

(function testQualityMediumOnPartialStack() {
  const md = baseMarketData({
    orderbook: {
      _fetchedAt: FRESH,
      bidWalls: [{ price: 69900, volume: 100 }],
      askWalls: [{ price: 70100, volume: 50 }],
      bidAskImbalance: '1.4',
      interpretation: 'BUYERS_DOMINANT'
    },
    volumeDelta: {
      _fetchedAt: FRESH,
      lastHourDelta: 700,
      lastHourBuyPct: 65,
      divergence: 'NONE'
    },
    price: {
      _fetchedAt: FRESH,
      price: 68500,
      timeframes: { '1d': { ema: { ema200: 68000 } } },
      ema200Slope: { slopePct: 0.4 },
      volatility_squeeze: { detected: false, intensity: 'NONE', ratio: 0.9 },
      atr: { current: 800, avg7d: 750 }
    }
  });
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.score, 2, 'score = 2 (2 MEDIUM)');
  assertEq(r.quality, 'MEDIUM', 'score 2-3 → quality MEDIUM');
})();

(function testQualityTrashOnFlatMarket() {
  const md = baseMarketData({
    price: {
      _fetchedAt: FRESH,
      price: 80000,
      timeframes: { '1d': { ema: { ema200: 60000 } } },
      ema200Slope: { slopePct: 0.1 },
      volatility_squeeze: { detected: false, intensity: 'NONE', ratio: 0.9 },
      atr: { current: 500, avg7d: 500 }
    }
  });
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.quality, 'TRASH', 'score 0 → quality TRASH');
})();

(function testQualityTrashOnNoContext() {
  const md = baseMarketData();
  delete md.price.price;
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.quality, 'TRASH', 'NO_CONTEXT → quality TRASH');
})();

(function testQualityTrashOnTechnicalError() {
  const md = baseMarketData();
  md.orderbook._staleCount = 2;
  const r = evaluatePredator(md, 100, NOW);
  assertEq(r.quality, 'TRASH', 'NO_EDGE technique → quality TRASH');
})();

// ─── 8. MACRO_POST_EVENT tests ───────────────────────────────────────────────
console.log('\n=== Test 8 : MACRO_POST_EVENT ===');

(function testMacroPostEventHigh() {
  const md = baseMarketData({
    macro: {
      _fetchedAt: FRESH,
      window: {
        state: 'POST_EVENT_TRADE',
        event: { title: 'US CPI', forecast: '3.2', previous: '3.0' }, // HOT
        minutesAgo: 10
      }
    },
    volumeDelta: {
      _fetchedAt: FRESH,
      lastHourDelta: -800, // mouvement reel
      lastHourBuyPct: 30,
      divergence: 'NONE'
    }
  });
  const r = evalMacroPostEvent(md, NOW);
  assertEq(r.confidence, 'HIGH', 'CPI +10min + VD movement → HIGH');
  assertEq(r.direction, 'SHORT', 'forecast > previous (HOT) → SHORT');
})();

(function testMacroPostEventCool() {
  const md = baseMarketData({
    macro: {
      _fetchedAt: FRESH,
      window: {
        state: 'POST_EVENT_TRADE',
        event: { title: 'US CPI', forecast: '2.8', previous: '3.0' }, // COOL
        minutesAgo: 8
      }
    },
    volumeDelta: {
      _fetchedAt: FRESH,
      lastHourDelta: 700,
      lastHourBuyPct: 65,
      divergence: 'NONE'
    }
  });
  const r = evalMacroPostEvent(md, NOW);
  assertEq(r.confidence, 'HIGH', 'CPI +8min + VD movement → HIGH');
  assertEq(r.direction, 'LONG', 'forecast < previous (COOL) → LONG');
})();

(function testMacroNotInWindow() {
  const md = baseMarketData(); // window NORMAL
  const r = evalMacroPostEvent(md, NOW);
  assertEq(r.confidence, 'UNKNOWN', 'window NORMAL → UNKNOWN');
})();

// ─── Report ──────────────────────────────────────────────────────────────────
console.log('\n' + '═'.repeat(60));
console.log(`Tests : ${passed} passed, ${failed} failed`);
console.log('═'.repeat(60));

if (failed > 0) {
  console.log('\nFailures :');
  failures.forEach(f => console.log(`  - ${f}`));
  process.exit(1);
} else {
  console.log('\nAll tests passed.');
  process.exit(0);
}
