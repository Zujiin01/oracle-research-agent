const TelegramBot = require('node-telegram-bot-api');

let bot;
let pollingBot; // Separate instance for polling (commands)

function getBot() {
  if (!bot) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) {
      console.warn('[TELEGRAM] BOT_TOKEN not set — notifications disabled');
      return null;
    }
    bot = new TelegramBot(token);
  }
  return bot;
}

function getChatId() {
  return process.env.TELEGRAM_CHAT_ID;
}

function startCommandListener() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const authorizedChat = process.env.TELEGRAM_CHAT_ID;
  if (!token) return;

  pollingBot = new TelegramBot(token, { polling: true });
  console.log('[TELEGRAM] Command listener started');

  // Handle polling errors gracefully (502, network issues)
  pollingBot.on('polling_error', (err) => {
    if (err.code === 'ETELEGRAM' && err.message.includes('502')) {
      // Telegram server issue — silent, will retry automatically
      return;
    }
    console.error(`[TELEGRAM] Polling error: ${err.message}`);
  });

  // Security: only respond to authorized chat
  function isAuthorized(msg) {
    return String(msg.chat.id) === String(authorizedChat);
  }

  // /start (exact match)
  pollingBot.onText(/^\/start$/, async (msg) => {
    if (!isAuthorized(msg)) return;
    await pollingBot.sendMessage(msg.chat.id,
      `🤖 ORACLE V4 — BTC Trading Agent\n\nCommandes disponibles :\n\n` +
      `/balance — Solde Hyperliquid\n` +
      `/status — Position ouverte + dernier signal\n` +
      `/why — Explication détaillée du dernier signal\n` +
      `/skipreason — Raison du dernier SKIP + conditions retry\n` +
      `/run — Lancer une analyse maintenant\n` +
      `/edge — Performance par tranche de confiance\n` +
      `/trades — 10 derniers trades\n` +
      `/pnl — Performance totale\n` +
      `/deposit — Infos dépôt Hyperliquid\n` +
      `/withdraw [montant] — Retirer USDC\n` +
      `/help — Cette aide`
    );
  });

  // /help (exact match)
  pollingBot.onText(/^\/help$/, async (msg) => {
    if (!isAuthorized(msg)) return;
    await pollingBot.sendMessage(msg.chat.id,
      `🤖 ORACLE V7 — Commandes :\n\n` +
      `/balance — Solde Hyperliquid\n` +
      `/status — Position ouverte + dernier signal\n` +
      `/why — Explication détaillée du dernier signal\n` +
      `/skipreason — Raison du dernier SKIP + conditions retry\n` +
      `/run — Lancer une analyse maintenant\n` +
      `/close — Fermer la position (avec confirmation)\n` +
      `/edge — Performance par tranche de confiance\n` +
      `/trades — 10 derniers trades\n` +
      `/pnl — Performance totale\n` +
      `/deposit — Déposer USDC sur Hyperliquid\n` +
      `/withdraw 5 — Retirer $5 USDC de Hyperliquid`
    );
  });

  // /balance (exact match)
  pollingBot.onText(/^\/balance$/, async (msg) => {
    if (!isAuthorized(msg)) return;
    try {
      const { getUserBalance, getOpenPosition, getAddress } = require('../execution/hyperliquid');
      const bal = await getUserBalance();
      const pos = await getOpenPosition();

      let text = `💰 HYPERLIQUID\n\n`;
      text += `Adresse : ${getAddress().slice(0, 10)}...\n\n`;
      text += `💵 Valeur compte : $${bal.accountValue.toFixed(2)}\n`;
      text += `📊 Marge utilisée : $${bal.totalMarginUsed.toFixed(2)}\n`;
      text += `🏦 Retirable : $${bal.withdrawable.toFixed(2)}\n`;

      if (pos) {
        const emoji = pos.direction === 'LONG' ? '📈' : '📉';
        text += `\n${emoji} Position BTC :\n`;
        text += `  ${pos.direction} x${pos.leverage}\n`;
        text += `  Entrée : $${pos.entry_price.toLocaleString()}\n`;
        text += `  P&L : $${pos.unrealized_pnl.toFixed(2)}\n`;
        text += `  Liq : $${pos.liquidation_price.toLocaleString()}`;
      }

      await pollingBot.sendMessage(msg.chat.id, text);
    } catch (err) {
      await pollingBot.sendMessage(msg.chat.id, `❌ Erreur : ${err.message}`);
    }
  });

  // /status (exact match)
  pollingBot.onText(/^\/status$/, async (msg) => {
    if (!isAuthorized(msg)) return;
    try {
      const { getOpenTrade, getRecentAnalyses } = require('../brain/memory');
      const { getPrice } = require('../data/price');

      const price = await getPrice().catch(() => null);
      const openTrade = getOpenTrade();
      const analyses = getRecentAnalyses(1);
      const lastAnalysis = analyses[0] ? JSON.parse(analyses[0].decision) : null;

      let text = `📊 STATUS\n\n`;
      text += `BTC : $${price ? Math.round(price).toLocaleString() : '?'}\n\n`;

      if (openTrade) {
        const dir = openTrade.direction === 'LONG' ? '📈' : '📉';
        text += `Position ouverte ${dir}\n`;
        text += `  ${openTrade.direction} x${openTrade.leverage}\n`;
        text += `  Entrée : $${openTrade.entry_price}\n`;
        text += `  SL : $${openTrade.stop_loss}\n`;
        text += `  TP1 : $${openTrade.take_profit_1 || 'N/A'}\n`;
        text += `  Taille : $${openTrade.position_size_usd?.toFixed(2)}\n`;
      } else {
        text += `Aucune position ouverte\n`;
      }

      if (lastAnalysis) {
        const dir = lastAnalysis.direction || lastAnalysis.action || '?';
        text += `\nDernier signal : ${dir} (${lastAnalysis.confidence}%)\n`;
        if (lastAnalysis.market_regime) text += `Regime : ${lastAnalysis.market_regime}\n`;
        if (lastAnalysis.setup_quality_score !== undefined) text += `Setup Quality : ${lastAnalysis.setup_quality_score}/100\n`;
        text += `${analyses[0].created_at}`;
      }

      await pollingBot.sendMessage(msg.chat.id, text);
    } catch (err) {
      await pollingBot.sendMessage(msg.chat.id, `❌ Erreur : ${err.message}`);
    }
  });

  // /run (exact match)
  pollingBot.onText(/^\/run$/, async (msg) => {
    if (!isAuthorized(msg)) return;
    await pollingBot.sendMessage(msg.chat.id, `⏳ Analyse en cours...`);
    try {
      const { runAgent } = require('../agent');
      await runAgent();
      await pollingBot.sendMessage(msg.chat.id, `✅ Analyse terminée — check le signal ci-dessus`);
    } catch (err) {
      await pollingBot.sendMessage(msg.chat.id, `❌ Erreur : ${err.message}`);
    }
  });

  // /deposit (exact match)
  pollingBot.onText(/^\/deposit$/, async (msg) => {
    if (!isAuthorized(msg)) return;
    try {
      const { getAddress } = require('../execution/hyperliquid');
      const addr = getAddress();
      await pollingBot.sendMessage(msg.chat.id,
        `💰 DÉPÔT HYPERLIQUID\n\n` +
        `Envoie du USDC (réseau Arbitrum) à :\n\n` +
        `${addr}\n\n` +
        `Depuis Kraken :\n` +
        `1. Retrait USDC\n` +
        `2. Réseau : Arbitrum One\n` +
        `3. Adresse ci-dessus\n\n` +
        `⚠️ UNIQUEMENT réseau Arbitrum !`
      );
    } catch (err) {
      await pollingBot.sendMessage(msg.chat.id, `❌ Erreur : ${err.message}`);
    }
  });

  // /withdraw [amount]
  pollingBot.onText(/^\/withdraw(?:\s+(\d+\.?\d*))?$/, async (msg, match) => {
    if (!isAuthorized(msg)) return;
    const amount = match[1] ? parseFloat(match[1]) : null;
    if (!amount || amount <= 0) {
      await pollingBot.sendMessage(msg.chat.id, `Usage : /withdraw 5\n(montant en USDC à retirer de Hyperliquid)`);
      return;
    }
    await pollingBot.sendMessage(msg.chat.id, `⏳ Retrait de $${amount} USDC de Hyperliquid...`);
    try {
      const { withdraw } = require('../execution/hyperliquid');
      await withdraw(amount);
      await pollingBot.sendMessage(msg.chat.id, `✅ Retiré $${amount} USDC de Hyperliquid → ton wallet Arbitrum`);
    } catch (err) {
      await pollingBot.sendMessage(msg.chat.id, `❌ Retrait échoué : ${err.message}`);
    }
  });

  // /trades (exact match)
  pollingBot.onText(/^\/trades$/, async (msg) => {
    if (!isAuthorized(msg)) return;
    try {
      const { getRecentTrades } = require('../brain/memory');
      const trades = getRecentTrades(10);

      if (!trades.length) {
        await pollingBot.sendMessage(msg.chat.id, `📋 Aucun trade encore`);
        return;
      }

      let text = `📋 DERNIERS TRADES\n\n`;
      trades.forEach((t) => {
        const dir = t.direction === 'LONG' ? '📈' : '📉';
        const date = new Date(t.created_at).toLocaleDateString('fr-CA');
        const pnl = t.status === 'closed' ? `$${(t.pnl_usd || 0).toFixed(2)}` : '⏳ ouvert';
        text += `${dir} ${t.direction} x${t.leverage} — ${date}\n`;
        text += `   Entrée: $${t.entry_price} → ${pnl}\n\n`;
      });

      await pollingBot.sendMessage(msg.chat.id, text);
    } catch (err) {
      await pollingBot.sendMessage(msg.chat.id, `❌ Erreur : ${err.message}`);
    }
  });

  // /edge (exact match)
  pollingBot.onText(/^\/edge$/, async (msg) => {
    if (!isAuthorized(msg)) return;
    try {
      const { getEdgeStats } = require('../brain/memory');
      const stats = getEdgeStats();

      let text = `📊 EDGE PAR CONFIANCE\n\n`;
      text += `Tranche  | Trades | WR    | R:R  | P&L\n`;
      text += `─────────┼────────┼───────┼──────┼──────\n`;
      stats.forEach(s => {
        text += `${s.label.padEnd(9)}| ${String(s.total).padEnd(7)}| ${String(s.winRate + '%').padEnd(6)}| ${String(s.avgRR).padEnd(5)}| $${s.totalPnl}\n`;
      });

      const total = stats.reduce((sum, s) => sum + s.total, 0);
      if (total === 0) {
        text += `\nAucun trade fermé encore.`;
      }

      await pollingBot.sendMessage(msg.chat.id, text);
    } catch (err) {
      await pollingBot.sendMessage(msg.chat.id, `❌ Erreur : ${err.message}`);
    }
  });

  // /skipreason (exact match) — dernier skip + conditions retry
  pollingBot.onText(/^\/skipreason$/, async (msg) => {
    if (!isAuthorized(msg)) return;
    try {
      const { loadSkipState } = require('../execution/retryState');
      const { getRecentAnalyses } = require('../brain/memory');
      const skip = loadSkipState();
      const analyses = getRecentAnalyses(1);
      const last = analyses[0] ? JSON.parse(analyses[0].decision) : null;

      let text = `⏸ DERNIER SKIP\n\n`;
      if (!last) {
        text += `Aucune analyse enregistree.`;
      } else {
        text += `Direction : ${last.direction || last.action || '?'}\n`;
        text += `Confiance : ${last.confidence || 0}%\n`;
        if (last.market_regime) text += `Regime : ${last.market_regime}\n`;
        if (last.setup_quality_score !== undefined) text += `Setup Quality : ${last.setup_quality_score}/100\n`;
        if (last.skip_reason) text += `\nRaison : ${last.skip_reason}\n`;
        else if (last.reasoning) text += `\nReasoning : ${last.reasoning}\n`;
      }

      if (skip) {
        const ageH = ((Date.now() - skip.timestamp) / 3600000).toFixed(1);
        text += `\n─────────────\n`;
        text += `🔄 RETRY EN ATTENTE (${ageH}h)\n`;
        text += `Prix skip : $${skip.price}\n`;
        text += `ATR : ${skip.atr_current?.toFixed(0) || '?'} (7j avg ${skip.atr_7d_avg?.toFixed(0) || '?'})\n`;
        text += `\nConditions pour relance (une seule suffit) :\n`;
        text += `• Confiance ≥ 60% ${skip.confidence >= 60 ? '✅' : '❌'} (${skip.confidence}%)\n`;
        const atrOk = skip.atr_current && skip.atr_7d_avg && skip.atr_current > skip.atr_7d_avg * 1.2;
        text += `• ATR > 1.2x moyenne 7j ${atrOk ? '✅' : '❌'}\n`;
        text += `• Delta divergence ${skip.volume_delta_divergence ? '✅' : '❌'}\n`;
        text += `• Prix bouge > 0.8% (verifie au moment du retry)\n`;
      } else {
        text += `\n✅ Aucun retry en attente`;
      }

      await pollingBot.sendMessage(msg.chat.id, text);
    } catch (err) {
      await pollingBot.sendMessage(msg.chat.id, `❌ Erreur : ${err.message}`);
    }
  });

  // /why (exact match) — explication detaillee du dernier signal
  pollingBot.onText(/^\/why$/, async (msg) => {
    if (!isAuthorized(msg)) return;
    try {
      const { getRecentAnalyses } = require('../brain/memory');
      const analyses = getRecentAnalyses(1);
      if (!analyses[0]) {
        await pollingBot.sendMessage(msg.chat.id, `Aucune analyse enregistree.`);
        return;
      }
      const decision = JSON.parse(analyses[0].decision);
      const when = new Date(analyses[0].created_at.endsWith('Z') ? analyses[0].created_at : analyses[0].created_at + 'Z')
        .toLocaleString('fr-CA', { timeZone: 'America/Toronto' });

      let text = `🧠 DERNIER SIGNAL — ${when}\n\n`;
      text += `Direction : ${decision.direction || decision.action || '?'}\n`;
      text += `Confiance : ${decision.confidence}%\n`;
      if (decision.market_regime) text += `Regime : ${decision.market_regime}\n`;
      if (decision.setup_quality_score !== undefined) text += `Setup Quality : ${decision.setup_quality_score}/100\n`;
      if (decision.ema200_slope_pct !== undefined) text += `EMA200 slope : ${decision.ema200_slope_pct}%\n`;
      if (decision.rr_ratio) text += `R:R propose : ${decision.rr_ratio}\n`;

      if (decision.direction && decision.direction !== 'SKIP') {
        text += `\nEntree : $${decision.entry_price}\n`;
        text += `SL : $${decision.stop_loss}\n`;
        text += `TP1 : $${decision.take_profit_1}\n`;
        if (decision.leverage) text += `Levier : x${decision.leverage}\n`;
      }

      text += `\nReasoning :\n${decision.reasoning || '—'}\n`;

      if (decision.sources_prioritisees?.length) {
        text += `\n✅ Sources prioritaires :\n`;
        decision.sources_prioritisees.forEach(s => { text += `  • ${s}\n`; });
      }
      if (decision.sources_ignorees?.length) {
        text += `\n⏬ Sources ignorees :\n`;
        decision.sources_ignorees.forEach(s => {
          const src = typeof s === 'string' ? s : (s.source + (s.raison ? ' — ' + s.raison : ''));
          text += `  • ${src}\n`;
        });
      }
      if (decision.risk_factors?.length) {
        text += `\n⚠️ Risques :\n`;
        decision.risk_factors.forEach(r => { text += `  • ${r}\n`; });
      }
      if (decision.invalidation) {
        text += `\n❌ Invalidation : ${decision.invalidation}\n`;
      }
      if (decision.skip_reason) {
        text += `\n⏸ Raison SKIP : ${decision.skip_reason}\n`;
      }

      await pollingBot.sendMessage(msg.chat.id, text);
    } catch (err) {
      await pollingBot.sendMessage(msg.chat.id, `❌ Erreur : ${err.message}`);
    }
  });

  // /pnl (exact match)
  pollingBot.onText(/^\/pnl$/, async (msg) => {
    if (!isAuthorized(msg)) return;
    try {
      const { getTotalPnl, getRecentTrades } = require('../brain/memory');
      const pnl = getTotalPnl();
      const trades = getRecentTrades(100);
      const closed = trades.filter(t => t.status === 'closed');
      const wins = closed.filter(t => t.pnl_usd > 0).length;
      const winRate = closed.length > 0 ? (wins / closed.length * 100).toFixed(1) : 0;

      let text = `📈 PERFORMANCE\n\n`;
      text += `P&L Total : $${pnl.toFixed(2)} ${pnl >= 0 ? '✅' : '🔴'}\n`;
      text += `Trades fermés : ${closed.length}\n`;
      text += `Win Rate : ${winRate}%\n`;
      text += `Wins : ${wins} | Losses : ${closed.length - wins}`;

      await pollingBot.sendMessage(msg.chat.id, text);
    } catch (err) {
      await pollingBot.sendMessage(msg.chat.id, `❌ Erreur : ${err.message}`);
    }
  });

  // /close — Manual close with double confirmation
  let pendingClose = null; // { chatId, timestamp, preview }

  pollingBot.onText(/^\/close$/, async (msg) => {
    if (!isAuthorized(msg)) return;
    try {
      const { getOpenPosition, getBTCPrice, cancelAllTriggerOrders } = require('../execution/hyperliquid');
      const { getOpenTrade, getCostStats } = require('../brain/memory');

      const position = await getOpenPosition();
      const dbTrade = getOpenTrade();

      if (!position && !dbTrade) {
        await pollingBot.sendMessage(msg.chat.id, `⚠️ Aucune position ouverte a fermer.`);
        return;
      }

      const currentPrice = await getBTCPrice();
      const entry = dbTrade?.entry_price || position?.entry_price || 0;
      const direction = dbTrade?.direction || position?.direction || '?';
      const sizeBtc = position?.size_btc || 0;
      const leverage = dbTrade?.leverage || 1;
      const sizeUsd = dbTrade?.position_size_usd || (sizeBtc * currentPrice);

      // Calculate unrealized P&L
      const isLong = direction === 'LONG';
      const priceDiff = isLong ? (currentPrice - entry) : (entry - currentPrice);
      const pnlPct = entry > 0 ? (priceDiff / entry) * 100 : 0;
      const pnlUsd = (pnlPct / 100) * sizeUsd * leverage;

      // Estimate close fee (~0.03% of notional)
      const estimatedFee = sizeBtc * currentPrice * 0.00035;

      // Get LLM cost for this trade
      const costs = getCostStats();
      const tradeLlmCost = costs.per_trade?.find(t => t.id === dbTrade?.id)?.llm_cost || 0.03;

      const totalCost = estimatedFee + tradeLlmCost;
      const netProfit = pnlUsd - totalCost;
      const netSign = netProfit >= 0 ? '+' : '';
      const netEmoji = netProfit >= 0 ? '✅' : '🔴';

      pendingClose = { chatId: msg.chat.id, timestamp: Date.now() };

      let preview = `🔒 CONFIRMATION FERMETURE\n\n`;
      preview += `Direction : ${direction}\n`;
      preview += `Entree : $${entry.toFixed(2)}\n`;
      preview += `Prix actuel : $${currentPrice.toFixed(2)}\n`;
      preview += `Taille : ${sizeBtc} BTC\n\n`;
      preview += `📊 P&L brut : ${pnlUsd >= 0 ? '+' : ''}$${pnlUsd.toFixed(4)} (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%)\n`;
      preview += `💸 Frais fermeture : -$${estimatedFee.toFixed(4)}\n`;
      preview += `🤖 Cout LLM : -$${tradeLlmCost.toFixed(4)}\n`;
      preview += `━━━━━━━━━━━━━━━━━━\n`;
      preview += `${netEmoji} PROFIT NET : ${netSign}$${netProfit.toFixed(4)}\n\n`;
      preview += `⚠️ Tape /confirmclose pour fermer maintenant.\n`;
      preview += `(Expire dans 60 secondes)`;

      await pollingBot.sendMessage(msg.chat.id, preview);
    } catch (err) {
      await pollingBot.sendMessage(msg.chat.id, `❌ Erreur : ${err.message}`);
    }
  });

  pollingBot.onText(/^\/confirmclose$/, async (msg) => {
    if (!isAuthorized(msg)) return;
    try {
      if (!pendingClose || (Date.now() - pendingClose.timestamp) > 60000) {
        await pollingBot.sendMessage(msg.chat.id, `⚠️ Aucune fermeture en attente ou delai expire.\nTape /close pour recommencer.`);
        pendingClose = null;
        return;
      }
      pendingClose = null;

      const { closePosition, cancelAllTriggerOrders, getOpenPosition, getBTCPrice } = require('../execution/hyperliquid');
      const { getOpenTrade, closeTrade, getCostStats } = require('../brain/memory');
      const { stopLoop } = require('../execution/trailingManager');

      await pollingBot.sendMessage(msg.chat.id, `⏳ Fermeture en cours...`);

      // Cancel all triggers (SL/TP)
      await cancelAllTriggerOrders();

      // Get final price before close
      const priceBefore = await getBTCPrice();

      // Close position
      const result = await closePosition();

      // Stop trailing
      stopLoop();

      // Update DB
      const dbTrade = getOpenTrade();
      if (dbTrade) {
        const entry = dbTrade.entry_price;
        const isLong = dbTrade.direction === 'LONG';
        const priceDiff = isLong ? (priceBefore - entry) : (entry - priceBefore);
        const pnlPct = entry > 0 ? (priceDiff / entry) * 100 : 0;
        const leverage = dbTrade.leverage || 1;
        const pnlUsd = (pnlPct / 100) * (dbTrade.position_size_usd || 0) * leverage;

        closeTrade(dbTrade.id, priceBefore, pnlUsd, pnlPct, 0, 'manual_close');
      }

      // Final notification
      const costs = getCostStats();
      await pollingBot.sendMessage(msg.chat.id,
        `✅ POSITION FERMEE MANUELLEMENT\n\n` +
        `Prix de sortie : $${priceBefore.toFixed(2)}\n` +
        `Profit net total : ${costs.net_profit >= 0 ? '+' : ''}$${costs.net_profit.toFixed(4)}`
      );
    } catch (err) {
      await pollingBot.sendMessage(msg.chat.id, `❌ Erreur fermeture : ${err.message}`);
    }
  });

  // Catch-all for unknown commands
  pollingBot.onText(/^\/[a-zA-Z]+/, async (msg) => {
    if (String(msg.chat.id) !== String(authorizedChat)) return;
    const cmd = msg.text.split(' ')[0];
    const known = ['/start', '/help', '/balance', '/status', '/run', '/deposit', '/withdraw', '/trades', '/edge', '/skipreason', '/why', '/pnl', '/close', '/confirmclose'];
    if (!known.includes(cmd)) {
      await pollingBot.sendMessage(msg.chat.id, `❓ Commande inconnue : ${cmd}\nTape /help pour la liste des commandes.`);
    }
  });

  return pollingBot;
}

async function sendSignal(decision, balance, totalPnl) {
  const b = getBot();
  const chatId = getChatId();
  if (!b || !chatId) return null;

  const dirEmoji = decision.direction === 'LONG' ? '📈' : decision.direction === 'SHORT' ? '📉' : '⏸';
  const now = new Date().toLocaleString('fr-CA', { timeZone: 'America/Toronto' });

  let msg = `🤖 BTC SIGNAL — ${now}\n\n`;
  msg += `Direction : ${decision.direction} ${dirEmoji}\n`;

  if (decision.direction !== 'SKIP') {
    const slPct = Math.abs((decision.stop_loss - decision.entry_price) / decision.entry_price * 100).toFixed(2);
    const tp1Pct = decision.take_profit_1
      ? Math.abs((decision.take_profit_1 - decision.entry_price) / decision.entry_price * 100).toFixed(2)
      : '0';

    msg += `Levier : x${decision.leverage}\n`;
    msg += `Entrée : $${decision.entry_price.toLocaleString()}\n`;
    msg += `Stop-Loss : $${decision.stop_loss.toLocaleString()} (-${slPct}%)\n`;

    if (decision.take_profit_1) {
      msg += `TP1 : $${decision.take_profit_1.toLocaleString()} (+${tp1Pct}%)\n`;
    }
    if (decision.take_profit_2) {
      const tp2Pct = Math.abs((decision.take_profit_2 - decision.entry_price) / decision.entry_price * 100).toFixed(2);
      msg += `TP2 : $${decision.take_profit_2.toLocaleString()} (+${tp2Pct}%)\n`;
    }

    msg += `Taille : $${decision.position_size_usd?.toFixed(2) || '?'} (${decision.position_size_pct}%)\n`;
  }

  msg += `\n📊 Analyse :\n${decision.reasoning}\n`;

  if (decision.risk_factors?.length) {
    msg += `\n⚠️ Risques : ${decision.risk_factors.join(', ')}\n`;
  }
  if (decision.invalidation) {
    msg += `❌ Invalidation : ${decision.invalidation}\n`;
  }

  msg += `\nConfiance : ${decision.confidence}%\n`;

  // V4 enriched fields
  if (decision.market_regime) msg += `Regime : ${decision.market_regime}\n`;
  if (decision.setup_quality_score !== undefined) msg += `Setup Quality : ${decision.setup_quality_score}/100\n`;
  if (decision.skip_reason) msg += `Raison SKIP : ${decision.skip_reason}\n`;
  if (decision.sources_prioritisees?.length) msg += `Sources : ${decision.sources_prioritisees.join(', ')}\n`;

  msg += `─────────────────\n`;
  msg += `💰 Capital : $${balance?.toFixed(2) || '?'} USDC\n`;
  msg += `📈 P&L total : $${totalPnl?.toFixed(2) || '0.00'}`;

  return await b.sendMessage(chatId, msg);
}

async function sendAlert(message) {
  const b = getBot();
  const chatId = getChatId();
  if (!b || !chatId) return;
  await b.sendMessage(chatId, `⚠️ TRADING AGENT\n\n${message}`);
}

async function sendError(error) {
  const b = getBot();
  const chatId = getChatId();
  if (!b || !chatId) return;
  await b.sendMessage(chatId, `🚨 ERREUR AGENT\n\n${error}`);
}

// V6: Prediction notification
async function sendPrediction(prediction, currentPrice, regime) {
  const b = getBot();
  const chatId = getChatId();
  if (!b || !chatId || !prediction) return;
  const dirEmoji = prediction.direction === 'UP' ? '🔼' : prediction.direction === 'DOWN' ? '🔽' : '➡️';
  const target = prediction.target_price ? '$' + Math.round(prediction.target_price).toLocaleString() : '?';
  const priceDiff = prediction.target_price && currentPrice
    ? ((prediction.target_price - currentPrice) / currentPrice * 100).toFixed(2)
    : null;
  let msg = `${dirEmoji} PREDICTION — ${prediction.direction}\n\n`;
  msg += `Prix actuel : $${currentPrice ? Math.round(currentPrice).toLocaleString() : '?'}\n`;
  msg += `Target : ${target}`;
  if (priceDiff) msg += ` (${priceDiff > 0 ? '+' : ''}${priceDiff}%)`;
  msg += `\n`;
  msg += `Horizon : ${prediction.time_window_hours}h\n`;
  msg += `Confiance : ${prediction.confidence}%\n`;
  if (regime) msg += `Regime : ${regime}`;
  await b.sendMessage(chatId, msg);
}

// V6 Item 11: Self-critique notification after trade close
async function sendCritique(tradeId, critique) {
  const b = getBot();
  const chatId = getChatId();
  if (!b || !chatId || !critique) return;
  let msg = `🧠 CRITIQUE POST-TRADE #${tradeId}\n\n`;
  if (critique.lesson) msg += `📚 Leçon : ${critique.lesson}\n\n`;
  if (critique.what_was_correct) msg += `✅ Correct : ${critique.what_was_correct}\n`;
  if (critique.what_was_missed) msg += `❌ Manqué : ${critique.what_was_missed}\n`;
  if (critique.source_overweighted) msg += `⬇️ Trop de poids : ${critique.source_overweighted}\n`;
  if (critique.source_underweighted) msg += `⬆️ Sous-estimé : ${critique.source_underweighted}\n`;
  await b.sendMessage(chatId, msg);
}

// V6 Item 11: Squeeze alert (informatif — pas bloquant)
// Hybrid Macro Mode \u2014 notify when entering a macro event window (any state change)
async function sendMacroAlert(window) {
  const b = getBot();
  const chatId = getChatId();
  if (!b || !chatId || !window || !window.event) return;
  const ev = window.event;
  let icon = '\u26a1';
  let title = '';
  let detail = '';
  if (window.state === 'PRE_EVENT_FREEZE') {
    icon = '\u23f8';
    title = `MACRO PRE-EVENT FREEZE`;
    detail = `Publication dans ${window.minutesUntil}min \u2014 trades suspendus (zone de risque)`;
  } else if (window.state === 'DEAD_ZONE') {
    icon = '\ud83d\udca5';
    title = `MACRO DEAD ZONE`;
    detail = `Publication il y a ${window.minutesAgo}min \u2014 wick violent, trades suspendus`;
  } else if (window.state === 'POST_EVENT_TRADE') {
    icon = '\ud83c\udfaf';
    title = `MACRO POST-EVENT \u2014 MODE ${window.setupType}`;
    detail = `Publication il y a ${window.minutesAgo}min \u2014 Oracle analyse la reaction`;
  } else {
    return;
  }
  let msg = `${icon} ${title}\n\n`;
  msg += `Event : ${ev.title} (${ev.country})\n`;
  msg += `Forecast : ${ev.forecast || 'n/a'}\n`;
  msg += `Previous : ${ev.previous || 'n/a'}\n\n`;
  msg += detail;
  try { await b.sendMessage(chatId, msg); } catch (err) { console.log(`[TELEGRAM] sendMacroAlert failed: ${err.message}`); }
}

async function sendSqueezeAlert(squeeze) {
  const b = getBot();
  const chatId = getChatId();
  if (!b || !chatId || !squeeze?.detected) return;
  const msg = `⚡ VOLATILITY SQUEEZE — ${squeeze.intensity}\n\n` +
    `BB Width : ${squeeze.bb_width_current} (${(squeeze.ratio * 100).toFixed(0)}% de la moy 20d)\n` +
    `Un breakout est probable dans les prochaines heures. Direction non confirmée.`;
  await b.sendMessage(chatId, msg);
}

function stopCommandListener() {
  if (pollingBot) {
    pollingBot.stopPolling();
    pollingBot = null;
  }
}

async function sendCloseNotification(result) {
  const b = getBot();
  const chatId = getChatId();
  if (!b || !chatId) return;

  const trade = result.trade;
  const dir = trade.direction === 'LONG' ? '📈' : '📉';
  const pnlEmoji = result.pnlUsd >= 0 ? '✅' : '🔴';
  const now = new Date().toLocaleString('fr-CA', { timeZone: 'America/Toronto' });

  const reasons = {
    stop_loss: 'Stop-Loss touché',
    take_profit: 'Take-Profit atteint',
    max_duration: `Durée max dépassée (${result.durationH || '?'}h)`,
    max_duration_extended: `Durée max étendue dépassée (${result.durationH || '?'}h — past TP1)`,
    early_close_losing: `Fermeture anticipée — position perdante (${result.durationH || '?'}h)`,
    tp_safety_net: `TP safety net — prix past TP1 mais pas d'ordre TP sur l'exchange`,
    sl_or_tp_hit: 'SL ou TP touché (fermé par exchange)'
  };

  let msg = `🔔 TRADE FERMÉ — ${now}\n\n`;
  msg += `${dir} ${trade.direction} x${trade.leverage}\n`;
  msg += `Entrée : $${trade.entry_price.toLocaleString()}\n`;
  msg += `Sortie : $${result.closePrice.toLocaleString()}\n`;
  msg += `\n${pnlEmoji} P&L net : $${result.pnlUsd.toFixed(2)} (${result.pnlPct.toFixed(1)}%)\n`;
  if (result.totalFees) msg += `Frais : $${result.totalFees.toFixed(4)}\n`;
  msg += `Raison : ${reasons[result.reason] || result.reason}\n`;

  await b.sendMessage(chatId, msg);
}

async function sendRetryNotification(reasons) {
  const b = getBot();
  const chatId = getChatId();
  if (!b || !chatId) return null;

  const now = new Date().toLocaleString('fr-CA', { timeZone: 'America/Toronto' });
  let msg = `🔄 RETRY AUTOMATIQUE — ${now}\n\n`;
  msg += `Le run precedent etait SKIP.\n`;
  msg += `Conditions remplies :\n`;
  reasons.forEach(r => { msg += `  • ${r}\n`; });
  msg += `\nNouvelle analyse en cours...`;

  return await b.sendMessage(chatId, msg);
}

// Short notification sent for every run outcome that is NOT a full signal
// (retry cancelled, HOLD, untracked, kill switch, errors). Ensures visibility.
async function sendRunNotification(runResult) {
  const b = getBot();
  const chatId = getChatId();
  if (!b || !chatId) return null;

  const now = new Date().toLocaleString('fr-CA', { timeZone: 'America/Toronto' });
  const icons = {
    RETRY_CANCELLED: '⏭️',
    HOLD: '⏳',
    UNTRACKED: '❓',
    KILL_SWITCH: '🛑',
    LOCK_BUSY: '🔒',
    DATA_STALE: '⚠️',
    NO_BALANCE: '💸',
    ERROR: '🚨'
  };
  const labels = {
    RETRY_CANCELLED: 'Retry annule',
    HOLD: 'Position en cours (HOLD)',
    UNTRACKED: 'Position non trackee',
    KILL_SWITCH: 'Kill switch actif',
    LOCK_BUSY: 'Lock occupe',
    DATA_STALE: 'Donnees insuffisantes',
    NO_BALANCE: 'Balance insuffisante',
    ERROR: 'Erreur fatale'
  };
  const icon = icons[runResult.result] || 'ℹ️';
  const label = labels[runResult.result] || runResult.result;
  const typeLabel = runResult.type === 'retry' ? 'RETRY' : 'RUN';

  let msg = `${icon} ${typeLabel} — ${now}\n\n`;
  msg += `Resultat : ${label}\n`;
  if (runResult.detail) msg += `Detail : ${runResult.detail}\n`;
  if (runResult.conditionsChecked && runResult.conditionsMet !== undefined) {
    msg += `Conditions : ${runResult.conditionsMet.length}/${runResult.conditionsChecked.length} remplies\n`;
  }

  return await b.sendMessage(chatId, msg);
}

module.exports = { sendSignal, sendAlert, sendError, sendCloseNotification, sendRetryNotification, sendRunNotification, sendCritique, sendSqueezeAlert, sendPrediction, sendMacroAlert, startCommandListener, stopCommandListener };
