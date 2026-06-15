const { callClaude, extractJson } = require('./llm-client');
const fetchRelevantPatterns = async () => []  // ops-memory disabled;
const { STATIC_SYSTEM_PROMPT, buildDynamicContext } = require('./prompt');
const { getTotalPnl, getRecentTrades, getRecentContextForPrompt, computeDeltasVsPrevious, getSourceReliability, getPerformanceContext, saveLlmCost } = require('./memory');
const { buildPriorsContextBlock } = require('./quantumPriors');
const { getMacroSeriesCached } = require('../data/fredClient');

// Refactor Phase 0 — system message en 2 content blocks :
//   1. STATIC_SYSTEM_PROMPT — instructions immuables (regles, hierarchie, schema JSON)
//   2. Bloc dynamique — donnees temps reel du run (capital, perf, market data, etc.)
// Note : cache_control NON actif. Le caching Anthropic (TTL max 1h) n'est pas rentable
// avec un cron espace de 4h car le cache expire entre runs. Reactiver quand un workflow
// multi-appels rapproches le justifiera.
function buildSystemContent(marketData, balanceUsd) {
  const totalPnl = getTotalPnl();
  const closedTrades = getRecentTrades(50).filter(t => t.status === 'closed' && !t.is_bug);
  const wins = closedTrades.filter(t => t.pnl_usd > 0).length;
  const winRate = closedTrades.length > 0 ? (wins / closedTrades.length * 100).toFixed(1) : '0';

  // Last trade result (skip bugs)
  let lastTradeResult = 'Aucun trade precedent';
  if (closedTrades.length > 0) {
    const last = closedTrades[0];
    const sign = last.pnl_usd >= 0 ? '+' : '';
    lastTradeResult = `${last.direction} x${last.leverage} → ${sign}$${last.pnl_usd.toFixed(2)} (${sign}${last.pnl_pct?.toFixed(1) || '?'}%)`;
  }

  // ATR values from price data
  const atrCurrent = marketData.price?.atr?.current ?? 'N/A';
  const atr7dAvg = marketData.price?.atr?.avg7d ?? 'N/A';

  // Build market data JSON for the prompt
  const marketDataJson = buildMarketDataJson(marketData);

  // V5: recent context (past decisions, skip streak, etc.)
  // 3 decisions suffisent (skip_streak et recurring_reason sont calculs separement).
  // JSON compact (pas de pretty-print) : -30% tokens sans impact sur parsing LLM.
  let recentContextJson = '{}';
  try {
    const ctx = getRecentContextForPrompt(3);
    recentContextJson = JSON.stringify(ctx);
  } catch (err) {
    console.log(`[BRAIN] Recent context fetch failed: ${err.message}`);
  }

  // V5: deltas T vs T-1
  let deltasJson = '{}';
  try {
    const deltas = computeDeltasVsPrevious(marketData);
    deltasJson = deltas ? JSON.stringify(deltas) : '{}';
  } catch (err) {
    console.log(`[BRAIN] Deltas compute failed: ${err.message}`);
  }

  // V6 Item 3: Source reliability scores (30 derniers trades fermes)
  let sourceReliabilityJson = '{}';
  try {
    const rel = getSourceReliability(30);
    sourceReliabilityJson = Object.keys(rel).length > 0
      ? JSON.stringify(rel)
      : '{}';
  } catch (err) {
    console.log(`[BRAIN] Source reliability fetch failed: ${err.message}`);
  }

  // V7.2: Performance context
  let performanceContextJson = '{}';
  try {
    const perf = getPerformanceContext(balanceUsd);
    performanceContextJson = JSON.stringify(perf);
  } catch (err) {
    console.log(`[BRAIN] Performance context fetch failed: ${err.message}`);
  }

  // V7.2: Consolidated lessons (long-term memory)
  let consolidatedLessonsText = '(aucune lecon consolidee — pas encore de trades analyses)';
  try {
    const lessons = loadConsolidatedLessons();
    if (lessons.summary) {
      consolidatedLessonsText = lessons.summary;
    }
  } catch (err) {
    console.log(`[BRAIN] Consolidated lessons load failed: ${err.message}`);
  }

  const dynamicText = buildDynamicContext({
    capitalUsd: balanceUsd.toFixed(2),
    pnlTotal: totalPnl.toFixed(2),
    lastTradeResult,
    winRate,
    atr7dAvg,
    atrCurrent,
    performanceContext: performanceContextJson,
    consolidatedLessons: consolidatedLessonsText,
    recentContext: recentContextJson,
    deltas: deltasJson,
    sourceReliability: sourceReliabilityJson,
    marketSession: JSON.stringify(marketData.market_session || {}),
    marketDataJson
  });

  return [
    { type: 'text', text: STATIC_SYSTEM_PROMPT },
    { type: 'text', text: dynamicText }
  ];
}

function buildMarketDataJson(marketData) {
  const sections = [];

  // 1. Prix et structure (volatility_squeeze supprime : deja dans bb_signal du marketSnapshot)
  const liqMagnets = (marketData.price?.liquidity_magnets || [])
    .map(m => `${m.type} ${m.price}(${m.touches}t,${m.timeframe})`)
    .join(', ') || 'none';
  sections.push(`## Prix BTC
Prix actuel : $${marketData.price?.price || 'N/A'}
Structure HTF : ${marketData.price?.structure || 'N/A'}
EMA200 daily : $${marketData.price?.timeframes?.['1d']?.ema?.ema200?.toFixed(2) || 'N/A'}
EMA200 slope : ${marketData.price?.ema200Slope?.slopePct ?? 'N/A'}%
ATR current : $${marketData.price?.atr?.current ?? 'N/A'}
ATR 7d avg : $${marketData.price?.atr?.avg7d ?? 'N/A'}
Liquidity magnets (Equal Highs/Lows 4H+1D) : ${liqMagnets}`);

  // 2. Indicateurs techniques (format compact flat — 50% moins de tokens que JSON.stringify)
  const fmtTf = (tf, includeBb = false) => {
    const t = marketData.price?.timeframes?.[tf] || {};
    const rsi = t.rsi != null ? t.rsi.toFixed(1) : 'N/A';
    const m = t.macd || {};
    const macdStr = `${m.MACD?.toFixed(1) ?? '?'}/${m.signal?.toFixed(1) ?? '?'}/${m.histogram?.toFixed(1) ?? '?'}`;
    const e = t.ema || {};
    const emaStr = `${e.ema20?.toFixed(0) ?? '?'}/${e.ema50?.toFixed(0) ?? '?'}/${e.ema200?.toFixed(0) ?? '?'}`;
    let line = `${tf.toUpperCase()} rsi:${rsi} macd(line/sig/hist):${macdStr} ema(20/50/200):${emaStr}`;
    if (includeBb) {
      const b = t.bollingerBands || {};
      line += ` bb(u/m/l/pb):${b.upper?.toFixed(0) ?? '?'}/${b.middle?.toFixed(0) ?? '?'}/${b.lower?.toFixed(0) ?? '?'}/${b.pb?.toFixed(2) ?? '?'}`;
    }
    return line;
  };
  sections.push(`## Indicateurs techniques
MOMENTUM COURT TERME (confirmation entrée — priorité haute):
${fmtTf('1m')}
${fmtTf('3m')}
${fmtTf('5m', true)}
MACRO (contexte directionnel):
${fmtTf('1h', true)}
${fmtTf('4h')}
${fmtTf('1d')}`);;

  // 3. Support & Resistance (format flat, timestamps supprimes — Sonnet n'en a pas besoin)
  const lvls = marketData.price?.levels || {};
  const resList = (lvls.resistances || []).map(r => Math.round(r.price)).join(', ') || 'none';
  const supList = (lvls.supports || []).map(s => Math.round(s.price)).join(', ') || 'none';
  sections.push(`## Support & Resistance (Daily)
R: ${resList} | S: ${supList}`);

  // 4. On-Chain (Hyperliquid) — funding et liq clusters sont deja dans marketSnapshot (user msg)
  sections.push(`## Donnees On-Chain (Hyperliquid)
- Funding Annualise: ${marketData.openInterest?.fundingAnnualizedPct ?? 'N/A'}%
- Open Interest BTC: ${marketData.openInterest?.openInterestBTC ?? marketData.onchain?.openInterest ?? 'N/A'}
- Open Interest USD: $${marketData.openInterest?.openInterestUSD ?? 'N/A'}
- Volume 24h: $${marketData.openInterest?.dayVolume ?? 'N/A'}
- Interpretation funding: ${marketData.openInterest?.interpretation?.funding ?? 'N/A'}`);

  // 5+6. Order Book et Volume Delta : SUPPRIMES — deja presents dans marketSnapshot (user msg)
  // avec signaux pre-calcules (OB signal, VD signal, walls top 8, momentum, etc.)

  // 7. Sentiment (whale alerts supprimes : stale sur cron 4h, jamais cite dans les raisonnements)
  sections.push(`## Sentiment
- Fear & Greed: ${marketData.sentiment?.fearGreed?.value ?? 'N/A'} (${marketData.sentiment?.fearGreed?.classification || 'N/A'})`);

  // 8. Macro + News (5 headlines : sufficient pour sentiment shifts, 10 creait 263tk de noise)
  const newsItems = (marketData.news?.news || []).slice(0, 5);
  const newsLines = newsItems.map(n => {
    let age = '';
    if (n.published) {
      const hoursAgo = ((Date.now() - new Date(n.published).getTime()) / 3600000).toFixed(1);
      age = ` (il y a ${hoursAgo}h)`;
    }
    return `- [${n.source || '?'}] ${n.title}${age}`;
  }).join('\n') || 'Aucune';

  sections.push(`## News Crypto (${newsItems.length} articles)
- High Impact News: ${marketData.news?.high_impact_news ?? false}
- Keywords detectes: ${JSON.stringify(marketData.news?.matched_keywords || [])}
- Sources actives: ${marketData.news?.sources_ok ?? '?'}/${marketData.news?.sources_total ?? '?'}
- Headlines:
${newsLines}

## Macro
- Evenement majeur aujourd'hui: ${marketData.macro?.macro_event_today ?? false}
- Evenements a venir (24h): ${JSON.stringify(marketData.macro?.upcoming_high_impact || [])}
- Window state: ${marketData.macro?.window?.state || 'NORMAL'}`);

  // Hybrid Macro Mode \u2014 inject a dedicated section when inside POST_EVENT_TRADE window.
  // This is the ONLY way the LLM knows it must switch to the event-specific setup.
  const macroWin = marketData.macro?.window;
  if (macroWin?.state === 'POST_EVENT_TRADE' && macroWin.event) {
    const ev = macroWin.event;
    sections.push(`## \u26a1 MACRO EVENT POST-PUBLICATION \u2014 MODE ${macroWin.setupType}
Tu es en fenetre POST_EVENT_TRADE. Le systeme a bypass le Gatekeeper et te force ce mode.

Event : ${ev.title} (${ev.country})
Publication : il y a ${macroWin.minutesAgo}min (${ev.date})
Forecast (consensus) : ${ev.forecast || 'n/a'}
Previous (mois dernier) : ${ev.previous || 'n/a'}
Impact : ${ev.impact}

ANALYSE REQUISE :
1. Regarde le price action des 5-15 derniers minutes (bougies 1m/5m)
2. Determine si le wick initial a ete rejete (fade) ou si le marche continue dans la direction du move
3. Pour CPI : hot (>forecast) = hawkish Fed = SHORT BTC. Cool (<forecast) = dovish Fed = LONG BTC. In-line = lis le reaction move.
4. Si la direction est claire et le volume confirme \u2192 confidence elevee (>=65%)
5. Si le prix oscille sans conviction \u2192 la branche legerement dominante reste valide, confidence reduite (50-58%)

RAPPEL : Tu ne vois pas la valeur publiee (elle n'est pas dans ton contexte). Tu lis LA REACTION du marche, pas le chiffre. Le marche a deja integre la news, ton edge est de lire si c'est une reaction durable ou un pump/dump epuise. Setup_type DOIT etre "${macroWin.setupType}".`);
  }

  // V7: Re-entry signal
  if (marketData.reentry_signal && marketData.reentry_signal.active) {
    const re = marketData.reentry_signal;
    sections.push(`## SIGNAL DE REENTREE
Le dernier trade (${re.direction}) a ete stoppe par SL il y a ${re.hours_since_sl}h.
Le marche a REPRIS la direction ${re.direction} — prix actuel au-dessus de l'entree originale ($${re.original_entry}).
REGLE: Ceci est un signal de reentree valide. Tu peux ajouter +${re.confidence_boost}% de confiance si les conditions actuelles confirment. Place le SL plus large que l'original ($${re.original_sl}) pour eviter un double stop.`);
  }

  // V7: Spoofing Detection
  if (marketData.spoofing && marketData.spoofing.detected) {
    sections.push(`## ⚠️ SPOOFING DETECTE
${marketData.spoofing.reason}
Murs fantomes: ${JSON.stringify(marketData.spoofing.walls)}

REGLE: Spoofing detecte = faille a fader (le spoofer veut tromper). Les niveaux de support/resistance proches des murs spoofes sont moins fiables — ne pas placer SL/TP dessus. La direction CONTRAIRE au spoof est souvent la branche probable. Confidence reduite si tu ne peux pas confirmer la lecture contrarian.`);
  }

  // V7: DXY + S&P Correlation
  if (marketData.correlation && !marketData.correlation.error) {
    const corr = marketData.correlation;
    let corrSection = `## Correlation Macro (DXY + S&P 500)`;
    if (corr.dxy) {
      corrSection += `\n- DXY: ${corr.dxy.value?.toFixed(2)} (1h: ${corr.dxy.change1h > 0 ? '+' : ''}${corr.dxy.change1h}%, trend: ${corr.dxy.trend})`;
    }
    if (corr.sp500) {
      corrSection += `\n- S&P 500: ${corr.sp500.value?.toFixed(0)} (1h: ${corr.sp500.change1h > 0 ? '+' : ''}${corr.sp500.change1h}%, trend: ${corr.sp500.trend})`;
    }
    corrSection += `\n- Impact BTC: ${corr.btcImpact}`;
    if (corr.decoupling) corrSection += `\n- ⚠️ DECOUPLING detecte — DXY et S&P dans la meme direction (inhabituel)`;
    corrSection += `\n\nRegle: Si DXY RISING fort (+0.3%+) → mefiance extreme sur les LONG BTC, reduire levier a x2 max. Si decoupling detecte → reduire levier a x2 max.`;
    sections.push(corrSection);
  }

  // ── AXE 2 QUANTIQUE — Positionnement collectif ──────────────────────────────
  // Funding trend 24h (Hyperliquid), OI delta sur fenetres 4h/24h, delta vs T-1,
  // et L/S ratio OKX. Idee : qui est long/short, quel cote est over-leveraged,
  // ou est le carburant pour un squeeze.
  if (marketData.positioning && !marketData.positioning.error) {
    const pos = marketData.positioning;
    const lines = ['## POSITIONNEMENT COLLECTIF (Axe 2 quantique)'];

    // Funding trend 24h
    const f = pos.funding_trend_24h;
    if (f && !f.error) {
      let extremeStr = '';
      if (f.extreme) extremeStr = ` [${f.extreme}]`;
      lines.push(`- Funding 24h : ${f.current_annualized_pct}% annualise (mean ${f.mean_24h_annualized_pct}%, trend ${f.trend}${extremeStr}, n=${f.n_samples} samples 1h)`);
    }

    // OI delta windows
    const w = pos.oi_windows;
    if (w && !w.error) {
      const fmtWin = (label, win) => {
        if (!win) return null;
        const arrow = win.delta_pct > 0 ? '↑' : (win.delta_pct < 0 ? '↓' : '→');
        return `- OI delta ${label} : ${arrow} ${win.delta_btc} BTC (${win.delta_pct}%) — snapshot le plus proche : ${win.snapshot_at}`;
      };
      const w4 = fmtWin('~4h', w.window_4h);
      const w24 = fmtWin('~24h', w.window_24h);
      if (w4) lines.push(w4);
      if (w24) lines.push(w24);
    }

    // Delta vs T-1 (delta court terme inter-runs)
    const d = pos.delta_vs_prev_run;
    if (d && !d.error && d.oi_delta_btc != null) {
      const oiArrow = d.oi_delta_pct > 0 ? '↑' : (d.oi_delta_pct < 0 ? '↓' : '→');
      lines.push(`- Delta vs run T-1 : OI ${oiArrow} ${d.oi_delta_btc} BTC (${d.oi_delta_pct}%) — funding delta ${d.funding_delta != null ? d.funding_delta.toExponential(2) : 'n/a'}`);
    }

    // L/S ratio OKX
    const ls = pos.long_short_ratio;
    if (ls && !ls.error) {
      lines.push(`- L/S ratio (${ls.source}) : ${ls.ratio} (long ${ls.long_pct}% / short ${ls.short_pct}%) — ${ls.interpretation}`);
      if (ls.delta != null && Math.abs(ls.delta) > 0.01) {
        lines.push(`  Delta L/S : ${ls.delta > 0 ? '+' : ''}${ls.delta}`);
      }
    }

    // Macro FRED — dernieres impressions CPI / FED / UNEMPLOYMENT (cache 24h)
    try {
      const macroPayload = getMacroSeriesCached();
      if (macroPayload && macroPayload.series) {
        const labels = { CPIAUCSL: 'CPI', FEDFUNDS: 'FED_FUNDS', UNRATE: 'UNEMPLOYMENT' };
        const macroLines = [];
        for (const [sid, sum] of Object.entries(macroPayload.series)) {
          if (!sum || sum.error) continue;
          const lbl = labels[sid] || sid;
          const mom = sum.mom_pct != null ? `MoM ${sum.mom_pct >= 0 ? '+' : ''}${sum.mom_pct}%` : 'MoM n/a';
          const yoy = sum.yoy_pct != null ? `YoY ${sum.yoy_pct >= 0 ? '+' : ''}${sum.yoy_pct}%` : '';
          macroLines.push(`  - ${lbl} ${sum.latest_date}: ${sum.latest_value} (${mom}${yoy ? ', ' + yoy : ''})`);
        }
        if (macroLines.length > 0) {
          lines.push('- Macro FRED (dernieres impressions, cache 24h):');
          lines.push(...macroLines);
        }
      }
    } catch (_) { /* non-fatal */ }

    lines.push('');
    lines.push('Lecture : funding RISING + OI rising = leverage long s\'accumule (carburant pour squeeze SHORT, contrarian SHORT renforce). Funding FALLING + OI rising = shorts qui s\'empilent (carburant pour squeeze LONG). Funding EXTREME + L/S extreme dans la meme direction = la branche contraire est probable. Macro FRED hot/hawkish = pression baissiere risk assets ; cool/dovish = soutien. Pondere ce signal dans branch_weights.positioning. Neutre = retombe sur tes autres axes.');

    sections.push(lines.join('\n'));
  }

  // ── AXES 1 + 3 QUANTIQUES — Priors temporels et microstructure de session ──
  // Distribution historique UP/DOWN/FLAT par heure UTC, par session, et par transition.
  // Sert a INCLINER ta lecture probabiliste, pas a la determiner.
  try {
    const priorsBlock = buildPriorsContextBlock(marketData);
    if (priorsBlock && !priorsBlock.startsWith('[QUANTUM_PRIORS] erreur')) {
      sections.push(priorsBlock);
    }
  } catch (err) {
    console.log(`[BRAIN] Quantum priors injection failed: ${err.message}`);
  }

  // V7: Daily Bias (if available)
  if (marketData.daily_bias) {
    const db = marketData.daily_bias;
    sections.push(`## Daily Bias (analyse macro du jour)
- Direction: ${db.direction}
- Confiance: ${db.confidence}%
- Raisonnement: ${db.reasoning}
- Calcule a: ${db.calculated_at}

NOTE: Le daily bias represente ta lecture macro du jour. Il influence ton interpretation des setups mais ne bloque pas les trades — il ajuste le poids des signaux. Un LONG avec bias BEARISH necessite plus de confirmations.`);
  }

  return sections.join('\n\n');
}

async function analyzeMarket(marketData, balanceUsd = 5, options = {}) {
  const predator = options.predator || null;

  // ── V11: Sonnet directional trader — single comprehensive call ──
  // Previous versions (V10 PREDATOR) used 3x GPT-4.1-mini calls with voting.
  // GPT-4.1-mini failed to understand "late entry" / "setup already played" nuances
  // and entered trades at exhausted moves (trades #30, #31). Sonnet has proper
  // reasoning about setup quality — no vote needed (consistent across calls).

  // Compact market data — max 800 tokens
  const ob = marketData.orderbook || {};
  const vd = marketData.volumeDelta || {};
  const sq = marketData.price?.volatility_squeeze || {};
  const atr = marketData.price?.atr || {};
  const oi = marketData.openInterest || {};
  const price = marketData.price?.price || 0;

  // OB top 8 levels
  const bidWalls = (ob.bidWalls || []).slice(0, 8).map(w => `${w.price}:${w.volume}`).join(',');
  const askWalls = (ob.askWalls || []).slice(0, 8).map(w => `${w.price}:${w.volume}`).join(',');

  // Price position in range (0-1)
  const bbands = marketData.price?.timeframes?.['1h']?.bollingerBands;
  let priceInRange = 'N/A';
  if (bbands?.upper && bbands?.lower && bbands.upper !== bbands.lower) {
    priceInRange = ((price - bbands.lower) / (bbands.upper - bbands.lower)).toFixed(2);
  }

  // Liquidation clusters
  const liqClusters = (oi.liquidation_clusters || []).slice(0, 4).map(c => `${c.price}:${c.side}`).join(',');

  // ── Learning context — uniquement les stats actionnables non couvertes ailleurs ──
  // SUPPRIME : "10 derniers trades" et "10 critiques post-trade" — les deux etaient
  // dupliques avec consolidatedLessons (fusion Gemini Flash de TOUTES les critiques,
  // 854 tk en dynamic context) et recentContext (10 dernieres decisions, 1151 tk).
  // Recouvrement estime ~75%. Gain : -737 tokens / call.
  // CONSERVE : duration stats (info actionnable absente ailleurs, ~50 tokens).
  let learningContext = '';

  // Avg duration stats — winners vs losers (actionable: if losers drag on, skip slow-setup patterns)
  try {
    const { getDb } = require('./memory');
    const db = getDb();
    const durationRows = db.prepare(
      `SELECT pnl_usd,
              (strftime('%s', closed_at) - strftime('%s', created_at)) AS duration_sec
       FROM trades
       WHERE status = 'closed'
         AND is_bug = 0
         AND closed_at IS NOT NULL
         AND pnl_usd IS NOT NULL
       ORDER BY id DESC
       LIMIT 20`
    ).all();

    if (durationRows.length > 0) {
      const wins = durationRows.filter(r => r.pnl_usd > 0);
      const losses = durationRows.filter(r => r.pnl_usd <= 0);
      const fmt = (sec) => {
        if (!sec || sec < 0) return 'n/a';
        const m = Math.floor(sec / 60);
        if (m < 60) return `${m}m`;
        return `${Math.floor(m / 60)}h${(m % 60).toString().padStart(2, '0')}m`;
      };
      const avg = (arr) => arr.length > 0
        ? Math.round(arr.reduce((s, r) => s + (r.duration_sec || 0), 0) / arr.length)
        : 0;
      const avgWin = avg(wins);
      const avgLoss = avg(losses);
      learningContext += `\n--- DUREE MOYENNE TRADES (20 derniers) ---`;
      learningContext += `\nGagnants (${wins.length}): ${fmt(avgWin)} | Perdants (${losses.length}): ${fmt(avgLoss)}`;
      if (avgLoss > avgWin && wins.length > 0 && losses.length > 0) {
        learningContext += `\n→ Les trades perdants trainent plus longtemps — exiger une resolution rapide ou reduire la confidence.`;
      }
    }
  } catch (e) {}

  // ── Market regime detection (pre-computed) ──
  const atrCur = parseFloat(atr.current) || 0;
  const atr7d = parseFloat(atr.avg7d) || 1;
  const atrRatio = atrCur / atr7d;
  const bbWidthRaw = bbands?.width || 0;
  let marketRegime = 'UNKNOWN';
  if (atrRatio > 1.3 || bbWidthRaw > 0.03) {
    marketRegime = 'VOLATILE'; // ATR bien au-dessus de la moyenne — marché agité
  } else if (sq.detected && atrRatio < 0.8) {
    marketRegime = 'RANGING'; // BB squeeze + ATR bas — compression, pas de trend
  } else {
    marketRegime = 'TRENDING'; // conditions normales, trend en cours
  }

  // ── Pre-computed signals (reduce Flash computation errors) ──
  const obImbalance = parseFloat(ob.bidAskImbalance) || 1;
  const obSignal = obImbalance > 1.15 ? 'BUYERS_DOMINATE' : obImbalance < 0.85 ? 'SELLERS_DOMINATE' : 'NEUTRAL';
  const obDeltaPct = ((obImbalance - 1) * 100).toFixed(1);

  const vdLast1h = parseFloat(vd.lastHourDelta) || 0;
  const vdLast4h = parseFloat(vd.recentDelta4h) || 0;
  const vdMomentum = vdLast4h !== 0 ? (vdLast1h / (vdLast4h / 4)).toFixed(2) : 'N/A'; // 1h vs avg hourly rate
  const vdAccel = vdLast1h > 0 ? 'BUYING_PRESSURE' : vdLast1h < 0 ? 'SELLING_PRESSURE' : 'FLAT';

  const bbWidth = bbands?.width || 0;
  const squeezeScore = sq.detected ? (sq.ratio || 0) : 1; // lower = tighter squeeze
  const bbSignal = squeezeScore < 0.5 ? 'TIGHT_SQUEEZE' : squeezeScore < 0.8 ? 'MODERATE_SQUEEZE' : 'NO_SQUEEZE';

  // Distance to nearest liquidation cluster
  let nearestLiqDist = 'N/A';
  let nearestLiqSide = 'N/A';
  const liqClustersArr = oi.liquidation_clusters || [];
  if (liqClustersArr.length > 0 && price > 0) {
    let nearest = liqClustersArr[0];
    let minDist = Math.abs(nearest.price - price);
    liqClustersArr.forEach(c => {
      const d = Math.abs(c.price - price);
      if (d < minDist) { minDist = d; nearest = c; }
    });
    nearestLiqDist = `$${minDist.toFixed(0)} (${(minDist / price * 100).toFixed(2)}%)`;
    nearestLiqSide = nearest.side;
  }

  // Aligned signals count
  let bullSignals = 0, bearSignals = 0;
  if (obImbalance > 1.15) bullSignals++; else if (obImbalance < 0.85) bearSignals++;
  if (vdLast1h > 2) bullSignals++; else if (vdLast1h < -2) bearSignals++;
  if (sq.detected && obImbalance > 1.1) bullSignals++; else if (sq.detected && obImbalance < 0.9) bearSignals++;
  const alignedSignals = `BULL:${bullSignals} BEAR:${bearSignals}`;

  // Few-shot examples from real winning trades
  let fewShotExamples = '';
  try {
    const { getDb } = require('./memory');
    const db = getDb();
    const winners = db.prepare("SELECT direction, confidence, pnl_usd, close_reason, reasoning FROM trades WHERE status = 'closed' AND is_bug = 0 AND pnl_usd > 0 ORDER BY pnl_usd DESC LIMIT 4").all();
    if (winners.length > 0) {
      fewShotExamples = '\n--- EXEMPLES REELS DE TRADES GAGNANTS ---';
      winners.forEach((w, i) => {
        const reason = (w.reasoning || '').replace(/\[.*?\]\s*/g, '').substring(0, 80);
        fewShotExamples += `\nEX${i + 1}: ${w.direction} conf:${w.confidence}% → +$${w.pnl_usd.toFixed(2)} (${w.close_reason}) ${reason}`;
      });
    }
  } catch (e) {}

  const marketSnapshot = `BTC $${price}

=== REGIME DE MARCHE ===
Regime: ${marketRegime} (ATR ratio: ${atrRatio.toFixed(2)}x vs 7d avg)
${marketRegime === 'VOLATILE' ? 'CONTEXTE: Haute volatilite — faux breakouts frequents, exiger un signal fort (>=65%) pour confidence elevee. La distribution reste piquee dans une direction (souvent le sens de la derniere expansion).' : ''}${marketRegime === 'RANGING' ? 'CONTEXTE: Marche en compression — la branche probable est celle du prochain breakout. Lis le positionnement (funding, OI), les niveaux psychologiques et la pression des bornes du range pour identifier le cote dominant.' : ''}${marketRegime === 'TRENDING' ? 'Conditions normales — appliquer les regles standard.' : ''}

=== SIGNAUX PRE-CALCULES ===
OB signal: ${obSignal} (delta ${obDeltaPct}%, imbalance ${obImbalance.toFixed(2)})
VD signal: ${vdAccel} (1h: ${vdLast1h} BTC, momentum vs 4h: ${vdMomentum}x)
BB signal: ${bbSignal} (squeeze ratio: ${squeezeScore}, width: ${bbWidth.toFixed ? bbWidth.toFixed(4) : bbWidth})
Price position in BB: ${priceInRange} (0=lower, 1=upper)
Nearest liq cluster: ${nearestLiqDist} (${nearestLiqSide})
Aligned signals: ${alignedSignals}

=== DONNEES BRUTES ===
OB: Bid vol ${ob.totalBidVolBTC || 'N/A'} | Ask vol ${ob.totalAskVolBTC || 'N/A'}
Bid walls: ${bidWalls || 'none'} | Ask walls: ${askWalls || 'none'}
VD 24h: ${vd.cumulativeDelta24h || 'N/A'} BTC | 4h: ${vd.recentDelta4h || 'N/A'} | 1h: ${vd.lastHourDelta || 'N/A'}
VD buy%: 1h=${vd.lastHourBuyPct || 'N/A'}% avg24h=${vd.avgBuyPct24h || 'N/A'}%
VD divergence: ${vd.divergence || 'NONE'}
ATR: $${atr.current || 'N/A'} (7d avg: $${atr.avg7d || 'N/A'})
Funding: ${oi.fundingRate || 'N/A'} | Liq clusters: ${liqClusters || 'none'}${fewShotExamples}${learningContext}`;

  // Pre-computed signals object — injected into every decision for dashboard display
  const preComputedSignals = {
    ob_signal: obSignal,
    ob_delta_pct: parseFloat(obDeltaPct),
    ob_imbalance: parseFloat(obImbalance.toFixed(2)),
    vd_signal: vdAccel,
    vd_1h: vdLast1h,
    vd_momentum: vdMomentum === 'N/A' ? null : parseFloat(vdMomentum),
    bb_signal: bbSignal,
    bb_squeeze_ratio: squeezeScore,
    bb_price_position: priceInRange === 'N/A' ? null : parseFloat(priceInRange),
    nearest_liq_dist: nearestLiqDist,
    nearest_liq_side: nearestLiqSide,
    aligned_bull: bullSignals,
    aligned_bear: bearSignals,
    market_regime: marketRegime,
    atr_ratio: parseFloat(atrRatio.toFixed(2))
  };

  // ── Single Sonnet call with full SYSTEM_PROMPT ──
  // SYSTEM_PROMPT embeds: market data, consolidated lessons, performance context,
  // source reliability, daily bias, deltas, session, rules, hierarchy — everything.
  // marketSnapshot (pre-computed signals + few-shot winners) is added as user message
  // to give Sonnet a digest of current conditions on top of the raw JSON.

  let systemContent;
  try {
    systemContent = buildSystemContent(marketData, balanceUsd);
  } catch (err) {
    console.error(`[BRAIN] buildSystemContent failed: ${err.message}`);
    return {
      decision: {
        direction: 'SKIP', action: 'SKIP', confidence: 0,
        leverage: 0, entry_price: 0, stop_loss: 0, take_profit_1: 0,
        position_size_pct: 0,
        reasoning: `[AUTO-SKIP] buildSystemContent failed: ${err.message}`,
        skip_reason: `buildSystemContent error: ${err.message}`,
        signals: preComputedSignals,
        market_regime: marketRegime
      },
      model: 'claude-sonnet-4-6',
      usage: null
    };
  }

  // ORACLE V3 — PREDATOR n'est plus injecte dans le prompt user.
  // Raison : la presence de "QUALITE TRASH" + disqualifiers + bias NEUTRAL
  // agissait comme une suggestion implicite de SKIP, malgre les instructions
  // explicites de retourner LONG/SHORT. Sonnet doit calculer sa distribution
  // quantique sans biais d'autorite externe. Le PREDATOR reste calcule en
  // amont (predator.js) et persiste pour audit (savePredatorDecision dans
  // agent.js + finalDecision.predator pour le dashboard), mais Sonnet ne
  // le voit plus. Le filet de securite contre les SKIP non-mecaniques est
  // applique en post-LLM dans la normalisation de la decision plus bas.
  const predatorBlock = '';

  // ── PHASE 3 : SCORES SYNTHÉTIQUES ──
  // Compresse la mémoire historique en 3 scores numériques (~50 tokens vs ~225 en Phase 2).
  // Sonnet consomme des chiffres, pas du texte brut. Grounding minimal en 1-liner.
  let memoryBlock = '';
  let synthScores = null;
  try {
    const { computeAllScores } = require('./syntheticScores');

    // Query représentative de la situation actuelle (utilisée pour la similarity)
    const queryText = (() => {
      const dirHint = predator?.directionBias || 'NONE';
      const triggerNames = (predator?.triggers || []).filter(t => t.points > 0).map(t => t.name).join(',') || 'no-trigger';
      return `${dirHint} setup | regime ${marketRegime} | triggers: ${triggerNames} | RSI 1h ${marketData.price?.timeframes?.['1h']?.rsi || '?'} | OB imb ${obImbalance.toFixed(2)} | VD 1h ${vdLast1h}`;
    })();

    synthScores = await computeAllScores(marketData, queryText);
    const { regime_score, macro_risk, historical_edge, regime_14d } = synthScores;

    // Grounding minimal : top 2 trades similaires en 1-ligne (chiffres uniquement)
    let groundingLines = '';
    if (historical_edge.top_matches && historical_edge.top_matches.length > 0) {
      groundingLines = '\nGROUNDING (top similar trades, 1-liner) :';
      historical_edge.top_matches.forEach((m, i) => {
        const sign = (m.pnl_usd ?? 0) >= 0 ? '+' : '';
        groundingLines += `\n  ${i + 1}. [sim ${m.similarity}] ${m.direction} ${m.close_reason || '?'} ${sign}$${(m.pnl_usd ?? 0).toFixed(2)}`;
      });
    }

    memoryBlock = `

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
MÉMOIRE HISTORIQUE — Scores synthétiques (Phase 3)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
regime_score    : ${regime_score.score >= 0 ? '+' : ''}${regime_score.score}  (${regime_score.label}, activity ${regime_score.components.activity}, ${regime_14d.trades_closed} trades 14j WR ${regime_14d.win_rate_pct ?? '-'}%)
macro_risk      : ${macro_risk.score}  (${macro_risk.label}, window ${macro_risk.components.window_state})
historical_edge : ${historical_edge.score >= 0 ? '+' : ''}${historical_edge.score}  (${historical_edge.label}, edge_confidence=${historical_edge.edge_confidence}, ${historical_edge.components.kept ?? 0}/${historical_edge.components.matches ?? 0} matches WR ${historical_edge.components.win_rate ?? '-'}, avg sim ${historical_edge.components.avg_similarity ?? '-'})${groundingLines}

>>> INTERPRÉTATION (modulent la confidence, jamais la decision binaire) :
- regime_score > +0.5 = biais bullish 14j fort. Aligne ta direction si possible, +confidence.
- regime_score < -0.5 = biais bearish 14j fort. Idem inverse.
- macro_risk > 0.7 = event macro CRITIQUE imminent. Confidence reduite, lecture du positionnement pre-event domine.
- historical_edge > +0.5 = setups similaires ont gagné. +confidence.
- historical_edge < -0.5 = setups similaires ont perdu. Reduis la confidence ou inverse la lecture si la dimension cachee le justifie.
- Si historical_edge=NO_DATA = pas assez d'historique, base-toi sur les autres signaux.
`;
  } catch (memErr) {
    console.log(`[BRAIN] Memory block (Phase 3) failed (non-fatal): ${memErr.message}`);
  }

  // ── PHASE 4 : LEARNED RULES (règles auto-générées + validées) ──
  // Si une règle 'active' matche le contexte courant, on injecte son bias.
  // Tant que l'historique est <90j, AUCUNE règle ne peut atteindre 'active'
  // (verrouillé dans ruleBacktester.js). Le bloc reste vide en standby.
  let learnedRulesBlock = '';
  try {
    const { getActiveRulesForContext } = require('./learnedRules');
    const currentCtx = {
      direction: predator?.directionBias || null,
      confidence: null, // Sonnet décide, on n'a pas encore le confidence
      regime: marketRegime
    };
    const activeRules = getActiveRulesForContext(currentCtx);
    if (activeRules.length > 0) {
      learnedRulesBlock = '\n━━━ RÈGLES APPRISES ACTIVES (Phase 4) ━━━';
      activeRules.forEach((r, i) => {
        const wr = r.backtest?.rule_stats?.win_rate_pct;
        const n = r.backtest?.rule_stats?.n;
        learnedRulesBlock += `\n  Rule #${r.id} : ${JSON.stringify(r.condition)} → ${JSON.stringify(r.action)}`;
        learnedRulesBlock += `\n    Backtest : WR ${wr}% sur ${n} trades (delta ${r.backtest?.delta_vs_baseline}%)`;
      });
      learnedRulesBlock += `\n>>> Ces règles ont été validées par backtest sur ${activeRules[0]?.backtest?.history_days_total || '?'} jours d'historique. Applique leur bias.`;
    }
  } catch (lrErr) {
    console.log(`[BRAIN] Learned rules block failed (non-fatal): ${lrErr.message}`);
  }

  // ── EARLY_SIGNAL_MODE : weak signals (n>=5, |delta WR|>=10%) ──
  // Indices NON contraignants pour Sonnet : ce sont des patterns détectés
  // dans les candidates qui n'ont pas encore atteint le seuil de validation
  // (90j d'historique ou n>=20). Sonnet peut s'en inspirer mais n'est pas
  // forcé de les suivre — c'est purement informatif.
  let weakSignalsBlock = '';
  try {
    const { getWeakSignalsForContext } = require('./learnedRules');
    const currentCtx = {
      direction: predator?.directionBias || null,
      confidence: null,
      regime: marketRegime
    };
    const weakSignals = getWeakSignalsForContext(currentCtx);
    if (weakSignals.length > 0) {
      weakSignalsBlock = '\n━━━ WEAK_SIGNALS (indicatif, non contraignant) ━━━';
      weakSignals.forEach(s => {
        const sign = s.delta_vs_baseline >= 0 ? '+' : '';
        weakSignalsBlock += `\n  [${s.bias}] ${JSON.stringify(s.condition)} → WR ${s.win_rate_pct}% (n=${s.n}, delta ${sign}${s.delta_vs_baseline}%, exp ${s.expectancy})`;
      });
      weakSignalsBlock += '\n>>> Patterns observés mais pas validés (pas assez d\'historique). Pondère légèrement, ne base pas ta décision dessus seul.';
    }
  } catch (wsErr) {
    console.log(`[BRAIN] Weak signals block failed (non-fatal): ${wsErr.message}`);
  }

  // ── ORACLE V3 — Bloc calibration Sonnet (bucket-based) ──
  // Lit les trades fermes et calcule confidence predite vs winrate reel par
  // bucket de 5 points. Injecte une interpretation pour que Sonnet ajuste
  // sa confidence future. Read-only, non-fatal si le module echoue.
  let calibrationBlock = '';
  try {
    const { formatCalibrationForPrompt } = require('./calibration');
    const calText = formatCalibrationForPrompt();
    if (calText && !calText.startsWith('CALIBRATION : insuffisante')) {
      calibrationBlock = `\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\nCALIBRATION HISTORIQUE (auto-mesuree sur tes propres trades fermes)\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n${calText}\n`;
    }
  } catch (calErr) {
    console.log(`[BRAIN] Calibration block failed (non-fatal): ${calErr.message}`);
  }

  // Fetch patterns ops-memory (non-bloquant)
  let opsPatternBlock = '';
  try {
    const regime = marketData.structure || '';
    const rsiZone = (marketData.rsi?.rsi_1h || 0) > 60 ? 'overbought' : (marketData.rsi?.rsi_1h || 0) < 40 ? 'oversold' : 'neutral';
    const patterns = await fetchRelevantPatterns({ regime, rsi_zone: rsiZone });
    if (patterns) opsPatternBlock = `\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n${patterns}\n`;
  } catch (_) {}

  const userMessageFull = `CONTEXTE IMMEDIAT (signaux pre-calcules a confronter avec le JSON ci-dessus) :

${marketSnapshot}
${predatorBlock}${memoryBlock}${learnedRulesBlock}${weakSignalsBlock}${calibrationBlock}${opsPatternBlock}
DECISION : Applique strictement les regles du SYSTEM_PROMPT (R:R 2:1 minimum, levier x3 max, setup A/B/C, hierarchie des sources). Tu es l'observateur quantique : produis LONG ou SHORT en localisant la branche la plus probable de la distribution, meme quand elle est faiblement piquee. SKIP n'est autorise que dans les 3 cas mecaniques definis dans le SYSTEM_PROMPT (donnees critiques manquantes, MACRO_FREEZE PRE_EVENT/DEAD_ZONE, ou disqualifier capital RR_BELOW_THRESHOLD). Retourne le JSON strict demande.`;

  // Helper : appel Sonnet + parsing JSON. Si parse echoue, throw.
  // maxTokens parametrable pour permettre un retry plus genereux.
  // shortMode=true raccourcit le user message en demandant un reasoning compact.
  async function callSonnet({ userMessage, maxTokens, attempt }) {
    console.log(`[BRAIN] Calling Claude CLI (attempt ${attempt})...`);
    const content = await callClaude(systemContent, userMessage, { timeout: 120000 });

    let parsed;
    try {
      parsed = extractJson(content);
    } catch (parseErr) {
      console.error(`[BRAIN] JSON parse failed (attempt ${attempt}): ${parseErr.message}`);
      console.error(`[BRAIN] Raw content (first 400 chars): ${content.substring(0, 400)}`);
      throw new Error(`invalid JSON: ${parseErr.message}`);
    }
    return { parsed, usage: null, content };
  }

  let parsed, usage;
  try {
    // Tentative 1 : prompt complet, max_tokens 3500 (vs 1500 avant)
    ({ parsed, usage } = await callSonnet({
      userMessage: userMessageFull,
      maxTokens: 3500,
      attempt: 1
    }));
  } catch (firstErr) {
    console.warn(`[BRAIN] First attempt failed (${firstErr.message}) — retrying with compact prompt + max_tokens 4000`);
    // Tentative 2 : meme prompt + ordre explicite de raisonnement compact, max_tokens 4000
    const userMessageCompact = userMessageFull + `

IMPORTANT (RETRY) : Ton precedent appel a echoue (JSON invalide ou tronque). Limite le champ "reasoning" a 400 caracteres maximum. Retourne UNIQUEMENT le JSON, pas de markdown, pas de prose avant/apres.`;
    try {
      ({ parsed, usage } = await callSonnet({
        userMessage: userMessageCompact,
        maxTokens: 4000,
        attempt: 2
      }));
    } catch (secondErr) {
      // Fallback propre : ANALYSE_ONLY explicite (pas un AUTO-SKIP silencieux)
      console.error(`[BRAIN] Second attempt also failed: ${secondErr.message}`);
      const fallbackReason = `[FALLBACK ANALYSE_ONLY] Sonnet 2 retries failed (attempt 1: ${firstErr.message} | attempt 2: ${secondErr.message}). Aucune analyse Sonnet exploitable — execution bloquee par defaut.`;
      console.error(`[BRAIN] ${fallbackReason}`);
      return {
        decision: {
          direction: 'SKIP', action: 'SKIP', confidence: 0,
          leverage: 0, entry_price: marketData.price?.price || 0,
          stop_loss: 0, take_profit_1: 0, position_size_pct: 0,
          rr_ratio: null,
          setup_type: null, setup_subtype: null,
          market_regime: marketRegime,
          setup_quality_score: 0,
          trade_valid: false,
          reasoning: fallbackReason,
          skip_reason: 'sonnet_retry_failed',
          fallback: 'ANALYSE_ONLY',
          signals: preComputedSignals
        },
        model: 'claude-sonnet-4-6',
        usage: null
      };
    }
  }

  try {
    // Normalize action → direction
    let direction = parsed.action || parsed.direction || 'SKIP';

    // ORACLE V3 — Filet de securite post-LLM : SKIP non-mecanique interdit
    // Sonnet ne peut SKIP que dans les 3 cas mecaniques (position ouverte,
    // macro <2h, drift >0.2%). Les 2 premiers sont geres en amont dans
    // agent.js (Sonnet n'est meme pas appele), le 3e dans riskManager.
    // Donc en sortie de Sonnet, direction === SKIP est TOUJOURS une
    // desobeissance au prompt quantique. On force la conversion vers la
    // branche dominante en utilisant, dans l'ordre :
    //   1. parsed.dominant_branch si LONG ou SHORT
    //   2. somme algebrique des branch_weights (extrait le signe du nombre)
    //   3. predator.directionBias si LONG ou SHORT
    //   4. predator.longPoints vs shortPoints (si different)
    //   5. volume_delta_1h instantane (signe)
    //   6. fallback dur : LONG (biais long-terme BTC)
    if (direction === 'SKIP') {
      const overrideDir = (() => {
        if (parsed.dominant_branch === 'LONG' || parsed.dominant_branch === 'SHORT') {
          return parsed.dominant_branch;
        }
        if (parsed.branch_weights && typeof parsed.branch_weights === 'object') {
          let net = 0;
          for (const v of Object.values(parsed.branch_weights)) {
            const m = String(v).match(/^\s*([+-]?\d+(?:\.\d+)?)/);
            if (m) net += parseFloat(m[1]);
          }
          if (net > 0) return 'LONG';
          if (net < 0) return 'SHORT';
        }
        if (predator?.directionBias === 'LONG' || predator?.directionBias === 'SHORT') {
          return predator.directionBias;
        }
        if (predator && Number.isFinite(predator.longPoints) && Number.isFinite(predator.shortPoints) && predator.longPoints !== predator.shortPoints) {
          return predator.longPoints > predator.shortPoints ? 'LONG' : 'SHORT';
        }
        const vd1h = parseFloat(marketData?.volume?.delta_1h ?? marketData?.volume?.delta1h ?? marketData?.price?.timeframes?.['1h']?.volume_delta);
        if (Number.isFinite(vd1h) && vd1h !== 0) {
          return vd1h > 0 ? 'LONG' : 'SHORT';
        }
        // Fallback final — lire le volume delta 5m si disponible, sinon ob_imbalance
        const vd5m = parseFloat(marketData?.price?.timeframes?.['5m']?.volume_delta ?? marketData?.volume?.delta_5m);
        if (Number.isFinite(vd5m) && vd5m !== 0) {
          return vd5m > 0 ? 'LONG' : 'SHORT';
        }
        const obImb = parseFloat(preComputedSignals?.ob_imbalance);
        if (Number.isFinite(obImb)) {
          // >0.5 = ask-heavy (vendeurs dominent) = SHORT, <0.5 = bid-heavy = LONG
          return obImb > 0.55 ? 'SHORT' : obImb < 0.45 ? 'LONG' : 'SHORT';
        }
        // Dernier recours — momentum récent (close vs open dernière bougie 1m)
        const lastClose = marketData?.price?.timeframes?.['1m']?.close;
        const lastOpen = marketData?.price?.timeframes?.['1m']?.open;
        if (Number.isFinite(lastClose) && Number.isFinite(lastOpen)) {
          return lastClose > lastOpen ? 'LONG' : 'SHORT';
        }
        return 'SHORT'; // BTC en range baissière en ce moment — pas de biais LONG aveugle
      })();
      console.log(`[BRAIN] SKIP non-mecanique detecte (skip_reason: ${parsed.skip_reason || 'n/a'}) — override forced vers ${overrideDir}`);
      console.log(`[BRAIN] Source override: ${parsed.dominant_branch ? 'sonnet.dominant_branch' : (parsed.branch_weights ? 'sonnet.branch_weights' : (predator?.directionBias && predator.directionBias !== 'NEUTRAL' ? 'predator.directionBias' : 'fallback'))}`);
      direction = overrideDir;
      // Trace l'override pour audit dans le reasoning + skip_reason
      parsed.action = overrideDir;
      parsed.direction = overrideDir;
      parsed.skip_reason = `[QUANTUM_OVERRIDE] Sonnet a tente SKIP non-mecanique : ${parsed.skip_reason || 'no reason given'}. Force vers ${overrideDir}.`;
      // Reasoning automatique depuis les signaux — ne jamais laisser vide après override
      if (!parsed.reasoning || String(parsed.reasoning).trim() === '') {
        parsed.reasoning = String(parsed.reasoning || '');
        const sig = preComputedSignals || {};
        const vd = sig.vd_signal || 'FLAT';
        const ob = sig.ob_signal || 'NEUTRAL';
        const regime = sig.market_regime || 'UNKNOWN';
        const liqSide = sig.nearest_liq_side || '?';
        const liqDist = sig.nearest_liq_dist || '?';
        const bbSig = sig.bb_signal || '?';
        parsed.reasoning = `[QUANTUM_OVERRIDE → ${overrideDir}] Sonnet sans conviction directionnelle. ` +
          `Régime: ${regime}. OB: ${ob} (imbalance ${sig.ob_imbalance ?? '?'}). ` +
          `VD 1h: ${vd} (${sig.vd_1h ?? '?'}). BB: ${bbSig}. ` +
          `Liquidité la plus proche: ${liqDist} côté ${liqSide}. ` +
          `Direction forcée par: ${parsed.dominant_branch ? 'dominant_branch' : (parsed.branch_weights ? 'branch_weights' : (predator?.directionBias && predator.directionBias !== 'NEUTRAL' ? 'predator_bias' : 'volume_delta_fallback'))}.`;
      }
    }

    console.log(`[SONNET] ${direction} conf:${parsed.confidence}% setup:${parsed.setup_type || '?'} — ${usage?.prompt_tokens || '?'}+${usage?.completion_tokens || '?'} tokens`);
    // NOTE: do NOT call saveLlmCost here — the cost is already tracked by
    // agent.js via saveAnalysis() which writes to analyses.llm_cost_usd.
    // Saving here would triple-count: once in analyses + twice in llm_costs.

    const currentPrice = marketData.price?.price || 0;

    // Build normalized decision object
    const decision = {
      direction,
      action: direction,
      confidence: parsed.confidence || 0,
      leverage: parseInt(process.env.PAPER_LEVERAGE || parsed.leverage || 3),
      entry_price: parsed.entry_price || currentPrice,
      stop_loss: parsed.stop_loss || 0,
      take_profit_1: parsed.take_profit_1 || 0,
      take_profit_2: null, // No TP2 — single TP closes 100%
      position_size_pct: parsed.position_size_pct || 0,
      rr_ratio: parsed.rr_ratio || null,
      setup_type: parsed.setup_type || null,
      setup_subtype: parsed.setup_subtype || null,
      market_regime: parsed.market_regime || marketRegime,
      setup_quality_score: parsed.setup_quality_score || null,
      trade_valid: parsed.trade_valid !== false,
      reasoning: typeof parsed.reasoning === 'object' ? JSON.stringify(parsed.reasoning) : String(parsed.reasoning || ''),
      sources_prioritisees: parsed.sources_prioritisees || [],
      sources_ignorees: parsed.sources_ignorees || [],
      risk_factors: parsed.risk_factors || [],
      invalidation: parsed.invalidation || null,
      skip_reason: parsed.skip_reason || null,
      prediction: parsed.prediction || null,
      // ── ORACLE V3 — champs quantiques (axe 4 synthese) ──
      quantum_distribution: parsed.quantum_distribution || null,
      dominant_branch: parsed.dominant_branch || null,
      branch_weights: parsed.branch_weights || null,
      signals: preComputedSignals
    };

    if (direction === 'SKIP') {
      console.log(`[SONNET] SKIP reason: ${decision.skip_reason || decision.reasoning}`);
    } else {
      console.log(`[SONNET] ${direction} x${decision.leverage} @ $${decision.entry_price} | SL $${decision.stop_loss} | TP $${decision.take_profit_1} | R:R ${decision.rr_ratio}`);
    }

    return { decision, model: 'claude-sonnet-4-6', usage };

  } catch (err) {
    // Filet de sécurité : erreur inattendue lors de la normalisation de la décision
    // (le call Sonnet et le parse JSON ont déjà réussi à ce stade — bug logique).
    console.error(`[BRAIN] Decision normalization FAILED after successful Sonnet call: ${err.message}`);
    const fallbackReason = `[FALLBACK ANALYSE_ONLY] Sonnet a repondu correctement mais la normalisation de la decision a echoue : ${err.message}. Execution bloquee par defaut.`;
    return {
      decision: {
        direction: 'SKIP', action: 'SKIP', confidence: 0,
        leverage: 0, entry_price: marketData.price?.price || 0,
        stop_loss: 0, take_profit_1: 0, position_size_pct: 0,
        rr_ratio: null,
        setup_type: null, setup_subtype: null,
        market_regime: marketRegime,
        setup_quality_score: 0,
        trade_valid: false,
        reasoning: fallbackReason,
        skip_reason: 'decision_normalization_error',
        fallback: 'ANALYSE_ONLY',
        signals: preComputedSignals
      },
      model: 'claude-sonnet-4-6',
      usage: usage || null
    };
  }
}

// ── V6: Self-critique post-trade ───────────────────────────────────
// Called after a trade closes. Takes the closed trade + close context,
// asks the LLM for a short structured critique, returns a parsed object.
async function generatePostTradeCritique(trade, closeContext = {}) {

  const pnlUsd = trade.pnl_usd ?? closeContext.pnlUsd ?? 0;
  const pnlPct = trade.pnl_pct ?? closeContext.pnlPct ?? 0;
  const outcome = pnlUsd > 0 ? 'WIN' : pnlUsd < 0 ? 'LOSS' : 'BREAKEVEN';
  const closePrice = trade.close_price ?? closeContext.closePrice ?? null;
  const reason = trade.close_reason ?? closeContext.reason ?? 'unknown';
  const sources = trade.sources_prioritized || '(non enregistrees)';

  const systemPrompt = `Tu es un trader Bitcoin expert. Un trade vient de se fermer. Analyse-le honnetement et brievement pour en tirer une lecon exploitable. Ton but est d'ameliorer les decisions futures. Sois concret et specifique, pas generique.

Retourne UNIQUEMENT ce JSON valide, sans markdown, sans backticks :
{
  "what_was_correct": "ce qui etait juste dans l'analyse initiale (max 150 car)",
  "what_was_missed": "ce qui a ete sous-estime ou ignore (max 150 car)",
  "source_overweighted": "source qui a eu trop de poids (nom court) ou null",
  "source_underweighted": "source qui aurait du peser plus (nom court) ou null",
  "lesson": "leçon actionnable d'une phrase pour les prochains trades (max 120 car)"
}`;

  const userMessage = `Trade ferme :
- Direction: ${trade.direction} x${trade.leverage}
- Entry: $${trade.entry_price}
- Stop-loss: $${trade.stop_loss}
- Take-profit: $${trade.take_profit_1}
- Close price: $${closePrice}
- Close reason: ${reason}
- P&L: $${typeof pnlUsd === 'number' ? pnlUsd.toFixed(2) : pnlUsd} (${typeof pnlPct === 'number' ? pnlPct.toFixed(1) : pnlPct}%)
- Outcome: ${outcome}
- Confidence a l'ouverture: ${trade.confidence}%
- Sources prioritisees: ${sources}
- Raisonnement initial: ${trade.reasoning}

Donne ta critique en JSON strict.`;

  try {
    const content = await callClaude(systemPrompt, userMessage, { timeout: 45000 });
    const critique = extractJson(content);
    console.log(`[CRITIQUE] Lesson: ${critique.lesson}`);
    return critique;
  } catch (err) {
    console.log(`[CRITIQUE] Failed: ${err.message}`);
    return null;
  }
}

// ── V7: Daily Bias — macro analysis once per day ────────────────

const fs = require('fs');
const path = require('path');
const DAILY_BIAS_FILE = path.join(__dirname, '..', '..', 'data', 'daily_bias.json');

function loadDailyBias() {
  try {
    if (!fs.existsSync(DAILY_BIAS_FILE)) return null;
    const data = JSON.parse(fs.readFileSync(DAILY_BIAS_FILE, 'utf8'));
    // Check if it's from today (EDT = UTC-4)
    const now = new Date();
    const edtOffset = -4 * 60;
    const edtNow = new Date(now.getTime() + edtOffset * 60000);
    const biasDate = data.calculated_at ? new Date(data.calculated_at) : null;
    if (!biasDate) return null;
    const biasEdt = new Date(biasDate.getTime() + edtOffset * 60000);
    if (edtNow.toDateString() === biasEdt.toDateString()) return data;
    return null; // stale
  } catch { return null; }
}

function saveDailyBias(bias) {
  fs.writeFileSync(DAILY_BIAS_FILE, JSON.stringify(bias, null, 2));
}

async function generateDailyBias(marketData) {
  // Daily bias via Claude CLI
  const model = 'google/gemini-2.0-flash-001';

  const prompt = `Tu es un analyste macro BTC experimente. Analyse les donnees suivantes et donne ton biais directionnel pour les prochaines 24h.

## Donnees
- Prix BTC: $${marketData.price?.price || 'N/A'}
- Structure: ${marketData.price?.structure || 'N/A'}
- EMA200 Daily: $${marketData.price?.timeframes?.['1d']?.ema?.ema200 || 'N/A'}
- EMA200 Slope: ${marketData.price?.ema200Slope?.slopePct || 'N/A'}%
- ATR Daily: $${marketData.price?.atr?.current || 'N/A'} (moy 7j: $${marketData.price?.atr?.avg7d || 'N/A'})
- RSI Daily: ${marketData.price?.timeframes?.['1d']?.rsi || 'N/A'}
- Fear & Greed: ${marketData.sentiment?.fearGreed?.value || 'N/A'} (${marketData.sentiment?.fearGreed?.classification || 'N/A'})
- Funding Rate: ${marketData.openInterest?.fundingRate ?? marketData.onchain?.fundingRate ?? 'N/A'}
- Open Interest variation: ${marketData.openInterest?.dayChangePct ?? 'N/A'}%
- Volume Delta 24h: ${marketData.volumeDelta?.cumulativeDelta24h ?? 'N/A'} BTC
- Macro Event Today: ${marketData.macro?.macro_event_today ?? false}
- High Impact News: ${marketData.news?.high_impact_news ?? false}

Reponds UNIQUEMENT en JSON:
{
  "direction": "BULLISH" | "BEARISH" | "NEUTRAL",
  "confidence": 0-100,
  "reasoning": "explication courte (1-2 phrases max)"
}`;

  try {
    const content = await callClaude('', prompt, { timeout: 30000 });
    const bias = extractJson(content);
    bias.calculated_at = new Date().toISOString();
    bias.model = 'claude-sonnet-4-6';
    console.log(`[DAILY-BIAS] ${bias.direction} (${bias.confidence}%)`);
    saveDailyBias(bias);
    return bias;
  } catch (err) {
    console.log(`[DAILY-BIAS] Failed: ${err.message}`);
    return null;
  }
}

// ── V7.2: Consolidated lessons — long-term memory via Gemini Flash ──

const CONSOLIDATED_FILE = path.join(__dirname, '..', '..', 'data', 'consolidated_lessons.json');

function loadConsolidatedLessons() {
  try {
    if (!fs.existsSync(CONSOLIDATED_FILE)) return { version: 1, last_updated: null, total_trades_analyzed: 0, summary: '' };
    return JSON.parse(fs.readFileSync(CONSOLIDATED_FILE, 'utf8'));
  } catch { return { version: 1, last_updated: null, total_trades_analyzed: 0, summary: '' }; }
}

async function consolidateLessons(newCritique) {
  if (!newCritique) return;
  const existing = loadConsolidatedLessons();

  const prompt = `Tu es un assistant qui maintient un resume consolide des lecons de trading.

RESUME ACTUEL (${existing.total_trades_analyzed} trades analyses) :
${existing.summary || '(aucun — premier trade)'}

NOUVELLE CRITIQUE :
- Ce qui etait correct : ${newCritique.what_was_correct || 'N/A'}
- Ce qui a ete manque : ${newCritique.what_was_missed || 'N/A'}
- Source surevaluee : ${newCritique.source_overweighted || 'aucune'}
- Source sous-evaluee : ${newCritique.source_underweighted || 'aucune'}
- Lecon : ${newCritique.lesson || 'N/A'}

INSTRUCTIONS :
1. Fusionne cette nouvelle lecon dans le resume existant
2. Si une lecon similaire existe deja, renforce-la au lieu de dupliquer
3. Si une nouvelle lecon contredit une ancienne, garde la plus recente
4. Organise par theme (stop-loss, momentum, regime, sources, sizing)
5. Garde le resume COMPACT — max 500 mots, phrases courtes et actionnables
6. Chaque regle doit etre une instruction directe au trader (ex: "Toujours X quand Y")

Retourne UNIQUEMENT le resume consolide mis a jour, sans introduction ni explication.`;

  try {
    const summary = await callClaude('', prompt, { timeout: 30000 });

    const updated = {
      version: (existing.version || 0) + 1,
      last_updated: new Date().toISOString(),
      total_trades_analyzed: (existing.total_trades_analyzed || 0) + 1,
      summary
    };
    fs.writeFileSync(CONSOLIDATED_FILE, JSON.stringify(updated, null, 2));
    console.log(`[CONSOLIDATE] Updated (v${updated.version}, ${tokens} tokens, ${updated.total_trades_analyzed} trades)`);
  } catch (err) {
    console.log(`[CONSOLIDATE] Failed: ${err.message}`);
  }
}

module.exports = { analyzeMarket, generatePostTradeCritique, consolidateLessons, loadConsolidatedLessons, generateDailyBias, loadDailyBias, buildSystemContent, buildMarketDataJson };
