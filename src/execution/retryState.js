const fs = require('fs');
const path = require('path');

const SKIP_STATE_FILE = path.join(__dirname, '..', '..', 'data', 'skip_state.json');
const LLM_CALLS_FILE = path.join(__dirname, '..', '..', 'data', 'llm_calls.json');
const LLM_FAILURES_FILE = path.join(__dirname, '..', '..', 'data', 'llm_failures.json');

// ── Skip State ─────────────────────────────────────────────────────────

function saveSkipState(data) {
  const state = {
    timestamp: Date.now(),
    price: data.price,
    atr_current: data.atr_current,
    atr_7d_avg: data.atr_7d_avg,
    confidence: data.confidence || 0,
    volume_delta_divergence: data.volume_delta_divergence || false,
    reasoning: data.reasoning || ''
  };
  fs.writeFileSync(SKIP_STATE_FILE, JSON.stringify(state, null, 2));
  console.log(`[RETRY] Skip state saved (price: $${state.price}, confidence: ${state.confidence}%)`);
  return state;
}

function loadSkipState() {
  try {
    if (!fs.existsSync(SKIP_STATE_FILE)) return null;
    const raw = fs.readFileSync(SKIP_STATE_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function clearSkipState() {
  try { fs.unlinkSync(SKIP_STATE_FILE); } catch {}
}

// ── LLM Call Counter (reset quotidien a minuit EDT, hard cap 4 = 2 mains + 2 retries) ──
// Fenetre = journee calendaire America/Toronto. Reset automatique chaque nuit.

function getLlmCalls() {
  try {
    if (!fs.existsSync(LLM_CALLS_FILE)) return [];
    const raw = fs.readFileSync(LLM_CALLS_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

function recordLlmCall() {
  const calls = getLlmCalls();
  calls.push(Date.now());
  fs.writeFileSync(LLM_CALLS_FILE, JSON.stringify(calls));
}

// Retourne la date calendaire (YYYY-MM-DD) d'un timestamp dans le fuseau America/Toronto
function getTorontoDate(ts) {
  // Format fr-CA en America/Toronto -> "2026-04-05"
  return new Date(ts).toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
}

function getLlmCallCountToday() {
  const calls = getLlmCalls();
  const today = getTorontoDate(Date.now());
  const todaysCalls = calls.filter(t => getTorontoDate(t) === today);
  // Garde uniquement les appels d'aujourd'hui + hier (pour historique court, purge le reste)
  const yesterday = getTorontoDate(Date.now() - 24 * 60 * 60 * 1000);
  const keep = calls.filter(t => {
    const d = getTorontoDate(t);
    return d === today || d === yesterday;
  });
  if (keep.length !== calls.length) {
    fs.writeFileSync(LLM_CALLS_FILE, JSON.stringify(keep));
  }
  return todaysCalls.length;
}

// Alias pour retro-compat avec l'ancien nom
const getLlmCallCount24h = getLlmCallCountToday;

function canCallLlm() {
  return true;
}

// ── V6 Item 8: Consecutive LLM failures tracking ───────────────────────
function getLlmFailureState() {
  try {
    if (!fs.existsSync(LLM_FAILURES_FILE)) return { consecutive: 0, last_failure_at: null, last_error: null };
    return JSON.parse(fs.readFileSync(LLM_FAILURES_FILE, 'utf8'));
  } catch {
    return { consecutive: 0, last_failure_at: null, last_error: null };
  }
}

function recordLlmFailure(errorMsg) {
  const state = getLlmFailureState();
  state.consecutive = (state.consecutive || 0) + 1;
  state.last_failure_at = Date.now();
  state.last_error = (errorMsg || '').slice(0, 200);
  fs.writeFileSync(LLM_FAILURES_FILE, JSON.stringify(state, null, 2));
  return state.consecutive;
}

function resetLlmFailures() {
  try { fs.unlinkSync(LLM_FAILURES_FILE); } catch {}
}

function getConsecutiveLlmFailures() {
  return getLlmFailureState().consecutive || 0;
}

// ── Retry Condition Check ──────────────────────────────────────────────

async function checkRetryConditions(skipState) {
  if (!skipState) return { shouldRetry: false, reason: 'no_skip_state' };

  const ageMs = Date.now() - skipState.timestamp;
  const ageH = ageMs / 3600000;

  // Skip state too old (> 8h) — not relevant anymore
  if (ageH > 8) {
    clearSkipState();
    return { shouldRetry: false, reason: 'skip_state_expired' };
  }

  // Check conditions (any ONE triggers retry)
  const reasons = [];

  // Condition 1: Confidence was >= 60%
  if (skipState.confidence >= 60) {
    reasons.push(`confidence ${skipState.confidence}% >= 60%`);
  }

  // Condition 2: ATR elevated (current > 7d avg × 1.2)
  if (skipState.atr_current && skipState.atr_7d_avg) {
    if (skipState.atr_current > skipState.atr_7d_avg * 1.2) {
      reasons.push(`ATR eleve (${skipState.atr_current.toFixed(0)} > ${(skipState.atr_7d_avg * 1.2).toFixed(0)})`);
    }
  }

  // Condition 3: Volume delta divergence detected
  if (skipState.volume_delta_divergence) {
    reasons.push('delta divergence detectee');
  }

  // Condition 4: Price moved > 0.8% since skip
  if (skipState.price) {
    try {
      const { getBTCPrice } = require('./hyperliquid');
      const currentPrice = await getBTCPrice();
      const priceDelta = Math.abs((currentPrice - skipState.price) / skipState.price) * 100;
      if (priceDelta > 0.8) {
        reasons.push(`prix bouge ${priceDelta.toFixed(2)}% (> 0.8%)`);
      }
    } catch (err) {
      console.log(`[RETRY] Could not check price: ${err.message}`);
    }
  }

  if (reasons.length === 0) {
    return { shouldRetry: false, reason: 'aucune condition remplie' };
  }

  return { shouldRetry: true, reasons };
}

module.exports = {
  saveSkipState, loadSkipState, clearSkipState,
  recordLlmCall, getLlmCallCount24h, getLlmCallCountToday, canCallLlm,
  checkRetryConditions,
  recordLlmFailure, resetLlmFailures, getConsecutiveLlmFailures
};
