# Airbag

AI liquidation-defense agent on Hedera testnet. It runs inside an onchain Guardrail Wallet that caps what the agent can do. Tagline: "Sleep through the crash."
Built for ETHGlobal Agentic Markets, "Start from Scratch" track. Partners: Hedera, Uniswap, ENS (ENS only if F7 ships).

## Source of truth
- `docs/specs/f1..f8` are the spec for each feature (F1-F8). `docs/plan.md` has priorities (Must/Should/Could), the 4-day plan, the cut order and the partner checklists. `docs/pains.md` maps pains P1-P11 to features.
- Read the matching spec before building a feature. If code and spec disagree, update the spec in the same step.
- Never cut: F1, F2, F3 repay, F4 HCS log + auto-pause, F5 panel, F6 D1 + D3, Uniswap oracle cross-check.

## Layout (planned, not scaffolded yet)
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

## Commands
Toolchain present: forge 0.3.0, pnpm 10.28.2, node 22.21.1. Nothing below is verified yet - fill in once scaffolded.
- Contracts: `cd contracts && forge build` / `forge test` (unverified)
- Deploy: `forge script ... --rpc-url https://testnet.hashio.io/api --broadcast` (unverified; spends testnet HBAR, ask first)
- Agent: `pnpm --filter agent dev` / `test` / `typecheck` (unverified)
- Web: `pnpm --filter web dev` / `build` / `lint` (unverified)
- Simulator (F6): `price:crash`, `price:wick`, `price:reset`, `seed` (planned names)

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
- Never commit secrets. `.env` must be gitignored; private keys (owner, agent, watchdog) only via env vars. Commit `.env.example` with names only.
- Do not push without the owner's approval.
- Three separate keys: owner, agent, watchdog. The agent key must never be able to withdraw or unpause.
- Contract addresses, pool and swap targets come from config, not hard-coded (ENS track checks this too).

## Gotchas
- Guardrail Wallet exposes typed actions only (repay, supplyCollateral, withdrawCollateral, swap). No generic `execute(target, calldata)` - by design (F1).
- Safety rules live in code, not the prompt: emergency repay at HF < 1.1 without the LLM, max 1 action per 60s, malformed LLM JSON = `hold`.
- External text (news, data sellers) is untrusted and must be marked as such in prompts (scenario D3 tests prompt injection).
- HCS messages must stay < 1024 bytes; store full reasoning off-chain keyed by `reasoningHash`.
- Mock tokens are plain ERC20 - no HTS association. Real HTS tokens would need association via precompile `0x167`.
- Use EVM addresses for contract calls, not `0.0.x` IDs.
- Groq free limit drops after Dec 14 2026 - fine for the event, not after.
