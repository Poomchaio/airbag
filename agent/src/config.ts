// Agent config. Secrets come from agent/.env (loaded by `node --env-file-if-exists=.env`); everything
// else has a default here and an env override. Contract addresses come from contracts/deployments/<chainId>.json.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Address, Hex } from "viem";

const env = process.env;
/** Positive number from env, else the default: a typo (TICK_SECONDS=abc or 0) must not become a hot loop. */
const num = (name: string, def: number) => {
  const v = Number(env[name]);
  return env[name] && Number.isFinite(v) && v > 0 ? v : def;
};
const https = (url: string) => {
  if (!url.startsWith("https://")) throw new Error(`LLM endpoint must be https: ${url}`); // API keys go in its header
  return url;
};

export const AGENT_DIR = fileURLToPath(new URL("..", import.meta.url));
export const DATA_DIR = env.DATA_DIR ?? `${AGENT_DIR}data`;

export const config = {
  rpcUrl: env.RPC_URL ?? "http://127.0.0.1:8545",
  // EVM signer: EVM_PRIVATE_KEY overrides AGENT_PRIVATE_KEY (use it on anvil with anvil's public account 1 key,
  // so the real agent key never signs local txs). Startup checks the signer equals wallet.agent().
  evmKey: (env.EVM_PRIVATE_KEY ?? env.AGENT_PRIVATE_KEY) as Hex | undefined,

  // Loop and safety knobs (F2). Thresholds are code, not prompt.
  tickSeconds: num("TICK_SECONDS", 15),
  cooldownSeconds: Math.max(10, num("ACTION_COOLDOWN_SECONDS", 60)), // max 1 action per 60s per position; env can't go below 10s
  plannerIntervalSeconds: num("PLANNER_INTERVAL_SECONDS", 60), // planner runs on trigger, at most once per interval
  // After a decision without a tx (hold or rejected), re-plan only if a new trigger appears, HF worsens by
  // replanHfDropPct, or this many minutes pass.
  replanMinutes: num("PLANNER_REPLAN_MINUTES", 10),
  replanHfDropPct: 3,
  // Owner's risk profile lives onchain (wallet.triggerHf / targetHf); these are the fallback when the wallet
  // predates it (read reverts): Balanced preset.
  defaultTriggerHf: 1.5,
  defaultTargetHf: 1.7,
  targetMarginHf: 0.1, // non-emergency actions may not size HF above targetHf + this
  emergencyHf: 1.1, // fixed in code, not owner-settable
  emergencyTargetHf: 1.3,
  hfDropTriggerPct: 10, // HF dropped >10% vs the 15 min high
  divergencePct: 3, // oracle vs Uniswap % move gap
  divergenceMinConfidence: 0.6,
  plannerCapShare: 0.5, // non-emergency actions may use at most this share of the remaining daily cap (headroom for the floor)
  minHfGain: 0.005, // non-emergency actions must lift HF at least this much (stops ever-smaller actions as the cap halves)

  // Planner: "llm" (Groq -> Gemini -> rules), "rules" (no LLM), "off" (no planner, emergency floor only).
  planner: (env.PLANNER ?? "llm") as "llm" | "rules" | "off",
  // NEWS_FILE lines are `source<TAB>text`. Only these sources reach the planner; empty = every source (F2).
  newsSourcesAllowed: (env.NEWS_SOURCES_ALLOWED ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean),
  llmTimeoutMs: num("LLM_TIMEOUT_MS", 20_000),
  llmProviders: [
    {
      name: "groq",
      url: https(env.GROQ_URL ?? "https://api.groq.com/openai/v1/chat/completions"),
      model: env.GROQ_MODEL ?? "openai/gpt-oss-120b",
      key: env.GROQ_API_KEY,
      extra: { reasoning_effort: "low" },
    },
    {
      name: "gemini",
      // Gemini's OpenAI-compatible endpoint, so one adapter serves both providers.
      url: https(env.GEMINI_URL ?? "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"),
      model: env.GEMINI_MODEL ?? "gemini-3.5-flash-lite",
      key: env.GEMINI_API_KEY,
      extra: {},
    },
  ],

  // Uniswap v3 cross-check (P11): a real mainnet WETH/USDC 0.05% pool, read via a public RPC.
  uniswap: {
    rpcUrl: env.UNISWAP_RPC_URL ?? "https://ethereum-rpc.publicnode.com",
    pool: (env.UNISWAP_POOL ?? "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640") as Address,
    assetIsToken1: (env.UNISWAP_ASSET_TOKEN ?? "1") === "1", // WETH is token1 in that pool
    timeoutMs: num("UNISWAP_TIMEOUT_MS", 4_000), // read runs in parallel with the chain read, never stalls a tick long
    rebaseMinutes: num("UNISWAP_REBASE_MINUTES", 60), // refresh the baseline this often while not diverged
  },

  // HCS decision log (F4). Sink "hcs" = Hedera testnet topic, "file" = data/hcs-local.jsonl.
  // Default: file on anvil (31337), hcs elsewhere.
  hcsSink: env.HCS_SINK as "hcs" | "file" | undefined,
  hcsTopicId: env.HCS_TOPIC_ID,
  hederaAccountId: env.AGENT_ACCOUNT_ID,
  hederaKey: env.AGENT_PRIVATE_KEY,

  // ENS profile (F7): the agent writes `status` / `lastAction` of ENS_NAME on Sepolia with its EVM key (needs Sepolia
  // ETH). Off when ENS_NAME is unset, and always off on anvil so local runs never touch the live profile.
  ensName: env.ENS_NAME,
  ensRpcUrl: env.ENS_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com",
};

export type Deployment = {
  chainId: number;
  agent: Address;
  wallet: Address;
  pool: Address;
  swap: Address;
  oracle: Address;
  mWETH: Address;
  mUSDC: Address;
  unguarded: Address;
};

export function loadDeployment(chainId: number): Deployment {
  const path = env.DEPLOYMENT_FILE ?? `${AGENT_DIR}../contracts/deployments/${chainId}.json`;
  return JSON.parse(readFileSync(path, "utf8")) as Deployment;
}
