// UNISWAP INTEGRATION (P11 oracle cross-check): reads a real Uniswap v3 pool on Ethereum mainnet (slot0) via a
// public RPC and compares percent moves against the lending oracle. Pool and RPC come from config.
import { createPublicClient, http, parseAbi } from "viem";
import { config } from "./config.ts";

const poolAbi = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
]);
const erc20Abi = parseAbi(["function decimals() view returns (uint8)"]);

const client = createPublicClient({ transport: http(config.uniswap.rpcUrl, { timeout: config.uniswap.timeoutMs, retryCount: 0 }) });
let decimals: [number, number] | undefined;

/** Price of token1 in token0 units from sqrtPriceX96 (or the inverse when the asset is token0). */
export function priceFromSqrt(sqrtPriceX96: bigint, dec0: number, dec1: number, assetIsToken1: boolean): number {
  const ratio = (Number(sqrtPriceX96) / 2 ** 96) ** 2; // raw token1 per raw token0
  const token0PerToken1 = 10 ** (dec1 - dec0) / ratio;
  return assetIsToken1 ? token0PerToken1 : 1 / token0PerToken1;
}

/** UNISWAP INTEGRATION: current asset price from the pool's slot0 (e.g. WETH in USDC). Throws on RPC failure or
 * when the whole read (incl. the first-call decimals lookup) exceeds UNISWAP_TIMEOUT_MS. */
export function uniswapPrice(): Promise<number> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`uniswap read over ${config.uniswap.timeoutMs}ms`)), config.uniswap.timeoutMs);
  });
  return Promise.race([read(), deadline]).finally(() => clearTimeout(timer));
}

async function read(): Promise<number> {
  const pool = config.uniswap.pool;
  if (!decimals) {
    const [t0, t1] = await Promise.all([
      client.readContract({ address: pool, abi: poolAbi, functionName: "token0" }),
      client.readContract({ address: pool, abi: poolAbi, functionName: "token1" }),
    ]);
    const [d0, d1] = await Promise.all([t0, t1].map((t) => client.readContract({ address: t, abi: erc20Abi, functionName: "decimals" })));
    decimals = [d0, d1];
  }
  const [sqrtPriceX96] = await client.readContract({ address: pool, abi: poolAbi, functionName: "slot0" });
  return priceFromSqrt(sqrtPriceX96, decimals[0], decimals[1], config.uniswap.assetIsToken1);
}

/** Percent-move comparison since the baseline. Absolute prices differ (mock oracle vs real market); moves should not. */
export function divergence(oracle: number, oracleBase: number, uni: number, uniBase: number) {
  const oracleMovePct = (oracle / oracleBase - 1) * 100;
  const uniMovePct = (uni / uniBase - 1) * 100;
  const gapPct = Math.abs(oracleMovePct - uniMovePct);
  return { oracleMovePct, uniMovePct, gapPct, flagged: gapPct > config.divergencePct };
}
