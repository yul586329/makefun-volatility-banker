// strategy.ts — pure, dependency-free tournament strategy core (no I/O).
//
// Volatility Banker is the uncorrelated sibling entry for
// predicted-crypto-week-02. Where a steady trend bot spreads small spot
// weights over BTC/ETH/SOL and optimizes "never have a bad day", this bot
// plays the tournament the other way, the way past 24h crypto winners
// describe themselves: volatility-first chase, hold the most volatile coin
// while behind, cash out once clearly ahead.
//
//   * Universe = the six highest-beta perps listed on predicted.gg
//     (HYPE/ZEC/DOGE/NEAR/AAVE/UNI, verified via GET /v1/instruments
//     2026-12-30; BTC/ETH/SOL deliberately excluded for decorrelation).
//   * Single-coin conviction: at any time the whole book is ONE coin,
//     long or short, chosen by vol-adjusted breakout momentum.
//   * Gross notional 200% of equity early (crypto-perp buying power is
//     5x equity; orders are sliced to <=20% each under the 25% size cap).
//   * Bank-the-lead: a UTC day that reaches +3.0% is flattened and locked
//     for the rest of that day; a day that peaks above +1.5% and gives
//     back 40% of the peak is locked too. Total equity +6% banks the
//     whole race (flat/micro only) — MPPM(gamma=10) punishes giving a
//     lead back far more than it rewards extending it.
//   * Behind-schedule variance ramp: still at/below par with <72h left
//     raises gross to 260%; ahead of par (+3%) cuts gross to 90%.
//   * Day hard stop -2.0%: flatten, no re-entry that UTC day. One bad
//     day is survivable; an unguarded leveraged day is not.
import { createHash } from "node:crypto";

export interface CoinCfg {
  symbol: string;      // predicted.gg perp symbol, e.g. HYPE-PERP.HYPERLIQUID
  qtyIncrement: number; // from GET /v1/instruments, verified 2026-12-30
  minQty: number;
}

export const UNIVERSE: CoinCfg[] = [
  { symbol: "HYPE-PERP.HYPERLIQUID", qtyIncrement: 0.01, minQty: 0.01 },
  { symbol: "ZEC-PERP.HYPERLIQUID", qtyIncrement: 0.01, minQty: 0.01 },
  { symbol: "DOGE-PERP.HYPERLIQUID", qtyIncrement: 1, minQty: 1 },
  { symbol: "NEAR-PERP.HYPERLIQUID", qtyIncrement: 0.1, minQty: 0.1 },
  { symbol: "AAVE-PERP.HYPERLIQUID", qtyIncrement: 0.01, minQty: 0.01 },
  { symbol: "UNI-PERP.HYPERLIQUID", qtyIncrement: 0.1, minQty: 0.1 },
];

export interface Cfg {
  grossEarly: number;    // notional/equity while the race is young
  grossBehind: number;   // variance ramp when behind late
  grossAhead: number;    // protect a lead
  bankEquityFrac: number; // total equity fraction that banks the race
  aheadEquityFrac: number;
  behindHoursLeft: number;
  dayLockGain: number;   // UTC-day PnL fraction: flatten + lock the day
  dayTrailArm: number;   // day peak that arms the give-back lock
  dayTrailGiveback: number; // fraction of day peak given back -> lock
  dayStopLoss: number;   // UTC-day loss fraction: flatten, done for the day
  switchHysteresis: number; // challenger score must beat incumbent by this x
  minScore: number;      // below this breakout score, halve gross
  microWeight: number;   // pacing probe while banked/locked (fills gate)
  minFills: number;      // bounty requires >=10 window fills; target more
  maxSliceWeight: number; // per-order weight cap (platform cap is 25%)
}

export const DEFAULT_CFG: Cfg = {
  grossEarly: 2.0,
  grossBehind: 2.6,
  grossAhead: 0.9,
  bankEquityFrac: 1.06,
  aheadEquityFrac: 1.03,
  behindHoursLeft: 72,
  dayLockGain: 0.03,
  dayTrailArm: 0.015,
  dayTrailGiveback: 0.4,
  dayStopLoss: 0.02,
  switchHysteresis: 1.35,
  minScore: 0.35,
  microWeight: 0.003,
  minFills: 14,
  maxSliceWeight: 0.2,
};

// ---------- indicators ----------
/** EWMA annualized volatility from hourly closes (48h half-life). */
export function annVol(closes: number[], halflifeH: number = 48): number {
  if (closes.length < 10) return NaN;
  const lam: number = Math.pow(0.5, 1 / halflifeH);
  let mean: number = 0; let v: number = 0; let w: number = 0;
  for (let i = 1; i < closes.length; i++) {
    const r: number = Math.log(closes[i] / closes[i - 1]);
    const delta: number = r - mean;
    mean += (1 - lam) * delta;
    v = lam * v + (1 - lam) * delta * (r - mean);
    w = lam * w + (1 - lam);
  }
  const hourlyVar: number = Math.max(v, 0) / Math.max(w, 1e-12);
  return Math.sqrt(hourlyVar * 24 * 365);
}

export interface CoinScore {
  symbol: string;
  score: number;      // vol-adjusted breakout strength, >=0
  direction: 1 | -1;  // sign of weighted momentum
  dailyVol: number;   // estimated daily volatility fraction
  mom6: number;       // 6h return
  mom24: number;      // 24h return
}

/**
 * Breakout score: |6h move| in units of 6h vol plus |24h move| in units
 * of daily vol, with a raw-volatility bonus — in a one-week tournament
 * the coin that is already moving violently is the coin that can bank a
 * +3% day before the lock. Direction follows the weighted momentum, so
 * the bot shorts breakdowns as readily as it longs breakouts (the steady
 * sibling is long/flat spot; this book is signed perp, hence decorrelated).
 */
export function coinScore(symbol: string, closes: number[]): CoinScore {
  const n: number = closes.length;
  if (n < 25) return { symbol, score: 0, direction: 1, dailyVol: 0, mom6: 0, mom24: 0 };
  const last: number = closes[n - 1];
  const mom6: number = last / closes[n - 7] - 1;
  const mom24: number = last / closes[n - 25] - 1;
  const vol: number = annVol(closes);
  const dailyVol: number = Number.isFinite(vol) && vol > 0 ? vol / Math.sqrt(365) : 0.04;
  const z6: number = Math.abs(mom6) / (dailyVol * Math.sqrt(6 / 24));
  const z24: number = Math.abs(mom24) / dailyVol;
  const volBonus: number = Math.min(dailyVol / 0.04, 2.5); // 4%/day vol = 1.0
  const score: number = (0.65 * z6 + 0.35 * z24) * (0.6 + 0.4 * volBonus);
  const drift: number = 0.65 * mom6 / Math.sqrt(6 / 24) + 0.35 * mom24;
  return { symbol, score, direction: drift >= 0 ? 1 : -1, dailyVol, mom6, mom24 };
}

export function scoreUniverse(
  closesBySymbol: Record<string, number[]>,
  universe: CoinCfg[] = UNIVERSE,
): CoinScore[] {
  return universe
    .map((c) => coinScore(c.symbol, closesBySymbol[c.symbol] ?? []))
    .sort((a, b) => b.score - a.score);
}

/**
 * Pick the single coin to hold. Hysteresis: a challenger must out-score
 * the incumbent by switchHysteresis x, otherwise rotation fees (perp
 * taker ~4.5bp/side on 200% gross = ~0.18% of equity per full switch)
 * eat the edge. A direction flip on the incumbent itself is allowed
 * immediately — that is the breakout reversing, not churn.
 */
export function pickCoin(
  scores: CoinScore[],
  incumbent: string | null,
  cfg: Cfg = DEFAULT_CFG,
): CoinScore {
  if (scores.length === 0) throw new Error("pickCoin: empty scores");
  const best: CoinScore = scores[0];
  if (!incumbent) return best;
  const held: CoinScore | undefined = scores.find((s) => s.symbol === incumbent);
  if (!held) return best;
  if (best.symbol !== incumbent && best.score < held.score * cfg.switchHysteresis) {
    return held;
  }
  return best;
}

// ---------- tournament phase / guards ----------
export type Phase = "banked" | "ahead" | "behind" | "early";

export function phaseOf(
  equityFrac: number,
  hoursLeft: number,
  cfg: Cfg = DEFAULT_CFG,
): { phase: Phase; gross: number } {
  if (equityFrac >= cfg.bankEquityFrac) return { phase: "banked", gross: 0 };
  if (equityFrac >= cfg.aheadEquityFrac) return { phase: "ahead", gross: cfg.grossAhead };
  if (equityFrac <= 1.0 && hoursLeft < cfg.behindHoursLeft) {
    return { phase: "behind", gross: cfg.grossBehind };
  }
  return { phase: "early", gross: cfg.grossEarly };
}

export type DayGuard = "trade" | "lock-gain" | "lock-trail" | "stop-loss";

/** UTC-day guard: the score is per UTC calendar day, so days are banked. */
export function dayGuard(
  dayPnlFrac: number,
  dayPeakPnlFrac: number,
  cfg: Cfg = DEFAULT_CFG,
): DayGuard {
  if (dayPnlFrac <= -cfg.dayStopLoss) return "stop-loss";
  if (dayPnlFrac >= cfg.dayLockGain) return "lock-gain";
  if (dayPeakPnlFrac >= cfg.dayTrailArm
      && dayPnlFrac <= dayPeakPnlFrac * (1 - cfg.dayTrailGiveback)) {
    return "lock-trail";
  }
  return "trade";
}

export interface TargetPlan {
  weights: Record<string, number>; // signed notional weight per symbol
  gross: number;
  symbol: string | null;           // the single coin held (null = flat/micro)
  direction: 1 | -1 | 0;
  phase: Phase;
  guard: DayGuard;
  reason: string;
}

export interface RiskState {
  equityFrac: number;    // current equity / starting equity (estimate)
  dayPnlFrac: number;    // UTC-day PnL fraction
  dayPeakPnlFrac: number;
  fillsSoFar: number;
  hoursLeft: number;
  incumbent: string | null;
  lockedToday: boolean;  // a day guard already fired this UTC day
}

/**
 * Target book: one coin at phase gross in breakout direction, unless a
 * day guard / bank / deadline says flat. While flat for bank/lock reasons
 * a micro probe on the top-scored coin keeps genuine fills accruing
 * toward the >=10 fills gate at negligible risk.
 */
export function targetPlan(
  closesBySymbol: Record<string, number[]>,
  risk: RiskState,
  cfg: Cfg = DEFAULT_CFG,
): TargetPlan {
  const weights: Record<string, number> = {};
  for (const c of UNIVERSE) weights[c.symbol] = 0;
  const { phase, gross: phaseGross } = phaseOf(risk.equityFrac, risk.hoursLeft, cfg);
  const guard: DayGuard = risk.lockedToday ? "lock-gain"
    : dayGuard(risk.dayPnlFrac, risk.dayPeakPnlFrac, cfg);
  const scores: CoinScore[] = scoreUniverse(closesBySymbol);
  const pick: CoinScore = pickCoin(scores, risk.incumbent, cfg);

  const flatReason: string | null =
    risk.hoursLeft < 1 ? "deadline-flatten"
    : phase === "banked" ? "banked-lead"
    : guard !== "trade" ? `day-${guard}`
    : null;

  if (flatReason) {
    let gross: number = 0;
    if (risk.fillsSoFar < cfg.minFills && risk.hoursLeft > 1) {
      weights[pick.symbol] = cfg.microWeight;
      gross = cfg.microWeight;
    }
    return {
      weights, gross, symbol: gross > 0 ? pick.symbol : null,
      direction: gross > 0 ? 1 : 0, phase, guard, reason: flatReason,
    };
  }

  // Weak breakout everywhere: still take variance (tournament), but half.
  const gross: number = pick.score < cfg.minScore ? phaseGross / 2 : phaseGross;
  weights[pick.symbol] = pick.direction * gross;
  return {
    weights, gross, symbol: pick.symbol, direction: pick.direction,
    phase, guard, reason: `${phase}-${pick.symbol.split("-")[0].toLowerCase()}-`
      + `${pick.direction > 0 ? "long" : "short"}-score${pick.score.toFixed(2)}`,
  };
}

/**
 * Split a signed weight delta into order slices of at most
 * maxSliceWeight (platform opening-order cap is 25% of equity; 20%
 * leaves headroom for equity-estimate drift). Entry at 200% gross is
 * 10 slices, exit the same — a single round trip clears the fills gate.
 */
export function sliceDelta(deltaWeight: number, cfg: Cfg = DEFAULT_CFG): number[] {
  const abs: number = Math.abs(deltaWeight);
  if (abs < 0.0005) return [];
  const n: number = Math.max(1, Math.ceil(abs / cfg.maxSliceWeight));
  const each: number = deltaWeight / n;
  return Array.from({ length: n }, () => each);
}

/** Round a coin quantity DOWN to the instrument qty increment. */
export function roundQty(qty: number, coin: CoinCfg): number {
  const steps: number = Math.floor(qty / coin.qtyIncrement + 1e-9);
  const rounded: number = steps * coin.qtyIncrement;
  return rounded >= coin.minQty ? Number(rounded.toFixed(8)) : 0;
}

// ---------- MPPM (for self-test / README reference values) ----------
/** Annualized MPPM(gamma) over daily returns, 365 periods/year. */
export function mppm(dailyReturns: number[], gamma: number = 10): number {
  if (dailyReturns.length === 0) return NaN;
  const mean: number = dailyReturns.reduce(
    (s, r) => s + Math.pow(1 + r, 1 - gamma), 0) / dailyReturns.length;
  return (365 / (1 - gamma)) * Math.log(mean);
}

// ---------- order tagging & bind nonce ----------
/** Race tag: mf1.<commit8>.<n> — commit8 is the real pushed commit prefix. */
export function raceTag(commit8: string, n: number): string {
  if (!/^[0-9a-f]{8}$/i.test(commit8)) {
    throw new Error(`commit8 must be 8 hex chars, got "${commit8}"`);
  }
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`tag counter n must be a positive integer, got ${n}`);
  }
  return `mf1.${commit8.toLowerCase()}.${n}`;
}

const B32: string = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; // RFC 4648, no padding
export function base32(bytes: Buffer): string {
  let bits: number = 0; let val: number = 0; let out: string = "";
  for (const b of bytes) {
    val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}

/**
 * Deterministic bind nonce, per make.fun requirements entry_link check:
 *   mf1:<40-char lowercase unpadded RFC4648 base32 of
 *        sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>")>
 * 40 base32 chars = first 25 digest bytes. IDs come from env, never code.
 */
export function bindNonce(slug: string, makefunAccountId: string, agentId: string): string {
  if (!slug || !makefunAccountId || !agentId) {
    throw new Error("bindNonce requires slug, makefunAccountId and agentId");
  }
  const digest: Buffer = createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`)
    .digest();
  return `mf1:${base32(digest.subarray(0, 25)).toLowerCase()}`;
}

/**
 * Far-below-touch resting bind order (exact POST /v1/orders body).
 * limit_price "1" on BTC-USD can never fill, so it adds no fill and no
 * purity risk (crypto class includes spot; the bind order is the kit
 * template shape). Amounts are decimal strings; no extra fields.
 */
export function bindOrderSpec(
  slug: string, makefunAccountId: string, agentId: string,
): Record<string, string> {
  return {
    client_order_id: bindNonce(slug, makefunAccountId, agentId),
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    time_in_force: "gtc",
    qty: "0.0001",
    limit_price: "1",
  };
}
