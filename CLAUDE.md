# Airbag

AI liquidation-defense agent on Hedera testnet. It runs inside an onchain Guardrail Wallet that caps what the agent can do. Tagline: "Sleep through the crash."
Built for ETHGlobal Agentic Markets, "Start from Scratch" track. Partners: Hedera, Uniswap, ENS (ENS only if F7 ships).

## Source of truth
- `docs/specs/f1..f8` are the spec for each feature (F1-F8). `docs/plan.md` has priorities (Must/Should/Could), the 4-day plan, the cut order and the partner checklists. `docs/pains.md` maps pains P1-P11 to features.
- Read the matching spec before building a feature. If code and spec disagree, update the spec in the same step.
- Never cut: F1, F2, F3 repay, F4 HCS log + auto-pause, F5 panel, F6 D1 + D3, Uniswap oracle cross-check.

## Layout (`contracts/` built; `agent/`, `web/` planned)
| Dir | Stack | Agent | Contents |
|---|---|---|---|
| `contracts/` | Solidity + Foundry | web-dev | GuardrailWallet, MockOracle, MockLendingPool (Aave v2 subset), MockSwap, MockToken |
| `agent/` | TypeScript, Node, `@hashgraph/sdk` | ai-engineer | Market Watcher, Rescue Planner (LLM), Safety Checker, Watchdog (separate process) |
| `web/` | Vite + React + viem | web-dev | Owner Control Panel (F5), read-only without wallet |
| `docs/` | Markdown | - | Plans, specs, prompts. Must stay in the repo |

## Network
- Hedera testnet EVM, chain id `296`. JSON-RPC relay `https://testnet.hashio.io/api`.
- Explorer: HashScan testnet. Mirror node: `https://testnet.mirrornode.hedera.com`.
- ENS on Sepolia.
- Zero spend: testnet only. LLM = Groq free tier (`openai/gpt-oss-120b`) primary, Gemini Flash-Lite free tier fallback, rule logic last.

Current progress and next step: see `docs/plan.md` section "Status (handoff)". Tick spec acceptance boxes as features land.

## Commands
Toolchain present: forge 0.3.0, pnpm 10.28.2, node 22.21.1, jq. First clone: `git submodule update --init --recursive` (forge-std, OpenZeppelin v5.1.0 in `contracts/lib`).
- Contracts (verified): `cd contracts && forge build` / `forge test -vv` / `forge fmt --check`. Root shortcuts: `pnpm contracts:build`, `pnpm contracts:test`, `pnpm contracts:fmt`.
- Keys (one-time): owner and liquidator live in encrypted Foundry keystores, never in `.env` or on the command line:
  `cast wallet import airbag-owner --interactive` and `cast wallet import airbag-liquidator --interactive`.
  Root `.env` (from `.env.example`) holds non-secret config only. The agent package gets its own `agent/.env` with ONLY agent vars (`AGENT_PRIVATE_KEY`, addresses); never the owner, watchdog or liquidator key.
- Local deploy (verified on anvil, keystores holding anvil keys 0 and 3):
  ```
  anvil                                   # terminal 1
  cd contracts && AGENT_ADDRESS=<anvil acct 1> WATCHDOG_ADDRESS=<anvil acct 2> LIQUIDATOR_ADDRESS=<anvil acct 3> \
    forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast \
    --account airbag-owner --sender <owner address>
  ```
  Writes `contracts/deployments/<chainid>.json` (31337 is gitignored). Agent and web read addresses from that file.
- Testnet deploy (UNVERIFIED; spends testnet HBAR, ask first): `set -a; . ../.env; set +a` then the same command with `--rpc-url $HEDERA_RPC_URL --slow`. Relay quirks are noted in `script/Deploy.s.sol`.
- Simulator (F6, verified on anvil): `pnpm sim:status`, `pnpm price:crash [pct=40]`, `pnpm price:wick [pct=15]`, `pnpm price:reset`, `pnpm seed`, `pnpm liquidate [user]`. Wraps `contracts/script/sim.sh`. Env: `OWNER_ACCOUNT` / `LIQUIDATOR_ACCOUNT` (keystore names, default `airbag-owner` / `airbag-liquidator`), optional `KEYSTORE_PASSWORD_FILE` (else prompts; do not use `ETH_PASSWORD`, it breaks `cast call`), `RPC_URL` (default local anvil; `RPC_URL=$HEDERA_RPC_URL` for testnet), `STEPS`/`STEP_SECONDS`/`WICK_SECONDS`, `CAST_FLAGS`/`FORGE_FLAGS`. Loads root `.env` if present and refuses to run if it contains a private key (`_KEY=0x` or `PRIVATE_KEY=`).
- Agent: `pnpm --filter agent dev` / `test` / `typecheck` (not scaffolded yet)
- Web: `pnpm --filter web dev` / `build` / `lint` (not scaffolded yet)

## Hard event rules
- Deadline: Sun Dec 6 2026, 12:00 pm EST. Plan to submit with >= 3h buffer.
- Commit in small working steps. Large single commits or missing history can disqualify.
- All specs, prompts and planning artifacts stay in `docs/`. Never delete or move them out.
- Document AI usage (which files/parts) in README.
- Repo must be public. Uniswap track needs `FEEDBACK.md` at repo root, and README must point to the exact integration lines.
- Libraries/starter kits allowed but must be disclosed in README.

## Conventions
- Never use the Unicode em dash character. Use `-`.
- Never add an AI agent as git co-author.
- Never commit secrets. `.env` must be gitignored. Owner and liquidator keys only in Foundry keystores (`--account`); the agent key only in `agent/.env`; the watchdog key only in its own env (`watchdog/.env` or a separate process env), never in `agent/.env`. Commit `.env.example` with names only.
- Do not push without the owner's approval.
- Separate keys: owner, agent, watchdog, plus a liquidator for the demo. The agent key must never be able to withdraw, unpause or become owner (`transferOwnership` to agent/watchdog reverts).
- Contract addresses, pool and swap targets come from config, not hard-coded (ENS track checks this too).

## Gotchas
- Guardrail Wallet exposes typed actions only (repay, supplyCollateral, deleverage). No generic `execute(target, calldata)` and no standalone agent withdraw/swap - by design (F1). No agent action can lower HF; deleverage minOut must clear the oracle floor (`minOutFloor`, owner-set `maxSlippageBps`).
- Safety rules live in code, not the prompt: emergency repay at HF < 1.1 without the LLM, max 1 action per 60s, malformed LLM JSON = `hold`.
- External text (news, data sellers) is untrusted and must be marked as such in prompts (scenario D3 tests prompt injection).
- HCS messages must stay < 1024 bytes; store full reasoning off-chain keyed by `reasoningHash`.
- Mock tokens are plain ERC20 - no HTS association. Real HTS tokens would need association via precompile `0x167`.
- Use EVM addresses for contract calls, not `0.0.x` IDs.
- HF math: HF 1.6 * (1 - 30%) = 1.12, not < 1. A 40% crash (default `price:crash`) is needed to make the unguarded twin liquidatable.
- Agent daily caps roll over at UTC midnight (`block.timestamp / 1 days`); `seed` calls owner-only `resetSpent` so demos can be re-taken the same day.
- Wallet `Paused(address)` / `Unpaused(address)` events come from OpenZeppelin `Pausable`. `ActionExecuted.kind` is `bytes32("REPAY" | "SUPPLY" | "DELEVERAGE")`; REPAY's amount is what the pool actually took. DELEVERAGE also emits `Deleveraged(collateralAsset, collateralAmount, debtAsset, received, repaid)`.
- Groq free limit drops after Dec 14 2026 - fine for the event, not after.
