# Oracle — AI Trading Research Agent

Oracle is an AI trading research agent. Most trading bots execute rules — Oracle generates and documents a trading thesis before any trade is considered.

**In 20 seconds:**
- Oracle **analyzes** the market using 12+ data sources
- Oracle **explains** every decision — direction, confidence, reasoning, invalidation
- Oracle **does not trade automatically** — Observer Mode is the default
- Oracle **works without a Hyperliquid account** — simulated balance included
- Oracle **runs nearly free** — public data sources, Claude CLI (no API cost with a subscription)

```bash
git clone https://github.com/your-username/oracle-research-agent
cd oracle-research-agent
npm install && cp .env.example .env
npm run seed    # load demo data
npm run web     # open http://localhost:3100
```

**Safe to run. Safe to demo. Safe to share.**

---

## What you see on first run

```
[ORACLE] Cycle started — 2026-06-15 08:30 EDT
[DATA]   12 sources fetched in 2.8s
[LLM]    LONG @ $67,420 | SL $66,980 | TP $68,340 | conf 63%
         Reasoning: VD 1h buying pressure +4.1 BTC. BULLISH_DIVERGENCE confirmed.
         Liq SHORT cluster $68,800 = natural TP target. Funding neutral.
[SHADOW] CONSERVATIVE: SKIP | NORMAL: LONG | AGGRESSIVE: LONG
[OBS]    Signal logged. No execution (OBSERVER_MODE=1).
```

---

## Cost — what you actually need

| Setup | Cost | What you get |
|---|---|---|
| **Minimum** | **$0** | Public market data, Observer Mode, full dashboard, demo data |
| Claude CLI | $0 with Claude subscription | LLM analysis via `claude -p` — no API key needed |
| OpenRouter | ~$0.03/analysis | Any model: Gemini Flash, Claude Sonnet, GPT-4o |
| Telegram alerts | $0 | Optional signal notifications |
| **Advanced** | | |
| Hyperliquid account | Funded wallet | Live execution mode |
| Additional news APIs | Varies | Whale Alert, premium feeds |

> Most users run Oracle for **$0/month** — Claude CLI + public data sources covers everything for Observer Mode.

---

## How it works

Oracle runs on a schedule (6× per day by default). Each cycle:

1. **Gathers data** from 12+ sources in parallel (price, order book, volume delta, funding, open interest, fear & greed, news, macro events, L/S ratio)
2. **Sends context to an LLM** with a structured prompt — no rules, no thresholds, open-ended analysis
3. **Receives a documented decision** — direction, entry, SL, TP, confidence, reasoning, invalidation conditions
4. **Logs everything** in SQLite — every signal is traceable, every outcome is recorded
5. **In Observer Mode** — stops here. Signal logged, no exchange interaction.
6. **In Live Mode** — executes on Hyperliquid with fixed risk parameters (SL/TP always enforced)

---

## Why it is different

Most trading bots are rule-based: `if RSI < 30, buy`. Oracle is different. The decision-making layer is an LLM that reads market context and returns a probabilistic decision with a documented reasoning chain.

The core philosophy: the market is never exactly 50/50. There is always a more probable side, even when the edge is small. Oracle finds it, documents it, and tracks whether it was right — automatically, after every closed trade.

---

## Modes

**Observer Mode (default)** — `OBSERVER_MODE=1`
Oracle generates signals and logs them. Zero exchange interaction. Works with a simulated portfolio balance. Safe to run anywhere, safe to share.

**Live Mode** — `OBSERVER_MODE=0`
Oracle executes real trades on Hyperliquid perpetuals. Requires a funded wallet and explicit opt-in. All risk parameters are enforced by the system — you don't set SL/TP manually.

> Oracle was designed to be **evaluated before being trusted.** Observer Mode is not a limitation — it is the intended first step.

---

## Going live — funding your own wallet

This is a generic walkthrough. You use your own exchange, your own wallet, your own funds — nothing here is tied to any specific account.

**1. Get USDC onto Arbitrum**
- Buy USDC on any exchange that supports it (Kraken, Coinbase, etc.)
- Withdraw to the **Arbitrum One native USDC** network — not `USDC.e` (bridged). Hyperliquid only accepts native USDC.
- Send it to a wallet you control on Arbitrum (e.g. Rabby, MetaMask, or Hyperliquid's own wallet UI).

**2. Deposit into Hyperliquid Perps**
- Open your wallet, switch to the Hyperliquid / Perps view.
- Deposit the USDC — most wallets (Rabby included) handle the Arbitrum → Hyperliquid bridge automatically in one confirmation.
- Confirm the balance shows up under your Hyperliquid Perps account.

**3. Create a trading (agent) key — do not use your main wallet key**
- In Hyperliquid, generate an **API/agent wallet**. This key can place and close trades but **cannot withdraw funds** — that stays locked to your main wallet.
- Never put your main wallet's private key in `.env`. Only the agent key goes there.

**4. Configure `.env` and go live**
```bash
HL_PRIVATE_KEY=<your agent key>
HL_WALLET_ADDRESS=<your main wallet address>
OBSERVER_MODE=0
```
- Start with the smallest position size you're comfortable losing entirely.
- Re-read [Risk management](#risk-management-live-mode) below before flipping `OBSERVER_MODE` off.

> Security rule of thumb: the wallet that **holds** funds and the key that **signs trades** should never be the same key. If a signing key leaks, the worst case is someone trades on your behalf — not that they drain the wallet.

---

## Quick start

**Option A — Claude CLI (recommended, no API key needed)**
```bash
git clone https://github.com/your-username/oracle-research-agent
cd oracle-research-agent
npm install
cp .env.example .env

# Install Claude Code: https://claude.ai/code — then authenticate with your Claude account
# OBSERVER_MODE=1 is already set in .env.example

node src/agent.js    # run one analysis cycle
npm run web          # open http://localhost:3100
```

**Option B — OpenRouter (any LLM)**
```bash
# Same steps, then add to .env:
# OPENROUTER_API_KEY=sk-or-v1-...
# Any model works: google/gemini-flash-2.0, anthropic/claude-sonnet-4, openai/gpt-4o
```

**Option C — Demo only (no LLM needed)**
```bash
npm install
cp .env.example .env
npm run seed    # generates 8 demo trades + 5 signals
npm run web     # dashboard at http://localhost:3100
```

---

## Data sources

| Source | Type | Key required |
|---|---|---|
| Hyperliquid | Price, order book, volume delta, funding, OI | No |
| Bybit / OKX | Long/short ratio | No |
| Alternative.me | Fear & Greed Index | No |
| RSS (CoinDesk, CoinTelegraph, Decrypt) | News | No |
| ForexFactory | Macro events calendar | No |
| Yahoo Finance | DXY, S&P 500 correlation | No |
| Whale Alert | Large BTC transactions | Optional (paid) |

All sources are queried in parallel. If a source fails, the cycle continues — no single source is a blocker.

---

## Dashboard

```bash
npm run web
# http://localhost:3100
```

No authentication. No account. Works locally out of the box.

| Tab | What you see |
|---|---|
| Overview | P&L, win rate, open position, recent runs |
| Signals | Full signal history — direction, confidence, reasoning, SL/TP |
| Trades | Trade history with outcomes |
| System | Shadow variants, source reliability, learned lessons |

---

## Shadow trading

Every cycle, Oracle evaluates 3 virtual variants in parallel — CONSERVATIVE, NORMAL, and AGGRESSIVE — with different risk tolerances. Their performance is tracked independently. Built-in A/B testing with zero extra setup.

---

## Risk management (Live Mode)

- Fixed position size ($60 minimum per trade)
- Fixed leverage (3× default, 2× during macro events)
- Hard R:R 2:1 net of fees — enforced by the system, not by the LLM
- Circuit breaker: 3 consecutive stop-losses triggers automatic pause
- Daily loss limit with configurable cap
- No concurrent positions

---

## Stack

- Node.js 22
- Claude via Claude Code CLI (`claude -p`) or OpenRouter
- Hyperliquid SDK (perpetual futures execution)
- better-sqlite3 (local signal and trade history)
- Telegram Bot API (optional signal notifications)

---

## Financial disclaimer

This is a research tool, not financial advice.

Oracle does not guarantee profits. Cryptocurrency trading involves substantial risk of loss. Past signal accuracy does not predict future results. Never trade with money you cannot afford to lose.

Evaluate every signal in Observer Mode before considering live execution.

---

## Support & contact

Built by [GNETICS](https://didierjean.dev). Questions, custom builds, or help getting set up: **contact.gnetics@gmail.com**

## License

MIT
