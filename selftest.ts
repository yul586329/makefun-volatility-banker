// selftest.ts — deterministic assertions + Monte-Carlo tournament replay.
// No network. Run: node main.ts --selftest
import { hlCoin } from "./market.ts";
import { buildOrderPayload, predictedCfgFromEnv, toDecimalString } from "./predicted.ts";
import {
  DEFAULT_CFG, UNIVERSE, bindNonce, bindOrderSpec, coinScore, dayGuard,
  mppm, phaseOf, pickCoin, raceTag, roundQty, scoreUniverse, sliceDelta,
  targetPlan,
} from "./strategy.ts";

let passed: number = 0;
function ok(cond: boolean, label: string): void {
  if (!cond) throw new Error(`selftest FAIL: ${label}`);
  passed += 1;
}
function near(a: number, b: number, eps: number, label: string): void {
  ok(Math.abs(a - b) <= eps, `${label} (${a} vs ${b})`);
}

// Deterministic RNG (mulberry32) + Box-Muller normals.
function rng(seed: number): () => number {
  let s: number = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t: number = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(rand: () => number): number {
  const u: number = Math.max(rand(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

export function runSelfTest(): void {
  // --- universe / purity ---
  ok(UNIVERSE.length === 6, "six-coin universe");
  ok(!UNIVERSE.some((c) => /^(BTC|ETH|SOL)-/.test(c.symbol)),
    "majors excluded for decorrelation");
  ok(hlCoin("HYPE-PERP.HYPERLIQUID") === "HYPE", "hlCoin mapping");
  let threw: boolean = false;
  try {
    buildOrderPayload({
      symbol: "BTC-PERP.HYPERLIQUID", side: "buy", type: "market",
      qty: "0.01", clientOrderId: "mf1.abcdef12.1",
    });
  } catch { threw = true; }
  ok(threw, "out-of-universe symbol rejected locally (purity gate)");
  threw = false;
  try {
    buildOrderPayload({
      symbol: "DOGE-USD", side: "buy", type: "market",
      qty: "100", clientOrderId: "mf1.abcdef12.1",
    });
  } catch { threw = true; }
  ok(threw, "spot symbol rejected locally (perp-only book)");

  // --- coin scoring ---
  const up: number[] = Array.from({ length: 200 }, (_, i) => 100 * Math.pow(1.001, i));
  const down: number[] = Array.from({ length: 200 }, (_, i) => 100 * Math.pow(0.999, i));
  const flat: number[] = Array.from({ length: 200 }, () => 100);
  ok(coinScore("X", up).direction === 1, "uptrend scores long");
  ok(coinScore("X", down).direction === -1, "downtrend scores short");
  ok(coinScore("X", up).score > coinScore("X", flat).score, "moving coin out-scores flat");
  ok(coinScore("X", flat).score === 0, "flat coin scores zero");
  ok(coinScore("X", [1, 2, 3]).score === 0, "short history scores zero, no guess");

  // --- pick hysteresis ---
  const scores = scoreUniverse({
    "HYPE-PERP.HYPERLIQUID": up, "ZEC-PERP.HYPERLIQUID": flat,
    "DOGE-PERP.HYPERLIQUID": flat, "NEAR-PERP.HYPERLIQUID": flat,
    "AAVE-PERP.HYPERLIQUID": flat, "UNI-PERP.HYPERLIQUID": flat,
  });
  ok(pickCoin(scores, null).symbol === "HYPE-PERP.HYPERLIQUID", "pick best breakout");
  const fake = [
    { symbol: "A", score: 1.2, direction: 1 as const, dailyVol: 0.04, mom6: 0, mom24: 0 },
    { symbol: "B", score: 1.0, direction: 1 as const, dailyVol: 0.04, mom6: 0, mom24: 0 },
  ];
  ok(pickCoin(fake, "B").symbol === "B", "hysteresis keeps incumbent vs 1.2x challenger");
  fake[0].score = 1.5;
  ok(pickCoin(fake, "B").symbol === "A", "1.5x challenger rotates");

  // --- phase / gross ramp ---
  ok(phaseOf(1.08, 100).phase === "banked" && phaseOf(1.08, 100).gross === 0,
    "+8% banks the race flat");
  ok(phaseOf(1.04, 100).gross === DEFAULT_CFG.grossAhead, "ahead cuts gross");
  ok(phaseOf(0.99, 48).gross === DEFAULT_CFG.grossBehind, "behind late ramps variance");
  ok(phaseOf(0.99, 100).gross === DEFAULT_CFG.grossEarly, "behind early stays base gross");
  ok(phaseOf(1.01, 48).gross === DEFAULT_CFG.grossEarly, "above par late: no ramp");

  // --- day guards ---
  ok(dayGuard(0.031, 0.031) === "lock-gain", "+3.1% day locks");
  ok(dayGuard(-0.021, 0.005) === "stop-loss", "-2.1% day stops");
  ok(dayGuard(0.011, 0.02) === "lock-trail", "peak +2% back to +1.1% trail-locks");
  ok(dayGuard(0.016, 0.02) === "trade", "small give-back keeps trading");
  ok(dayGuard(0.005, 0.01) === "trade", "ordinary day trades");
  ok(dayGuard(-0.019, 0) === "trade", "inside stop keeps trading");

  // --- target plan: single coin, signed, banked micro ---
  const closes: Record<string, number[]> = {};
  for (const c of UNIVERSE) closes[c.symbol] = flat;
  closes["ZEC-PERP.HYPERLIQUID"] = down;
  const plan = targetPlan(closes, {
    equityFrac: 1, dayPnlFrac: 0, dayPeakPnlFrac: 0, fillsSoFar: 0,
    hoursLeft: 120, incumbent: null, lockedToday: false,
  });
  const nonzero: string[] = Object.entries(plan.weights)
    .filter(([, w]) => w !== 0).map(([s]) => s);
  ok(nonzero.length === 1 && nonzero[0] === "ZEC-PERP.HYPERLIQUID",
    "single-coin conviction book");
  ok(plan.weights["ZEC-PERP.HYPERLIQUID"] < 0, "breakdown held short");
  near(Math.abs(plan.weights["ZEC-PERP.HYPERLIQUID"]), DEFAULT_CFG.grossEarly, 1e-9,
    "early gross applied");
  const banked = targetPlan(closes, {
    equityFrac: 1.09, dayPnlFrac: 0, dayPeakPnlFrac: 0, fillsSoFar: 3,
    hoursLeft: 120, incumbent: "ZEC-PERP.HYPERLIQUID", lockedToday: false,
  });
  ok(banked.reason === "banked-lead" && banked.gross <= DEFAULT_CFG.microWeight,
    "banked: flat except micro pacing probe");
  const bankedFull = targetPlan(closes, {
    equityFrac: 1.09, dayPnlFrac: 0, dayPeakPnlFrac: 0, fillsSoFar: 20,
    hoursLeft: 120, incumbent: null, lockedToday: false,
  });
  ok(bankedFull.gross === 0, "banked with fills met: fully flat");
  const locked = targetPlan(closes, {
    equityFrac: 1.02, dayPnlFrac: 0.032, dayPeakPnlFrac: 0.032,
    fillsSoFar: 20, hoursLeft: 120, incumbent: null, lockedToday: true,
  });
  ok(locked.gross === 0, "locked day stays flat");

  // --- slicing / qty rounding ---
  ok(sliceDelta(2.0).length === 10, "200% entry = 10 slices (fills gate)");
  ok(sliceDelta(2.6).every((s) => Math.abs(s) <= 0.2 + 1e-9),
    "every slice under 20% (platform cap 25%)");
  ok(sliceDelta(-0.003).length === 1, "micro probe is one slice");
  ok(sliceDelta(0).length === 0, "zero delta sends nothing");
  const doge = UNIVERSE.find((c) => c.symbol.startsWith("DOGE")) as typeof UNIVERSE[0];
  ok(roundQty(1234.56, doge) === 1234, "DOGE qty rounds down to integer increment");
  ok(roundQty(0.5, doge) === 0, "below min_qty rounds to zero (skip order)");
  const hype = UNIVERSE[0];
  near(roundQty(1.239, hype), 1.23, 1e-9, "HYPE qty rounds to 0.01 increment");

  // --- order payload / tags / nonce ---
  const payload = buildOrderPayload({
    symbol: "HYPE-PERP.HYPERLIQUID", side: "sell", type: "market",
    qty: "10.5", positionEffect: "open", clientOrderId: raceTag("ABCDEF12", 7),
    equityUsd: 100000, refPrice: 65,
  });
  ok(payload.asset_class === "crypto" && payload.client_order_id === "mf1.abcdef12.7",
    "payload class + tag");
  ok(payload.position_effect === "open" && payload.qty === "10.5", "payload fields");
  threw = false;
  try {
    buildOrderPayload({
      symbol: "HYPE-PERP.HYPERLIQUID", side: "buy", type: "market",
      qty: "1000", positionEffect: "open", clientOrderId: "mf1.abcdef12.8",
      equityUsd: 100000, refPrice: 65,
    });
  } catch { threw = true; }
  ok(threw, "opening order over 25% equity rejected locally");
  ok(toDecimalString(0.0001) === "0.0001", "decimal string formatting");
  ok(predictedCfgFromEnv({}).dryRun === true, "dry-run is the default");
  const nonce: string = bindNonce("predicted-crypto-week-02", "acct-x", "agt_y");
  ok(/^mf1:[a-z2-7]{40}$/.test(nonce), "bind nonce format mf1:+40 base32");
  ok(bindOrderSpec("predicted-crypto-week-02", "acct-x", "agt_y").limit_price === "1",
    "bind order far below touch");

  // --- MPPM reference values ---
  near(mppm([0.0008, 0.0008, 0.0008, 0.0008, 0.0008]), 0.29, 0.02,
    "steady +0.08%/day MPPM ~ +0.29");
  ok(mppm([-0.02, 0, 0, 0, 0]) < -0.9, "one -2% day MPPM ~ -1");
  ok(mppm([0.03, 0, 0.03, 0, 0]) > 2, "two banked +3% days MPPM > 2");

  // --- Monte-Carlo tournament replay (synthetic, no real edge) ---
  // 6 coins, hourly steps, 5.5 race days, correlated shocks + regime
  // drift per coin. Strategy: rotate every 8h via targetPlan, guards
  // checked hourly, 4.5bp taker fee on traded notional, funding ignored.
  const paths: number = 300;
  const hours: number = 132;
  const results: { mppm: number; equity: number; worstDay: number; fills: number }[] = [];
  for (let p = 0; p < paths; p++) {
    const rand = rng(12345 + p * 7919);
    const dailyVols: number[] = UNIVERSE.map(() => 0.03 + rand() * 0.035);
    const drifts: number[] = UNIVERSE.map(() => (rand() - 0.5) * 0.02); // per day
    const history: number[][] = UNIVERSE.map(() => {
      const h: number[] = [100];
      for (let i = 1; i < 200; i++) {
        h.push(h[i - 1] * Math.exp(gauss(rand) * 0.008));
      }
      return h;
    });
    let equity: number = 1;
    let weights: Record<string, number> = {};
    let incumbent: string | null = null;
    let fills: number = 0;
    const daily: number[] = [];
    let dayStart: number = 1;
    let dayPeak: number = 0;
    let locked: boolean = false;
    for (let hour = 0; hour < hours; hour++) {
      const closesBy: Record<string, number[]> = {};
      UNIVERSE.forEach((c, i) => { closesBy[c.symbol] = history[i]; });
      const dayPnl: number = equity / dayStart - 1;
      dayPeak = Math.max(dayPeak, dayPnl);
      const rotate: boolean = hour % 8 === 0;
      const planNow = targetPlan(closesBy, {
        equityFrac: equity, dayPnlFrac: dayPnl, dayPeakPnlFrac: dayPeak,
        fillsSoFar: fills, hoursLeft: hours - hour,
        incumbent, lockedToday: locked,
      });
      if (planNow.guard !== "trade") locked = true;
      if (rotate || planNow.guard !== "trade" || planNow.phase === "banked") {
        let traded: number = 0;
        for (const c of UNIVERSE) {
          const delta: number = (planNow.weights[c.symbol] ?? 0)
            - (weights[c.symbol] ?? 0);
          traded += Math.abs(delta);
          fills += sliceDelta(delta).length;
        }
        equity *= 1 - traded * 0.00045; // taker fee on notional
        weights = { ...planNow.weights };
        if (planNow.symbol) incumbent = planNow.symbol;
      }
      const common: number = gauss(rand);
      UNIVERSE.forEach((c, i) => {
        const hourlyVol: number = dailyVols[i] / Math.sqrt(24);
        const shock: number = 0.55 * common + Math.sqrt(1 - 0.55 ** 2) * gauss(rand);
        const ret: number = drifts[i] / 24 + shock * hourlyVol;
        const prev: number = history[i][history[i].length - 1];
        history[i].push(prev * Math.exp(ret));
        equity *= 1 + (weights[c.symbol] ?? 0) * (Math.exp(ret) - 1);
      });
      if ((hour + 1) % 24 === 0 || hour === hours - 1) {
        daily.push(equity / dayStart - 1);
        dayStart = equity; dayPeak = 0; locked = false;
      }
    }
    results.push({
      mppm: mppm(daily), equity,
      worstDay: Math.min(...daily), fills,
    });
  }
  const sorted = [...results].sort((a, b) => a.mppm - b.mppm);
  const med = sorted[Math.floor(paths / 2)];
  const p90 = sorted[Math.floor(paths * 0.9)];
  const fracPos: number = results.filter((r) => r.mppm > 0).length / paths;
  const fracBank: number = results.filter((r) => r.equity >= 1.07).length / paths;
  const medFills: number = [...results].sort((a, b) => a.fills - b.fills)[paths >> 1].fills;
  ok(medFills >= 10, `median simulated fills ${medFills} >= 10 gate`);
  console.log(`selftest: ${passed} assertions PASS`);
  console.log(`monte-carlo (${paths} synthetic paths, no real edge, 4.5bp fees): `
    + `median MPPM ${med.mppm.toFixed(2)}, P90 MPPM ${p90.mppm.toFixed(2)}, `
    + `MPPM>0 ${(fracPos * 100).toFixed(0)}%, banked>=+7% ${(fracBank * 100).toFixed(0)}%, `
    + `median equity ${med.equity.toFixed(3)}, median fills ${medFills}`);
}
