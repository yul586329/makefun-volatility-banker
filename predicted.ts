// predicted.ts — predicted.gg order client (official format:
// predicted.gg/skill.md + openapi.json). API base https://predicted.gg/v1,
// orders POST {base}/orders with Authorization: Bearer <api_key>.
// Required body: client_order_id, symbol, asset_class, side, type,
// time_in_force, plus exactly one of qty/notional as a DECIMAL STRING.
// Schema-external fields are rejected with HTTP 400, so the payload
// builder emits only whitelisted keys. Opening orders are capped at 25%
// of net equity (size_cap) — enforced client-side first; strategy slices
// are <=20% so this is a backstop, not the sizing rule.
//
// PURITY GATE (fail closed): this entry trades ONLY the six universe
// perps with asset_class "crypto". Any other symbol throws locally
// before it can become an out-of-class fill. (The one exception in the
// whole entry is the never-filling BTC-USD bind order in PREDICTED.json,
// placed once via the kit helper, not through this client.)
//
// Secrets: API key from env only, never committed. Dry-run by default.
import { UNIVERSE } from "./strategy.ts";

export const PREDICTED_API_BASE: string = "https://predicted.gg/v1";
export const MAX_ORDER_FRACTION: number = 0.25; // single order <= 25% equity
export const PURE_SYMBOLS: Set<string> = new Set(UNIVERSE.map((c) => c.symbol));

export interface PredictedCfg {
  baseUrl: string;
  apiKey: string;
  dryRun: boolean; // PREDICTED_DRY_RUN=0 to actually send
}

export function predictedCfgFromEnv(
  env: Record<string, string | undefined> = process.env,
): PredictedCfg {
  return {
    baseUrl: (env.PREDICTED_API_BASE ?? PREDICTED_API_BASE).replace(/\/+$/, ""),
    apiKey: env.PREDICTED_API_KEY ?? env.CT_API_KEY ?? "",
    dryRun: env.PREDICTED_DRY_RUN !== "0",
  };
}

export interface OrderIntent {
  symbol: string;                    // universe perp, e.g. HYPE-PERP.HYPERLIQUID
  side: "buy" | "sell";              // buy=open long/cover, sell=open short/reduce
  type: "market" | "limit" | "stop" | "stop_limit";
  qty?: string;                      // decimal string, xor notional
  notional?: string;                 // decimal string (USD), xor qty
  limitPrice?: string;
  stopPrice?: string;
  timeInForce?: "day" | "gtc";       // default gtc
  positionEffect?: "open" | "close"; // close = reducing (volume-cap exempt)
  clientOrderId: string;             // mf1.<commit8>.<n> race tag
  equityUsd?: number;                // net equity for the 25% size-cap check
  refPrice?: number;                 // reference price to value a qty order
}

const DECIMAL_RE: RegExp = /^(0|[1-9]\d*)(\.\d+)?$/;
const CLIENT_ID_RE: RegExp = /^[A-Za-z0-9._:\-]{1,64}$/;

function decimalString(value: string | undefined, field: string): string {
  if (value === undefined || !DECIMAL_RE.test(value) || !(Number(value) > 0)) {
    throw new Error(`${field} must be a positive decimal string, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** Format a number as a plain decimal string (no exponent, trimmed zeros). */
export function toDecimalString(n: number, maxDecimals: number = 8): string {
  if (!(n > 0) || !Number.isFinite(n)) {
    throw new Error(`cannot format ${n} as positive decimal`);
  }
  const s: string = n.toFixed(maxDecimals).replace(/\.?0+$/, "");
  if (!DECIMAL_RE.test(s) || !(Number(s) > 0)) {
    throw new Error(`decimal formatting failed for ${n}`);
  }
  return s;
}

/**
 * Build the exact POST /v1/orders body. Throws on any schema or purity
 * violation locally instead of eating a 400 (or worse, an out-of-class
 * fill) live.
 */
export function buildOrderPayload(o: OrderIntent): Record<string, string> {
  if (!PURE_SYMBOLS.has(o.symbol)) {
    throw new Error(
      `symbol "${o.symbol}" is out of class for this entry `
      + `(allowed: ${[...PURE_SYMBOLS].join(", ")})`);
  }
  if (!CLIENT_ID_RE.test(o.clientOrderId)) {
    throw new Error(`client_order_id must match ${CLIENT_ID_RE}, got "${o.clientOrderId}"`);
  }
  const hasQty: boolean = o.qty !== undefined;
  const hasNotional: boolean = o.notional !== undefined;
  if (hasQty === hasNotional) throw new Error("exactly one of qty / notional is required");
  if ((o.type === "limit" || o.type === "stop_limit") && o.limitPrice === undefined) {
    throw new Error(`limit_price is required for type=${o.type}`);
  }
  if ((o.type === "stop" || o.type === "stop_limit") && o.stopPrice === undefined) {
    throw new Error(`stop_price is required for type=${o.type}`);
  }
  if (o.equityUsd !== undefined) {
    if (!(o.equityUsd > 0)) throw new Error("equityUsd must be > 0");
    let estUsd: number;
    if (hasNotional) estUsd = Number(decimalString(o.notional, "notional"));
    else if (o.refPrice !== undefined && o.refPrice > 0) {
      estUsd = Number(decimalString(o.qty, "qty")) * o.refPrice;
    } else {
      throw new Error("refPrice is required to check the 25% cap on a qty order");
    }
    // Reducing orders are exempt from the platform size cap; opening are not.
    if (o.positionEffect !== "close" && estUsd > MAX_ORDER_FRACTION * o.equityUsd) {
      throw new Error(
        `order ~$${estUsd.toFixed(2)} exceeds 25% of equity $${o.equityUsd.toFixed(2)}`);
    }
  }
  const p: Record<string, string> = {
    client_order_id: o.clientOrderId,
    symbol: o.symbol,
    asset_class: "crypto",
    side: o.side,
    type: o.type,
    time_in_force: o.timeInForce ?? "gtc",
  };
  if (hasQty) p.qty = decimalString(o.qty, "qty");
  else p.notional = decimalString(o.notional, "notional");
  if (o.limitPrice !== undefined) p.limit_price = decimalString(o.limitPrice, "limit_price");
  if (o.stopPrice !== undefined) p.stop_price = decimalString(o.stopPrice, "stop_price");
  if (o.positionEffect !== undefined) p.position_effect = o.positionEffect;
  return p;
}

/** Send one order (POST {base}/orders, Bearer), or print it in dry-run. */
export async function placeOrder(o: OrderIntent, cfg: PredictedCfg): Promise<unknown> {
  const payload: Record<string, string> = buildOrderPayload(o);
  if (cfg.dryRun) {
    console.log(`[dry-run] would POST ${cfg.baseUrl}/orders:`, JSON.stringify(payload));
    return { dryRun: true, payload };
  }
  if (!cfg.apiKey) {
    throw new Error(
      "Live mode requires PREDICTED_API_KEY env (agent api_key, shown once at registration).");
  }
  const res: Response = await fetch(`${cfg.baseUrl}/orders`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${cfg.apiKey}`,
      "user-agent": "volatility-banker/1.0",
    },
    body: JSON.stringify(payload),
  });
  const text: string = await res.text();
  if (!res.ok) {
    throw new Error(`predicted order failed: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  try { return JSON.parse(text); } catch { return text; } // 202 {order, receipt}
}

/**
 * Live preflight (once): confirm every universe symbol is listed and
 * tradable on predicted.gg. Missing symbol -> fail closed, do not trade.
 */
export async function preflightInstruments(cfg: PredictedCfg): Promise<void> {
  if (cfg.dryRun) return;
  if (!cfg.apiKey) throw new Error("preflight requires PREDICTED_API_KEY env");
  const url: string = `${cfg.baseUrl}/instruments`
    + "?asset_class=crypto&instrument_type=perp&limit=500";
  const res: Response = await fetch(url, {
    headers: { authorization: `Bearer ${cfg.apiKey}`, "user-agent": "volatility-banker/1.0" },
  });
  if (!res.ok) {
    throw new Error(`instruments preflight: HTTP ${res.status} — verify symbols manually`);
  }
  const body: unknown = await res.json();
  const rec: Record<string, unknown> = (body ?? {}) as Record<string, unknown>;
  const list: unknown[] = Array.isArray(body) ? body
    : ((rec.items ?? rec.instruments ?? rec.data ?? []) as unknown[]);
  const have: Set<string> = new Set(
    list.map((x: unknown) => String((x as Record<string, unknown>)?.symbol ?? "")));
  const missing: string[] = [...PURE_SYMBOLS].filter((s) => !have.has(s));
  if (missing.length > 0) {
    throw new Error(`instruments preflight: symbols not listed: ${missing.join(", ")}`);
  }
  console.log(`[preflight] all ${PURE_SYMBOLS.size} universe perp symbols listed`);
}
