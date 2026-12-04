# Uniswap Developer Feedback

Project: Airbag, an AI liquidation-defense agent on Hedera testnet (ETHGlobal Agentic Markets).

## What we built with Uniswap

The agent uses a real Uniswap v3 pool as an independent price source to cross-check the lending protocol's oracle before it acts. If the oracle and Uniswap disagree, the agent refuses its most drastic action (selling collateral) and raises an alert. This targets a real failure mode: a single wrong oracle price has caused large unfair liquidations.

- Pool: Ethereum mainnet USDC/WETH 0.05% (`0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640`), read through a free public RPC.
- Reads: `token0()`, `token1()`, each token's `decimals()` once, then `slot0()` every agent tick (15s).
- We compare **percent moves since a baseline**, not absolute prices, because our lending pool is a testnet mock.
- Code: [agent/src/uniswap.ts](agent/src/uniswap.ts) and the `UNISWAP INTEGRATION` block in [agent/src/index.ts#L210-L231](agent/src/index.ts#L210-L231).

Why mainnet: our agent runs on Hedera, which has no Uniswap deployment. A read-only call on mainnet costs nothing and gives the deepest WETH/USDC market as the reference.

## What worked

- **`slot0` is a single cheap view call.** No API key, no SDK, no indexer. Any public RPC and a 3-function ABI was enough. This made the cross-check a small, self-contained module (about 50 lines).
- **Pool contracts are immutable and stable.** The pool address and ABI from v3 still work years later; we didn't worry about API versions.
- **viem `readContract` with a hand-written ABI** fit cleanly; we didn't need `@uniswap/v3-sdk`.
- **Pool reads fail like any RPC call**, so we could wrap them in a timeout and fail closed (no fresh Uniswap read = no deleverage) without special handling.

## Friction

1. **`sqrtPriceX96` math is easy to get wrong.** Going from `sqrtPriceX96` to "USD per ETH" needs: square it, divide by 2^192, adjust by `10^(decimals1 - decimals0)`, then invert depending on which side the asset is on. Each step has a sign or direction that is easy to flip, and a flipped decimal adjustment gives a number off by 10^12 that still looks like a number. The docs explain the Q64.96 format, but a short worked example for a real pool with mixed decimals (USDC 6, WETH 18), giving the final human-readable number, would have saved time.
2. **Token ordering is a trap.** `token0` / `token1` are sorted by address, so in the USDC/WETH pool, USDC is `token0` and WETH is `token1`. Whether you need `price` or `1/price` changes per pool and per chain. We added a config flag (`UNISWAP_ASSET_TOKEN`) and read `token0()` / `token1()` at startup, but a library helper like `priceOf(pool, token)` that handles ordering and decimals would prevent this class of bug.
3. **Precision.** We convert `sqrtPriceX96` (uint160) to a JS `Number` before squaring. That is fine for an oracle sanity check (we compare moves with a 3-point tolerance), but it is not exact. Exact bigint math needs care to avoid overflow and precision loss; the docs could show a recommended bigint approach.
4. **`slot0` is the spot price and can be moved within a block.** For a sanity check this is acceptable, but the safer TWAP via `observe()` needs more code (tick cumulatives, cardinality checks). A short "spot vs TWAP: when to use which" section with a minimal `observe()` example would help agent builders who want something they can trust.
5. **No official chain-agnostic price endpoint without an API key.** For an agent on a chain without Uniswap, the simplest "what does Uniswap say ETH costs?" path is a raw RPC read on another chain. The Trading API needs a key and is built for quotes / swaps, not a reference price. A keyless, rate-limited read-only price endpoint (or a documented public subgraph / gateway for pool state) would make Uniswap an easier default oracle reference for agents.
6. **Docs findability.** Searching for "get price from pool" lands on a mix of v3 SDK guides, v4 docs and older v2 pages. It was not obvious from the docs landing page that `slot0` plus the decimal formula was the intended minimal path for v3. A single "read a pool price (no SDK)" page per protocol version, linked from the top of the docs, would help.
7. **Finding the canonical pool address.** The pool address is a config default in our code; finding the deepest pool for a pair and confirming it is the real one is a manual step (explorer, then check `token0` / `token1` / `fee`). A docs table (or a documented `factory.getPool(tokenA, tokenB, fee)` snippet next to the price example) of the deepest pools per chain would remove a trust step.

## Suggestions

- Add a "Read a price with no SDK" recipe: ABI, `slot0`, the decimal / ordering formula, and a worked numeric example for USDC/WETH.
- Ship a tiny helper (in the SDK or as a standalone snippet) that takes `(pool, baseToken)` and returns a decimal-adjusted price, handling `token0` / `token1` ordering.
- Show a minimal TWAP example with `observe()` alongside the spot example, and say when each is appropriate.
- Offer a keyless read-only price endpoint for agents on chains without Uniswap.
- For agent builders: a short "Uniswap as an oracle sanity check" guide would fit the current wave of AI agents that need a second price source.

## Overall

Reading a v3 pool directly is simple once you know the formula, and having no key or SDK requirement is a real strength for agents. The main cost was getting decimals and token ordering right, which a worked example would remove.
