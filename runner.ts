// runner.ts — live loop. Dry-run by default (see predicted.ts).
//
// Cadence: poll every POLL_MINUTES (default 5) so the +3% day lock /
// -2% day stop / give-back lock react inside the hour; coin rotation is
// only re-evaluated every 8h (or immediately when flat) so breakout
// chasing does not become fee churn. Equity/day-PnL are estimated from
// intended weights x market moves and reconciled in the log against
// GET /v1/account (crypto_perp domain equity) when a key is present.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fetchAllCloses, fetchFundingAnn, marketCfgFromEnv } from "./market.ts";
import {
  placeOrder, predictedCfgFromEnv, preflightInstruments, toDecimalString,
} from "./predicted.ts";
import {
  DEFAULT_CFG, UNIVERSE, raceTag, roundQty, sliceDelta, targetPlan,
} from "./strategy.ts";
import type { CoinCfg } from "./strategy.ts";

interface State {
  tagCounter: number;
  fills: number;
  weights: Record<string, number>; // signed notional weights held
  incumbent: string | null;
  equityFrac: number;
  dayKey: string;
  dayStartEquityFrac: number;
  dayPeakPnlFrac: number;
  lockedDayKey: string;            // UTC day a guard locked ("" = none)
  lastPrices: Record<string, number>;
  lastRotateMs: number;
  windowStartMs: number;
}

const STATE_PATH: string = process.env.STATE_PATH ?? "./state.json";
const EQUITY_USD: number = Number(process.env.EQUITY_USD ?? 100000);
const COMMIT8: string = (process.env.GIT_COMMIT ?? "").slice(0, 8);
const WINDOW_END_MS: number = Date.parse(
  process.env.RACE_END_UTC ?? "2027-01-04T21:54:00Z");
const ROTATE_MS: number = 8 * 3600000;

function loadState(): State {
  if (existsSync(STATE_PATH)) {
    return JSON.parse(readFileSync(STATE_PATH, "utf8")) as State;
  }
  return {
    tagCounter: 0, fills: 0, weights: {}, incumbent: null, equityFrac: 1,
    dayKey: "", dayStartEquityFrac: 1, dayPeakPnlFrac: 0, lockedDayKey: "",
    lastPrices: {}, lastRotateMs: 0, windowStartMs: Date.now(),
  };
}
function saveState(s: State): void {
  writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
}

const coinOf = (symbol: string): CoinCfg =>
  UNIVERSE.find((c) => c.symbol === symbol) as CoinCfg;

/** One decision cycle. Returns number of orders sent (or dry-run printed). */
export async function runOnce(now: Date = new Date()): Promise<number> {
  if (!/^[0-9a-f]{8}$/i.test(COMMIT8)) {
    throw new Error(
      "GIT_COMMIT env must be set to the real pushed commit "
      + "(first 8 hex used in mf1.<commit8>.<n> tags).");
  }
  const cfg = DEFAULT_CFG;
  const symbols: string[] = UNIVERSE.map((c) => c.symbol);
  const closes: Record<string, number[]> = await fetchAllCloses(
    symbols, marketCfgFromEnv());
  const prices: Record<string, number> = {};
  for (const s of symbols) prices[s] = closes[s][closes[s].length - 1];

  const st: State = loadState();
  // mark-to-market since last cycle (estimate; see header note)
  let pnl: number = 0;
  for (const s of symbols) {
    const w: number = st.weights[s] ?? 0;
    const prev: number = st.lastPrices[s];
    if (w !== 0 && prev > 0) pnl += w * (prices[s] / prev - 1);
  }
  st.equityFrac *= 1 + pnl;
  const dayKey: string = now.toISOString().slice(0, 10); // UTC scoring split
  if (st.dayKey !== dayKey) {
    st.dayKey = dayKey;
    st.dayStartEquityFrac = st.equityFrac;
    st.dayPeakPnlFrac = 0;
  }
  const dayPnl: number = st.equityFrac / st.dayStartEquityFrac - 1;
  st.dayPeakPnlFrac = Math.max(st.dayPeakPnlFrac, dayPnl);
  const hoursLeft: number = Math.max(0, (WINDOW_END_MS - now.getTime()) / 3600000);
  const heldGross: number = Object.values(st.weights)
    .reduce((sum, w) => sum + Math.abs(w), 0);

  const plan = targetPlan(closes, {
    equityFrac: st.equityFrac,
    dayPnlFrac: dayPnl,
    dayPeakPnlFrac: st.dayPeakPnlFrac,
    fillsSoFar: st.fills,
    hoursLeft,
    incumbent: st.incumbent,
    lockedToday: st.lockedDayKey === dayKey,
  }, cfg);

  // A guard firing locks the rest of the UTC day (no re-entry whipsaw).
  if (plan.guard !== "trade" && st.lockedDayKey !== dayKey) {
    st.lockedDayKey = dayKey;
    console.log(`[${now.toISOString()}] day guard ${plan.guard} `
      + `dayPnl=${(dayPnl * 100).toFixed(2)}% peak=${(st.dayPeakPnlFrac * 100).toFixed(2)}% `
      + `— flattening, locked for ${dayKey}`);
  }

  const guardAction: boolean = plan.guard !== "trade"
    || plan.phase === "banked" || hoursLeft < 1;
  const rotateDue: boolean = now.getTime() - st.lastRotateMs >= ROTATE_MS
    || heldGross < cfg.microWeight * 2;
  if (!guardAction && !rotateDue) {
    console.log(`[${now.toISOString()}] hold (${plan.reason}) `
      + `gross=${(heldGross * 100).toFixed(0)}% equity=${st.equityFrac.toFixed(4)} `
      + `dayPnl=${(dayPnl * 100).toFixed(2)}% fills=${st.fills}`);
    st.lastPrices = prices; saveState(st); return 0;
  }

  const pcfg = predictedCfgFromEnv();
  let sent: number = 0;
  for (const symbol of symbols) {
    const cur: number = st.weights[symbol] ?? 0;
    const tgt: number = plan.weights[symbol] ?? 0;
    if (Math.abs(tgt - cur) < 0.0005) continue;
    // Split sign flips into close-then-open legs (clean position_effect).
    const legs: { delta: number; effect: "open" | "close" }[] = [];
    if (cur !== 0 && tgt !== 0 && Math.sign(cur) !== Math.sign(tgt)) {
      legs.push({ delta: -cur, effect: "close" });
      legs.push({ delta: tgt, effect: "open" });
    } else {
      legs.push({
        delta: tgt - cur,
        effect: Math.abs(tgt) < Math.abs(cur) ? "close" : "open",
      });
    }
    for (const leg of legs) {
      for (const slice of sliceDelta(leg.delta, cfg)) {
        const notional: number = Math.abs(slice) * EQUITY_USD * st.equityFrac;
        const qty: number = roundQty(notional / prices[symbol], coinOf(symbol));
        if (qty <= 0) continue; // below min_qty after increment rounding
        st.tagCounter += 1;
        await placeOrder({
          symbol,
          side: slice > 0 ? "buy" : "sell",
          type: "market",
          timeInForce: "gtc",
          positionEffect: leg.effect,
          qty: toDecimalString(qty),
          clientOrderId: raceTag(COMMIT8, st.tagCounter),
          equityUsd: EQUITY_USD * st.equityFrac,
          refPrice: prices[symbol],
        }, pcfg);
        sent += 1;
        if (!pcfg.dryRun) st.fills += 1; // verify against window endpoint
      }
    }
    st.weights[symbol] = tgt;
  }
  if (plan.symbol) st.incumbent = plan.symbol;
  if (rotateDue) st.lastRotateMs = now.getTime();

  let fundingNote: string = "";
  if (plan.symbol) {
    try {
      const funding = await fetchFundingAnn([plan.symbol], marketCfgFromEnv());
      const f: number = funding[plan.symbol];
      if (Number.isFinite(f)) {
        fundingNote = ` fundingAnn=${(f * 100).toFixed(1)}%`;
      }
    } catch { /* funding is log-only */ }
  }
  console.log(`[${now.toISOString()}] ${plan.reason} `
    + `gross=${(plan.gross * 100).toFixed(0)}% equity=${st.equityFrac.toFixed(4)} `
    + `dayPnl=${(dayPnl * 100).toFixed(2)}% orders=${sent} fills=${st.fills}`
    + `${fundingNote}${pcfg.dryRun ? " (dry-run)" : ""}`);
  st.lastPrices = prices;
  saveState(st);
  return sent;
}

export async function runLive(): Promise<void> {
  const pollMs: number = Number(process.env.POLL_MINUTES ?? 5) * 60000;
  await preflightInstruments(predictedCfgFromEnv());
  for (;;) {
    try { await runOnce(); } catch (e: unknown) {
      console.error("cycle error:", e instanceof Error ? e.message : String(e));
    }
    if (Date.now() > WINDOW_END_MS + 3600000) {
      console.log("race window over, exiting");
      return;
    }
    await new Promise((res) => setTimeout(res, pollMs));
  }
}
