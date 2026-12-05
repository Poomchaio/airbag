// "Test it here" (F5 public demo): pure logic shared by the button gating (client) and the demo API (server).
// No Vite / DOM / node imports, so `node --test` runs it directly.
import { formatUnits, maxUint256, type Address } from "viem";

export const DEMO_ACTIONS = ["reset", "crash_step", "wick", "recover", "agent_tick", "liquidate_twin", "liquidate_airbag"] as const;
export type DemoAction = (typeof DEMO_ACTIONS)[number];
export const isDemoAction = (v: unknown): v is DemoAction => typeof v === "string" && (DEMO_ACTIONS as readonly string[]).includes(v);

// Seed state (contracts/script/Seed.s.sol). Prices have 8 decimals, mWETH 18, mUSDC 6.
export const SEED_PRICE = 3000n * 10n ** 8n;
export const USDC_PRICE = 10n ** 8n;
export const CRASH_FLOOR = 1800n * 10n ** 8n; // 40% below seed: the unguarded twin reaches HF 0.96
export const WICK_PRICE = (SEED_PRICE * 85n) / 100n; // -15%
export const COLL = 10n * 10n ** 18n;
export const DEBT = 15_000n * 10n ** 6n;
export const IDLE_USDC = 2_000n * 10n ** 6n;
export const IDLE_WETH = 2n * 10n ** 18n;
export const LIQUIDATOR_USDC = 100_000n * 10n ** 6n;
/** Seconds between two price changes or resets (any judge): bounds owner txs and lets the agent react. */
export const PRICE_COOLDOWN_S = 30;
/** Seconds between agent ticks on the agent's HCS topic (any instance): bounds LLM quota and HCS fees. */
export const AGENT_TICK_GAP_S = 20;
/** The demo server refuses to sign while the signer holds less than this (relay balances are 18-decimal weibars), so the owner keeps enough to step in. */
export const MIN_SIGNER_HBAR = 30n * 10n ** 18n;
export const BUDGET_REFUSAL = "Demo budget used up for now: the demo account is low on testnet HBAR. Please try again later.";
export const budgetOk = (balance: bigint) => balance >= MIN_SIGNER_HBAR;

/**
 * Cross-site gate for POST /api/demo (a text/plain form or fetch from another site is a CORS "simple request" and
 * would reach the handler). Undefined = allowed. Requests without browser headers (curl) pass: this stops drive-by
 * pages, not scripts, which the onchain checks bound anyway.
 */
export function requestGate(h: { contentType?: string; secFetchSite?: string; origin?: string; host?: string }): string | undefined {
  if (!h.contentType?.toLowerCase().startsWith("application/json")) return "Content-Type must be application/json.";
  if (h.secFetchSite && h.secFetchSite !== "same-origin") return "Cross-site requests are not allowed.";
  if (h.origin) {
    let host: string | undefined;
    try {
      host = new URL(h.origin).host;
    } catch {
      host = undefined;
    }
    if (!host || host !== h.host) return "Cross-site requests are not allowed.";
  }
  return undefined;
}

/** Next crash step: -10%, clamped at the floor. Null = already at or below the floor (refuse). */
export function crashTarget(price: bigint): bigint | null {
  if (price <= CRASH_FLOOR) return null;
  const next = (price * 9n) / 10n;
  return next < CRASH_FLOOR ? CRASH_FLOOR : next;
}

export type Target = "oracle" | "wallet" | "pool" | "mWETH" | "mUSDC";
export type Call = { label: string; to: Target; fn: string; args: readonly unknown[] };

export type ResetState = {
  wethPrice: bigint;
  usdcPrice: bigint;
  wallet: { coll: bigint; debt: bigint; idleWeth: bigint; idleUsdc: bigint; paused: boolean; spentWeth: bigint; spentUsdc: bigint };
  /** The twin's position, only when the twin is the owner's own account (testnet + anvil); else it is not ours to reset. */
  twin?: { coll: bigint; debt: bigint };
  liquidatorUsdc: bigint;
};
export type ResetAddrs = { wallet: Address; pool: Address; owner: Address; liquidator: Address; mWETH: Address; mUSDC: Address };

const amt = (v: bigint, d: number) => Number(formatUnits(v, d)).toLocaleString("en-US", { maximumFractionDigits: 4 });
const weth = (v: bigint) => `${amt(v, 18)} mWETH`;
const usdc = (v: bigint) => `${amt(v, 6)} mUSDC`;

/**
 * Seed.s.sol as a list of owner calls, same order and semantics, skipping what is already satisfied: prices
 * $3000 / $1; wallet position 10 mWETH / 15k mUSDC (add collateral, repay extra debt, pull extra collateral, borrow
 * missing debt, so HF only drops at the last step); wallet idle 2k mUSDC / 2 mWETH (extra back to the owner);
 * unpause; reset the agent's spend counters; liquidator topped up to 100k mUSDC; the twin's position. Empty = fresh.
 * The risk profile is never touched. Idle balances are projected through the position steps (a borrow lands in the
 * wallet, pulled collateral too), so the plan needs no re-read halfway.
 */
export function planReset(s: ResetState, a: ResetAddrs): Call[] {
  const out: Call[] = [];
  if (s.wethPrice !== SEED_PRICE) out.push({ label: "Set mWETH price to $3,000.00", to: "oracle", fn: "setPrice", args: [a.mWETH, SEED_PRICE] });
  if (s.usdcPrice !== USDC_PRICE) out.push({ label: "Set mUSDC price to $1.00", to: "oracle", fn: "setPrice", args: [a.mUSDC, USDC_PRICE] });

  const w = s.wallet;
  let idleWeth = w.idleWeth;
  let idleUsdc = w.idleUsdc;
  if (w.coll < COLL) {
    const d = COLL - w.coll;
    out.push({ label: `Mint ${weth(d)} to the wallet`, to: "mWETH", fn: "mint", args: [a.wallet, d] });
    out.push({ label: `Wallet deposits ${weth(d)} collateral`, to: "wallet", fn: "openPosition", args: [a.pool, a.mWETH, d, a.mUSDC, 0n] });
  }
  if (w.debt > DEBT) {
    const d = w.debt - DEBT;
    out.push({ label: `Mint ${usdc(d)} to the wallet`, to: "mUSDC", fn: "mint", args: [a.wallet, d] });
    out.push({ label: `Wallet repays ${usdc(d)} extra debt`, to: "wallet", fn: "ownerRepay", args: [a.pool, a.mUSDC, d] });
  }
  if (w.coll > COLL) {
    const d = w.coll - COLL;
    out.push({ label: `Wallet withdraws ${weth(d)} extra collateral`, to: "wallet", fn: "ownerWithdrawCollateral", args: [a.pool, a.mWETH, d] });
    idleWeth += d;
  }
  if (w.debt < DEBT) {
    const d = DEBT - w.debt;
    out.push({ label: `Wallet borrows ${usdc(d)} back`, to: "wallet", fn: "openPosition", args: [a.pool, a.mWETH, 0n, a.mUSDC, d] });
    idleUsdc += d;
  }
  const setIdle = (token: "mUSDC" | "mWETH", bal: bigint, target: bigint, fmt: (v: bigint) => string) => {
    if (bal < target) out.push({ label: `Mint ${fmt(target - bal)} idle to the wallet`, to: token, fn: "mint", args: [a.wallet, target - bal] });
    else if (bal > target) out.push({ label: `Wallet returns ${fmt(bal - target)} idle to the owner`, to: "wallet", fn: "withdraw", args: [a[token], bal - target, a.owner] });
  };
  setIdle("mUSDC", idleUsdc, IDLE_USDC, usdc);
  setIdle("mWETH", idleWeth, IDLE_WETH, weth);
  if (w.paused) out.push({ label: "Unpause the wallet", to: "wallet", fn: "unpause", args: [] });
  if (w.spentUsdc > 0n) out.push({ label: "Reset the agent's mUSDC daily spend", to: "wallet", fn: "resetSpent", args: [a.mUSDC] });
  if (w.spentWeth > 0n) out.push({ label: "Reset the agent's mWETH daily spend", to: "wallet", fn: "resetSpent", args: [a.mWETH] });
  if (s.liquidatorUsdc < LIQUIDATOR_USDC) {
    out.push({ label: `Top up the liquidator with ${usdc(LIQUIDATOR_USDC - s.liquidatorUsdc)}`, to: "mUSDC", fn: "mint", args: [a.liquidator, LIQUIDATOR_USDC - s.liquidatorUsdc] });
  }

  const t = s.twin;
  if (t) {
    if (t.coll < COLL) {
      const d = COLL - t.coll;
      out.push({ label: `Mint ${weth(d)} to the twin`, to: "mWETH", fn: "mint", args: [a.owner, d] });
      out.push({ label: "Twin approves mWETH to the pool", to: "mWETH", fn: "approve", args: [a.pool, d] });
      out.push({ label: `Twin deposits ${weth(d)} collateral`, to: "pool", fn: "deposit", args: [a.mWETH, d, a.owner, 0] });
    }
    if (t.debt > DEBT) {
      const d = t.debt - DEBT;
      out.push({ label: `Mint ${usdc(d)} to the twin`, to: "mUSDC", fn: "mint", args: [a.owner, d] });
      out.push({ label: "Twin approves mUSDC to the pool", to: "mUSDC", fn: "approve", args: [a.pool, d] });
      out.push({ label: `Twin repays ${usdc(d)} extra debt`, to: "pool", fn: "repay", args: [a.mUSDC, d, 2n, a.owner] });
    }
    if (t.coll > COLL) out.push({ label: `Twin withdraws ${weth(t.coll - COLL)} extra collateral`, to: "pool", fn: "withdraw", args: [a.mWETH, t.coll - COLL, a.owner] });
    if (t.debt < DEBT) out.push({ label: `Twin borrows ${usdc(DEBT - t.debt)} back`, to: "pool", fn: "borrow", args: [a.mUSDC, DEBT - t.debt, 2n, 0, a.owner] });
  }
  return out;
}

/** Liquidator approves the pool once for everything (like `sim.sh liquidate`). */
export const LIQUIDATOR_APPROVAL = maxUint256;

// ---- Client: which buttons the current snapshot allows (undefined = enabled, string = why not) ----

const EPS = 1e-6;
export type Gates = Partial<Record<"crash" | "wick" | "recover" | "liquidateTwin", string>>;

export function demoGates(p: { wethPrice: number; twinHf: number; twinLiquidated?: boolean }): Gates {
  const seed = Number(SEED_PRICE) / 1e8;
  const floor = Number(CRASH_FLOOR) / 1e8;
  const atSeed = Math.abs(p.wethPrice - seed) < EPS;
  return {
    crash: p.wethPrice <= floor + EPS ? "Price is already at the $1,800 floor (-40%). Reset to start over." : undefined,
    wick: atSeed ? undefined : "A wick starts from $3,000. Recover or reset first.",
    recover: atSeed ? "Price is already $3,000." : undefined,
    liquidateTwin: p.twinHf < 1 ? undefined : p.twinLiquidated ? "Twin already liquidated. Reset to run again." : "Twin HF is 1 or above: crash the price first.",
  };
}

// ---- API contract (POST /api/demo {action}) ----

/** Subset of the agent's OneShotResult the panel shows (agent/src/tick.ts). */
export type AgentResult = {
  hf: number;
  priceUsd: number;
  uniswapPrice?: number;
  oracleDivergence: boolean;
  triggers: string[];
  paused: boolean;
  decision?: { kind: string; source: string; action: string; amount: string; reasoning: string; verdict: string; reasoningHash: string };
  tx?: { hash?: string; status: string; hfAfter?: number };
  reason: string;
  agentLog: "hcs" | "file";
  hcsSeqs: { type: string; seq: number }[];
  hcsPending: number;
  ms: number;
};

export type DemoResponse = {
  ok: boolean;
  action: DemoAction | "unknown";
  txs: { label: string; hash: string }[];
  /** One line for people: what happened (e.g. reset summary, simulated liquidation outcome). */
  note?: string;
  agent?: AgentResult;
  /** The price change landed but the agent tick failed (e.g. RPC read error). */
  agentError?: string;
  /** Nothing (more) was sent on purpose: no-op, cooldown, or the pool said no. */
  refused?: string;
  error?: string;
};
