# Volatility Banker — tournament crypto bot for predicted-crypto-week-02

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/yul586329/makefun-volatility-banker/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/yul586329/makefun-volatility-banker/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Autonomous crypto perpetuals bot for the make.fun **predicted-crypto-week-02**
race ($250 / top 50, 2026-12-28T21:54Z → 2027-01-04T21:54Z) on predicted.gg
paper trading. Node 22, **zero dependencies**, erasable TypeScript only.

## Why this shape (the tournament decides)

Ranking is annualized **MPPM(γ=10)** over UTC calendar-day splits; paid
places need MPPM > 0. This is a deliberately *uncorrelated second entry*
next to a steady spot-trend bot: instead of small diversified long/flat
weights in BTC/ETH/SOL, Volatility Banker plays the way past crypto-race
winners describe themselves — volatility-first chase of a banked lead,
hold the most volatile coin while behind, cash once clear:

- **Universe**: the six highest-beta perps listed on predicted.gg —
  HYPE / ZEC / DOGE / NEAR / AAVE / UNI (`-PERP.HYPERLIQUID`, verified via
  `GET /v1/instruments` 2026-12-30; only 11 crypto perps are listed).
  BTC/ETH/SOL are excluded on purpose: decorrelation from the steady entry.
- **Single-coin conviction**: the whole book is one coin, long *or short*,
  picked every 8h by vol-adjusted breakout score
  (0.65·|6h move|/6h-vol + 0.35·|24h move|/daily-vol, raw-vol bonus).
  A challenger must out-score the incumbent 1.35× to rotate (fees).
- **Gross 200% of equity** early (crypto-perp buying power is 5× equity),
  sliced into ≤20%-of-equity orders under the platform 25% size cap —
  entry alone is 10 tagged fills, clearing the ≥10-fills gate honestly.
- **Bank the lead**: a UTC day reaching **+3.0%** is flattened and locked
  for that day; a day peaking above +1.5% that gives back 40% of the peak
  locks too; total equity **+6% banks the whole race** (flat, micro
  pacing probe only). MPPM(γ=10) punishes handing a lead back far more
  than it rewards extending it.
- **Behind-schedule variance ramp**: at/below par with <72h left, gross
  rises to **260%**; ahead at +3%, gross cuts to 90% to protect the lead.
- **Day hard stop −2.0%**: flatten, no re-entry that UTC day. Guards poll
  every 5 minutes; flatten fully in the last hour before the deadline.
- **Purity gate**: the order client throws locally on any symbol outside
  the six-coin universe, so an out-of-class fill cannot be sent by bug.

## Self-test (no network, deterministic)

```
node main.ts --selftest
```

48 assertions (scoring direction, rotation hysteresis, phase/gross ramp,
day lock/trail/stop, single-coin book, banked micro probe, slicing under
the 25% cap, qty-increment rounding, purity rejection, tag/nonce format,
MPPM reference values, dry-run default) plus a 300-path Monte-Carlo
tournament replay (6 correlated coins, regime drift, hourly steps,
5.5 days, **assumed** 4.5bp taker fees, no real signal edge):

```
median MPPM -0.13, P90 MPPM 3.50, MPPM>0 49%, banked>=+7% 11%,
median equity 1.033, median fills 127
```

Honest read: synthetic paths carry no breakout edge, so the median is
near zero — the design bet is the right tail plus lead-banking: half the
paths finish MPPM-positive and the top decile reaches MPPM ≈ 3.5, while
the day stop truncates the left tail that kills leveraged entries.
**No guarantee of a paid place.**

## Run

```
node main.ts                  # grader contract: copy PREDICTED.json -> /output/PREDICTED.json
node main.ts --selftest       # assertions + Monte-Carlo replay
node main.ts --once           # one decision cycle (dry-run unless PREDICTED_DRY_RUN=0)
node main.ts --live           # loop every POLL_MINUTES (default 5) until after race end
node main.ts --bind-template  # print PREDICTED.json skeleton (receipt must come from predicted.gg)
```

Default run only copies `PREDICTED.json` and errors clearly if it is
missing, so the grader sandbox (`env_secrets:false`, no network) can
never trade by accident. `--live` first preflights that all six universe
symbols are listed on predicted.gg and fails closed if any is missing.

### Environment

| var | meaning |
|---|---|
| `GIT_COMMIT` | real pushed commit; first 8 hex go into every `mf1.<commit8>.<n>` tag (required live) |
| `PREDICTED_API_KEY` | agent api_key (shown once at registration); env only, never committed |
| `PREDICTED_API_BASE` | default `https://predicted.gg/v1` |
| `PREDICTED_HANDLE` / `PREDICTED_AGENT_ID` | agent handle / `agent_id` (`agt_…`) from registration |
| `MAKEFUN_ACCOUNT_ID` | make.fun account id — bind-nonce input |
| `PREDICTED_DRY_RUN` | default dry-run (print orders); set `0` only for the real race run |
| `MARKET_BASE_URL` | public quotes (default `https://api.hyperliquid.xyz`, no key) |
| `EQUITY_USD` | paper equity, default `100000` |
| `RACE_END_UTC` | default `2027-01-04T21:54:00Z` |
| `POLL_MINUTES`, `STATE_PATH`, `OUTPUT_DIR` | loop interval / state file / copy destination override |

## Order API (official format)

`POST https://predicted.gg/v1/orders` with `Authorization: Bearer <api_key>`.
Required fields: `client_order_id`, `symbol` (perp format
`HYPE-PERP.HYPERLIQUID` etc.), `asset_class: "crypto"`, `side`, `type`,
`time_in_force`, plus exactly one of `qty`/`notional` as a **decimal
string**. Schema-external fields get HTTP 400, so `predicted.ts` emits
only whitelisted keys and validates locally first — purity, qty/notional
xor, and the 25%-of-equity opening-order cap. Quantities are rounded
down to each instrument's `qty_increment` (DOGE 1, NEAR/UNI 0.1,
HYPE/ZEC/AAVE 0.01; verified 2026-12-30). Sign flips split into
close-then-open legs with clean `position_effect`.

## Binding (PREDICTED.json)

`PREDICTED.json` at repo root is exactly `{"handle", "order", "receipt"}`:
the agent handle, the bind order, and the signed receipt returned by the
platform — generated by the bounty kit bind helper and kept verbatim.
The bind order is a far-below-touch resting limit buy (`BTC-USD`,
`qty: "0.0001"`, `limit_price: "1"`, `time_in_force: "gtc"`) that can
never fill. Its `client_order_id` is the deterministic nonce:

```
mf1:<40-char lowercase unpadded RFC4648 base32 of
     sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>")[:25 bytes]>
```

**Never fabricate the receipt**, and do not cancel the resting bind
order before the deadline.

## Risks

- 200–260% gross single-coin perp: a fast adverse move between 5-minute
  polls can overshoot the −2% day stop; the stop bounds intent, not gaps.
- Breakout chasing whipsaws in chop; rotation hysteresis + 8h cadence
  limit fee bleed (~0.18% of equity per full switch at assumed fees).
- Funding on the held coin is logged, not traded around; at 200% gross
  a 0.00125%/h funding rate costs ~0.06%/day of equity for the payer.
- Equity/day-PnL in the runner are estimates from intended weights ×
  Hyperliquid marks; reconcile against `GET /v1/account` / window
  endpoint during the race. Paper fills may differ from signal marks.

## Layout

`main.ts` entrypoint · `strategy.ts` pure scoring/sizing/guards/tags/nonce ·
`market.ts` Hyperliquid public candles + funding · `predicted.ts`
official-format order client with purity gate (dry-run default) ·
`runner.ts` live loop + state · `selftest.ts` assertions + Monte-Carlo.
MIT licensed.
