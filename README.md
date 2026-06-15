# Oracle — AI Trading Research Agent

Most trading bots execute rules. Oracle generates and documents a trading thesis before any trade is considered.

Oracle is designed for traders and developers who want structured, LLM-driven market analysis — with full traceability, no black box, and no money required to get started.

```bash
OBSERVER_MODE=1 node src/agent.js
```

**Safe to run. Safe to demo. Safe to share.**

---

## What it does

Oracle runs twice a day (8 AM and 8 PM EST). Each cycle, it collects data from 12+ sources, sends it to an LLM for analysis, and produces a documented trading decision — with direction, entry price, stop-loss, take-profit, and confidence score.

In Observer Mode (the default), Oracle generates signals and logs them. It never touches your exchange. You decide what to do with the signals.

---

## Why it is different

Most trading bots are rule-based: if RSI < 30, buy. Oracle is different. The decision-making layer is an LLM (Claude via Claude CLI or OpenRouter). The model reads 12 data sources and returns a probabilistic decision with a documented reasoning chain.

The core philosophy: the market is never 50/50. There is always a more probable side, even when the edge is small. Oracle finds it, documents it, and tracks whether it was right.

---

## Data sources

| Source | Data |
|---|---|
| Binance | OHLCV, ATR, technical indicators |
| Binance | Order book L2 depth |
| Binance | Volume delta (buyers vs sellers) |
| Hyperliquid | Open interest, funding rate, liquidations |
| Yahoo Finance | DXY, S&P 500 correlation |
| Alternative.me | Fear and Greed Index |
| ForexFactory | Macro events calendar |
| RSS feeds | News (CoinDesk, CoinTelegraph, Decrypt) |

---

## Modes

**Observer Mode (default)** `OBSERVER_MODE=1`
Oracle generates signals and logs them. Zero exchange interaction. Safe to run, safe to demo, safe to share.

**Live Mode** `OBSERVER_MODE=0`
Oracle executes real trades on Hyperliquid. Requires a funded wallet and explicit opt-in.

## Why Observer Mode exists

Oracle was designed to be evaluated before being trusted.

Observer Mode allows anyone to review decisions, reasoning, confidence scores and outcomes before enabling live execution. The goal is not to convince you the signals are good — it is to give you the data to decide for yourself.

---

## Quick start

**Option A — Claude CLI (no API key, no exchange account required)**
```bash
git clone https://github.com/Zujiin01/oracle-research-agent
cd oracle-research-agent
npm install
cp .env.example .env
# Install Claude Code: https://claude.ai/code — then authenticate
# OBSERVER_MODE=1 and OBSERVER_BALANCE_USD=1000 are already set in .env.example
node src/agent.js
```

**Option B — OpenRouter**
```bash
# Same steps, then set OPENROUTER_API_KEY in .env
# Any model works: anthropic/claude-sonnet-4, google/gemini-flash, others
```

> No Hyperliquid account required for Observer Mode. Oracle uses a simulated balance (`OBSERVER_BALANCE_USD=1000` by default).

---

## What you will see

```
[ORACLE] Cycle started — 2026-06-15 08:00 EST
[DATA] Fetched 12 sources in 3.2s
[LLM] Analysis complete — LONG @ $67,420 | SL $66,980 | TP $68,340 | conf 63%
[OBSERVER] Signal logged. No execution (OBSERVER_MODE=1).
[SHADOW] CONSERVATIVE: SKIP | NORMAL: LONG | AGGRESSIVE: LONG
```

---

## LLM providers

**Claude CLI** — uses `claude -p` locally. Requires Claude Code installed and authenticated. No API key needed if you have a Claude subscription.

**OpenRouter** — set `OPENROUTER_API_KEY` in `.env`. Supports any model: `anthropic/claude-sonnet-4`, `google/gemini-flash`, others. Cost per analysis: ~$0.03.

---

## Risk management (live mode only)

- Fixed position size ($60 minimum)
- Fixed leverage (3x default, 2x for macro events)
- Hard R:R 2:1 net after fees
- Circuit breaker: 3 consecutive stop-losses triggers a 24h pause
- Daily loss limit: configurable cap with automatic pause
- No concurrent positions

---

## Dashboard

After running at least one Observer Mode cycle, start the local dashboard:

```bash
npm run web
# Open http://localhost:3100
```

No authentication required for local use. No Hyperliquid account needed.

The dashboard shows:
- Signal history — direction, confidence, entry/SL/TP for every cycle
- Shadow variant performance — CONSERVATIVE, NORMAL, AGGRESSIVE side by side
- Source reliability — which data sources influenced decisions
- LLM cost per run
- Prediction accuracy over time
- Simulated P&L (Observer Mode)

---

## Shadow trading

Every cycle, Oracle evaluates 3 virtual variants in parallel: CONSERVATIVE, NORMAL, and AGGRESSIVE. Their simulated P&L is tracked independently. Built-in backtesting, no extra setup.

---

## Stack

- Node.js 22
- Claude via Claude Code CLI or OpenRouter
- Hyperliquid SDK (perpetual futures)
- better-sqlite3
- Telegram Bot API (optional notifications)

---

## Financial disclaimer

This is a research tool, not financial advice.

Oracle does not guarantee profits. Cryptocurrency trading involves substantial risk of loss. Past signal accuracy does not predict future results. Never trade with money you cannot afford to lose. The authors are not responsible for any financial losses resulting from use of this software.

Evaluate performance in Observer Mode before considering live trading.

---

## License

MIT
