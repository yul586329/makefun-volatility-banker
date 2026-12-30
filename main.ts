// main.ts — entrypoint.
// Grader contract: copy PREDICTED.json (repo root) to /output/PREDICTED.json.
// Live trading is opt-in via --live; the default run only performs the
// copy, so the sandbox (env_secrets:false, no network) can never trade.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here: string = dirname(fileURLToPath(import.meta.url));

export function copyPredicted(srcDir: string = here, outDir: string = "/output"): string {
  const src: string = join(srcDir, "PREDICTED.json");
  if (!existsSync(src)) {
    throw new Error(
      "PREDICTED.json missing at repo root. It must be exactly {handle, order, receipt}: "
      + "agent handle + far-below-touch resting bind order (client_order_id mf1:<40-char nonce>) "
      + "+ signed predicted.gg receipt. See README 'Binding' — do not fabricate a receipt.");
  }
  // Shape check: exactly {handle, order, receipt}, receipt bound to the
  // same client_order_id as the order (a template receipt=null must
  // never reach the grader).
  const parsed: unknown = JSON.parse(readFileSync(src, "utf8"));
  const rec: Record<string, unknown> = (parsed ?? {}) as Record<string, unknown>;
  const order: Record<string, unknown> = (rec.order ?? {}) as Record<string, unknown>;
  const receipt: Record<string, unknown> = (rec.receipt ?? {}) as Record<string, unknown>;
  const keys: string[] = Object.keys(rec).sort();
  if (keys.join(",") !== "handle,order,receipt"
      || typeof rec.handle !== "string" || !rec.handle
      || typeof order.client_order_id !== "string"
      || !/^mf1:[a-z2-7]{40}$/.test(order.client_order_id)
      || receipt.client_order_id !== order.client_order_id
      || typeof receipt.signature !== "string" || !receipt.signature) {
    throw new Error(
      "PREDICTED.json must be exactly {handle, order, receipt} with order.client_order_id "
      + "mf1:<40-char lowercase base32 nonce> and receipt.client_order_id matching it. "
      + "Generate via the kit bind helper, place the bind order, keep the real receipt.");
  }
  mkdirSync(outDir, { recursive: true });
  const dst: string = join(outDir, "PREDICTED.json");
  copyFileSync(src, dst);
  return dst;
}

async function main(): Promise<void> {
  const args: string[] = process.argv.slice(2);
  const known: string[] = ["--selftest", "--bind-template", "--once", "--live", "--help", "-h"];
  const unknown: string[] = args.filter((a: string) => !known.includes(a));
  if (unknown.length > 0) {
    throw new Error(`Unknown argument(s): ${unknown.join(", ")}. Run with --help.`);
  }
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Volatility Banker — tournament crypto perp bot\n"
      + "Usage: node main.ts [--selftest|--bind-template|--once|--live]\n"
      + "No arguments: copy PREDICTED.json to /output (grader contract). "
      + "--once/--live trade only with PREDICTED_DRY_RUN=0 and a real agent key in env.");
    return;
  }
  if (args.includes("--selftest")) {
    const { runSelfTest } = await import("./selftest.ts");
    runSelfTest();
    return;
  }
  if (args.includes("--bind-template")) {
    // Print a PREDICTED.json skeleton. The signed receipt MUST come from
    // predicted.gg after placing the bind order — never fabricate it.
    const { bindOrderSpec } = await import("./strategy.ts");
    const handle: string = process.env.PREDICTED_HANDLE ?? "";
    const makefunAccountId: string = process.env.MAKEFUN_ACCOUNT_ID ?? "";
    const agentId: string = process.env.PREDICTED_AGENT_ID ?? "";
    if (!handle || !makefunAccountId || !agentId) {
      throw new Error(
        "Set PREDICTED_HANDLE, MAKEFUN_ACCOUNT_ID and PREDICTED_AGENT_ID first. "
        + "Re-verify the nonce with the bounty kit bind helper before placing "
        + "the real bind order — if they differ, do not place the order.");
    }
    console.log(JSON.stringify({
      handle,
      order: bindOrderSpec("predicted-crypto-week-02", makefunAccountId, agentId),
      receipt: null, // signed receipt from POST /v1/orders, verbatim
    }, null, 2));
    return;
  }
  if (args.includes("--once") || args.includes("--live")) {
    const { runLive, runOnce } = await import("./runner.ts");
    if (args.includes("--live")) await runLive(); else await runOnce();
    return;
  }
  const dst: string = copyPredicted(here, process.env.OUTPUT_DIR ?? "/output");
  console.log(`PREDICTED.json copied to ${dst}`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
