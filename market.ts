// market.ts — public market data (predicted.gg provides no quotes).
// Hyperliquid public info API needs no key; perp fills on predicted.gg are
// priced off the Hyperliquid book, so signal source == fill source.
//   POST {base}/info {"type":"candleSnapshot","req":{coin,interval,...}}
//   POST {base}/info {"type":"metaAndAssetCtxs"} -> funding per coin
export interface MarketCfg { baseUrl: string; interval: string; limit: number }

export function marketCfgFromEnv(
  env: Record<string, string | undefined> = process.env,
): MarketCfg {
  return {
    baseUrl: env.MARKET_BASE_URL ?? "https://api.hyperliquid.xyz",
    interval: env.MARKET_INTERVAL ?? "1h",
    limit: Number(env.MARKET_LIMIT ?? 200),
  };
}

/** predicted.gg perp symbol (HYPE-PERP.HYPERLIQUID) -> Hyperliquid coin. */
export function hlCoin(symbol: string): string {
  const m: RegExpMatchArray | null = symbol.match(/^([A-Z0-9]+)-PERP\.HYPERLIQUID$/);
  if (!m) {
    throw new Error(
      `unsupported perp symbol for quotes: ${symbol} (expected e.g. HYPE-PERP.HYPERLIQUID)`);
  }
  return m[1];
}

async function hlInfo(cfg: MarketCfg, body: Record<string, unknown>): Promise<unknown> {
  const res: Response = await fetch(`${cfg.baseUrl}/info`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "volatility-banker/1.0" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`hyperliquid info: HTTP ${res.status}`);
  return res.json();
}

/** Fetch hourly closes for one perp symbol. Throws on HTTP/parse errors. */
export async function fetchCloses(
  symbol: string, cfg: MarketCfg, nowMs: number = Date.now(),
): Promise<number[]> {
  const hourMs: number = 3600000;
  const rows: unknown = await hlInfo(cfg, {
    type: "candleSnapshot",
    req: {
      coin: hlCoin(symbol), interval: cfg.interval,
      startTime: nowMs - cfg.limit * hourMs, endTime: nowMs,
    },
  });
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(`market data ${symbol}: empty response`);
  }
  // HL candle row: {t,T,s,i,o,c,h,l,v,n} — c = close (string)
  const closes: number[] = rows.map((r: unknown) => Number((r as Record<string, unknown>).c));
  if (closes.some((c: number) => !(c > 0))) {
    throw new Error(`market data ${symbol}: non-positive close`);
  }
  return closes;
}

export async function fetchAllCloses(
  symbols: string[], cfg: MarketCfg,
): Promise<Record<string, number[]>> {
  const out: Record<string, number[]> = {};
  for (const s of symbols) out[s] = await fetchCloses(s, cfg);
  return out;
}

/**
 * Annualized funding rate per symbol (hourly rate * 24 * 365).
 * Positive funding: longs pay shorts. Missing coin -> NaN (log only;
 * at 200% gross a 0.00125%/h funding is 0.06%/day of equity, real but
 * second-order next to the +3%/-2% day barriers).
 */
export async function fetchFundingAnn(
  symbols: string[], cfg: MarketCfg,
): Promise<Record<string, number>> {
  const data: unknown = await hlInfo(cfg, { type: "metaAndAssetCtxs" });
  if (!Array.isArray(data) || data.length < 2) {
    throw new Error("hyperliquid metaAndAssetCtxs: unexpected shape");
  }
  const universe: unknown = (data[0] as Record<string, unknown>).universe;
  const ctxs: unknown = data[1];
  if (!Array.isArray(universe) || !Array.isArray(ctxs)) {
    throw new Error("hyperliquid metaAndAssetCtxs: unexpected shape");
  }
  const byCoin: Record<string, number> = {};
  universe.forEach((u: unknown, i: number) => {
    const name: unknown = (u as Record<string, unknown>).name;
    const funding: unknown = (ctxs[i] as Record<string, unknown> | undefined)?.funding;
    if (typeof name === "string" && funding !== undefined) {
      byCoin[name] = Number(funding) * 24 * 365;
    }
  });
  const out: Record<string, number> = {};
  for (const s of symbols) out[s] = byCoin[hlCoin(s)] ?? NaN;
  return out;
}
