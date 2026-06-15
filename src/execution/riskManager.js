function validateTrade(decision, balanceUsd, marketData) {
  const errors = [];

  // Skip trades need no validation
  if (decision.direction === 'SKIP') {
    return { valid: true, errors: [], adjusted: decision };
  }

  const adjusted = { ...decision };
  const isLong = adjusted.direction === 'LONG';

  // ── Pre-Move Capture — Paramètres fixes ──
  const HL_TAKER_FEE = 0.00035;          // 0.035% par côté
  const MIN_POSITION_USD = 60;

  // ── Profils de risk par setup ──
  // Normal (A/B/C) : x3, SL net -$1, TP net +$2 → SL serré 0.40%, R:R 2:1
  // CPIUSD (macro post-event) : x2, SL net -$2, TP net +$4 → SL large 1.36%, R:R 2:1
  //   Rationale : volatilité post-macro 2-4x normale, SL serré = wick guarantee
  const isCpiEvent = adjusted.setup_type === 'CPIUSD';
  const paperLeverage = parseInt(process.env.PAPER_LEVERAGE || 0);
  const FIXED_LEVERAGE = isCpiEvent ? 2 : (paperLeverage > 0 ? paperLeverage : 3);
  // SL/TP en $ nets — scalés selon le levier
  // x3 1D : SL -$3.00, TP +$6.00 (range ~1% SL / ~2% TP) — mouvements journaliers 3-7%
  // x10 5m : SL -$2.00, TP +$4.00 (range ~0.30% SL / ~0.60% TP)
  const NET_SL_USD = isCpiEvent ? 2.00 : (FIXED_LEVERAGE >= 10 ? 2.00 : 3.00);
  const NET_TP_USD = isCpiEvent ? 4.00 : (FIXED_LEVERAGE >= 10 ? 4.00 : 6.00);

  const currentPrice = marketData?.price?.price;

  // 1. Check minimum balance
  if (balanceUsd < 5) {
    return { valid: false, errors: [`Balance too low: $${balanceUsd.toFixed(2)} (need min $5)`], adjusted };
  }

  // 2. Pas de seuil de confidence — ORACLE V3 quantique : on execute la branche
  //    dominante de la distribution, meme si plate (52/48). La taille de position
  //    est fixe au minimum, donc le risque par trade est bornee independamment
  //    de la confidence. Les 3 SKIPs autorises sont mecaniques (position ouverte,
  //    macro <2h, drift >0.2%) et geres en amont dans agent.js.

  // 3. Force fixed leverage
  adjusted.leverage = FIXED_LEVERAGE;

  // 4. Force minimum position pour maximiser la distance SL
  //    Plus le notional est petit, plus le % SL est large (mieux)
  adjusted.position_size_usd = MIN_POSITION_USD;
  adjusted.position_size_pct = Math.max(1, Math.round((MIN_POSITION_USD / balanceUsd) * 100));

  if (adjusted.position_size_usd > balanceUsd) {
    return { valid: false, errors: [`Balance $${balanceUsd.toFixed(2)} insufficient for min position $${MIN_POSITION_USD}`], adjusted };
  }

  // 5. Calculer notional et fees
  const notional = adjusted.position_size_usd * adjusted.leverage;
  const feesRoundTrip = notional * HL_TAKER_FEE * 2;

  // 6. Calculer SL/TP depuis les cibles nettes en dollars
  //    SL: net_loss = gross_loss + fees → gross_loss = NET_SL - fees
  //    TP: net_gain = gross_gain - fees → gross_gain = NET_TP + fees
  const grossSlUsd = NET_SL_USD - feesRoundTrip;
  const grossTpUsd = NET_TP_USD + feesRoundTrip;

  if (grossSlUsd <= 0) {
    return { valid: false, errors: [`Fees $${feesRoundTrip.toFixed(3)} >= SL target $${NET_SL_USD} — impossible`], adjusted };
  }

  const slDistancePct = grossSlUsd / notional;    // en ratio (ex: 0.00049)
  const tpDistancePct = grossTpUsd / notional;    // en ratio (ex: 0.00308)

  const slPriceDistance = adjusted.entry_price * slDistancePct;
  const tpPriceDistance = adjusted.entry_price * tpDistancePct;

  // Appliquer SL/TP — override les valeurs LLM
  if (isLong) {
    adjusted.stop_loss = Math.round(adjusted.entry_price - slPriceDistance);
    adjusted.take_profit_1 = Math.round(adjusted.entry_price + tpPriceDistance);
  } else {
    adjusted.stop_loss = Math.round(adjusted.entry_price + slPriceDistance);
    adjusted.take_profit_1 = Math.round(adjusted.entry_price - tpPriceDistance);
  }

  // No TP2 — single TP closes 100%
  adjusted.take_profit_2 = null;

  const finalSlDistance = Math.abs(adjusted.entry_price - adjusted.stop_loss);
  const finalTpDistance = Math.abs(adjusted.take_profit_1 - adjusted.entry_price);
  const finalRR = finalSlDistance > 0 ? finalTpDistance / finalSlDistance : 0;

  adjusted.real_rr = parseFloat(finalRR.toFixed(2));

  const profileLabel = isCpiEvent ? 'CPIUSD (macro-event)' : 'Pre-Move Capture';
  errors.push(`${profileLabel}: position $${adjusted.position_size_usd}, x${adjusted.leverage}, notional $${notional.toFixed(0)}`);
  errors.push(`Fees round-trip: $${feesRoundTrip.toFixed(3)}`);
  errors.push(`SL: $${adjusted.stop_loss} (${(slDistancePct * 100).toFixed(3)}%, net loss $${NET_SL_USD})`);
  errors.push(`TP: $${adjusted.take_profit_1} (${(tpDistancePct * 100).toFixed(3)}%, net gain $${NET_TP_USD})`);
  errors.push(`R:R net: ${(NET_TP_USD / NET_SL_USD).toFixed(1)}:1 (price R:R: ${finalRR.toFixed(2)}:1)`);

  // 7. Impact du funding rate sur la profitabilite
  const fundingRate = parseFloat(marketData?.openInterest?.fundingRate ?? 'NaN');
  if (!isNaN(fundingRate) && fundingRate !== 0) {
    const maxDurationHours = 24;
    const periods = maxDurationHours / 8;
    const payerIsLong = fundingRate > 0;
    const isCost = (isLong && payerIsLong) || (!isLong && !payerIsLong);
    if (isCost) {
      const fundingCostUsd = notional * Math.abs(fundingRate) * periods;
      const fundingCostPctOfTarget = NET_TP_USD > 0 ? (fundingCostUsd / NET_TP_USD) * 100 : 0;
      adjusted.funding_cost_usd = parseFloat(fundingCostUsd.toFixed(2));
      adjusted.funding_cost_pct_of_target = parseFloat(fundingCostPctOfTarget.toFixed(1));
      if (fundingCostPctOfTarget > 15) {
        return { valid: false, errors: [`Funding cost $${fundingCostUsd.toFixed(2)} (${fundingCostPctOfTarget.toFixed(1)}% du profit cible) > 15% — rejet`], adjusted };
      }
      if (fundingCostPctOfTarget > 10) {
        errors.push(`WARNING: Funding cost $${fundingCostUsd.toFixed(2)} (${fundingCostPctOfTarget.toFixed(1)}% du profit cible)`);
      }
    }
  }

  // 8. Price invalidation 0.2%
  if (currentPrice && adjusted.entry_price) {
    const priceDrift = Math.abs(currentPrice - adjusted.entry_price) / adjusted.entry_price;
    if (priceDrift > 0.002) {
      return { valid: false, errors: [`Price invalidation: current $${currentPrice.toFixed(0)} drifted ${(priceDrift * 100).toFixed(2)}% from entry $${adjusted.entry_price.toFixed(0)} (max 0.2%)`], adjusted };
    }
  }

  // 9. Liquidation safety — SL must be well below liquidation price
  const stopDistance = finalSlDistance / adjusted.entry_price;
  const liqDistance = 1 / adjusted.leverage;  // x3 → 33.3%
  const safetyMargin = liqDistance * 0.8;

  if (stopDistance >= safetyMargin) {
    // With Pre-Move Capture, this shouldn't happen (SL is tiny vs liq distance)
    // but keep as safety net
    return { valid: false, errors: [`SL distance ${(stopDistance * 100).toFixed(3)}% too close to liquidation ${(liqDistance * 100).toFixed(1)}%`], adjusted };
  }

  return {
    valid: true,
    errors,
    adjusted
  };
}

module.exports = { validateTrade };
