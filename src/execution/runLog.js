const fs = require('fs');
const path = require('path');

const RUN_LOG_FILE = path.join(__dirname, '..', '..', 'data', 'run_log.json');
const MAX_ENTRIES = 100;

// ── Run Log ────────────────────────────────────────────────────────────
// Records every agent execution (main + retry), successful or not.
// Persistent, user-visible source of truth for "did the bot run?".

function loadRunLog() {
  try {
    if (!fs.existsSync(RUN_LOG_FILE)) return [];
    return JSON.parse(fs.readFileSync(RUN_LOG_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function saveRunLog(entries) {
  const trimmed = entries.slice(-MAX_ENTRIES);
  fs.writeFileSync(RUN_LOG_FILE, JSON.stringify(trimmed, null, 2));
}

/**
 * Record a run. Always called — even on cancelled retries or errors.
 * @param {object} entry
 * @param {string} entry.type - 'main' | 'retry'
 * @param {string} entry.result - 'SKIP'|'LONG'|'SHORT'|'HOLD'|'CLOSED'|'RETRY_CANCELLED'|'KILL_SWITCH'|'ERROR'|'LOCK_BUSY'
 * @param {string} [entry.detail] - human-readable detail
 * @param {number} [entry.confidence]
 * @param {number} [entry.price]
 * @param {number} [entry.durationMs]
 * @param {string[]} [entry.conditionsChecked] - for retry runs
 * @param {string[]} [entry.conditionsMet] - for retry runs
 */
function recordRun(entry) {
  const log = loadRunLog();
  log.push({
    timestamp: Date.now(),
    iso: new Date().toISOString(),
    ...entry
  });
  saveRunLog(log);
}

function getRecentRuns(limit = 20) {
  return loadRunLog().slice(-limit).reverse();
}

module.exports = { recordRun, getRecentRuns, loadRunLog };
