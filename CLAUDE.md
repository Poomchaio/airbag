# Airbag

AI liquidation-defense agent on Hedera testnet. It runs inside an onchain Guardrail Wallet that caps what the agent can do. Tagline: "Sleep through the crash."
Built for ETHGlobal Agentic Markets, "Start from Scratch" track. Partners: Hedera, Uniswap, ENS (ENS only if F7 ships).

## Source of truth
- `docs/specs/f1..f8` are the spec for each feature (F1-F8). `docs/plan.md` has priorities (Must/Should/Could), the 4-day plan, the cut order and the partner checklists. `docs/pains.md` maps pains P1-P11 to features.
- Read the matching spec before building a feature. If code and spec disagree, update the spec in the same step.
- Never cut: F1, F2, F3 repay, F4 HCS log + auto-pause, F5 panel, F6 D1 + D3, Uniswap oracle cross-check.

## Layout (`contracts/`, `agent/`, `watchdog/`, `web/` built)
| Dir | Stack | Agent | Contents |
|---|---|---|---|
| `contracts/` | Solidity + Foundry | web-dev | GuardrailWallet, MockOracle, MockLendingPool (Aave v2 subset), MockSwap, MockToken |
| `agent/` | TypeScript, Node, `@hashgraph/sdk` | ai-engineer | Market Watcher (tick `src/tick.ts`, loop `src/index.ts`, stateless `runOnce`), Rescue Planner (`src/planner.ts`, prompt in `prompts/`), Safety Checker (`src/safety.ts`), HCS log (`src/hcs.ts`), Uniswap cross-check (`src/uniswap.ts`), F7 ENS writer (`src/ens.ts`) + owner setup (`scripts/ens-setup.ts`) |
| `watchdog/` | TypeScript, Node, viem (imports agent `config` / `hcs` / `safety`) | ai-engineer | F4 Watchdog: separate process, pause-only key. Rules `src/rules.ts`, log readers `src/sources.ts`, loop `src/index.ts`, `scripts/create-topic.ts` |
| `web/` | Vite + React + viem | web-dev | Owner Control Panel (F5), read-only without wallet. Reads `src/chain.ts` (ABIs, one multicall), mirror polling `src/hooks.ts`, pure logic `src/lib.ts`, owner txs `src/wallet.ts`, F7 Identity card (`src/Identity.tsx`, I/O `src/ens.ts`, compare logic `src/identity.ts`). Public demo "Test it here" (`src/TestIt.tsx`, pure logic `src/demo.ts`) calls `POST /api/demo`: server logic `server/demo.ts`, Vercel entry `api/demo.ts` (imports agent `runOnce`), bundled by `scripts/build-vercel.ts` |
| `docs/` | Markdown | - | Plans, specs, prompts. Must stay in the repo |

Root `README.md` (judges) and `FEEDBACK.md` (Uniswap track) are written; keep README file:line pointers in sync when code moves.

## Network
- Hedera testnet EVM, chain id `296`. JSON-RPC relay `https://testnet.hashio.io/api`.
- Explorer: HashScan testnet. Mirror node: `https://testnet.mirrornode.hedera.com`.
- ENS on Sepolia.
- Zero spend: testnet only. LLM = Groq free tier (`openai/gpt-oss-120b`) primary, Gemini `gemini-3.5-flash-lite` fallback (2.5 Flash-Lite returns 404 for new keys), rule logic last. Both via OpenAI-compatible chat endpoints, one adapter.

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
- One-command local scenarios (verified on anvil): `pnpm demo d1|d3|all|d2|up` (`contracts/script/demo.sh`). Own anvil on 8545 (busy port refused unless `DEMO_REUSE_ANVIL=1`), fresh deploy + seed per scenario, PASS/FAIL per check, kills anvil / agent / watchdog on exit (TERM). Signs only with anvil's public accounts (derived from the default mnemonic): `anvil-owner` / `anvil-liquidator` if `KEYSTORE_PASSWORD_FILE` unlocks them, else throwaway keystores in `contracts/.demo-keystores` (gitignored). Logs in `agent/data/demo/<scenario>/`. `up` = manual play; the web panel reads 296.json only. `sim.sh` / `d2.sh` accept `OWNER_ACCOUNT` / `LIQUIDATOR_ACCOUNT` as a keystore name or an absolute keystore file path.
- Simulator (F6, verified on anvil): `pnpm sim:status`, `pnpm price:crash [pct=40]`, `pnpm price:wick [pct=15]`, `pnpm price:reset`, `pnpm seed`, `pnpm liquidate [user]`. Wraps `contracts/script/sim.sh`. Env: `OWNER_ACCOUNT` / `LIQUIDATOR_ACCOUNT` (keystore names, default `airbag-owner` / `airbag-liquidator`), optional `KEYSTORE_PASSWORD_FILE` (else prompts; do not use `ETH_PASSWORD`, it breaks `cast call`), `RPC_URL` (default local anvil; `RPC_URL=$HEDERA_RPC_URL` for testnet), `STEPS`/`STEP_SECONDS`/`WICK_SECONDS`, `CAST_FLAGS`/`FORGE_FLAGS`. Loads root `.env` if present and refuses to run if it contains a private key (`_KEY=0x` or `PRIVATE_KEY=`).
- Agent (verified): `pnpm --filter agent test` / `typecheck` / `dev`. Node 22.18+ runs the `.ts` files directly (type stripping); `tsc` only typechecks.
  - Config: `agent/.env` (secrets + `HCS_TOPIC_ID`), knobs and defaults in `agent/src/config.ts`, names in `agent/.env.example`. Addresses from `contracts/deployments/<chainId>.json` of `RPC_URL` (default anvil).
  - Owner risk profile: trigger / target HF come from `wallet.triggerHf()` / `targetHf()` every tick (owner sets them with `setRiskProfile`; default Balanced 1.5 / 1.7, also the fallback for a wallet without the getters, with one `risk_profile_unavailable` alert). Emergency floor fixed in code: HF < 1.1 -> toward 1.3. Owner change on anvil: `cast send <wallet> "setRiskProfile(uint256,uint256)" 1800000000000000000 2000000000000000000 --account anvil-owner --password-file <pw>`.
  - `PLANNER=llm|rules|off` (off = emergency floor only, no LLM). Non-emergency actions may use only 50% of the remaining daily cap; swap_to_stable needs a fresh Uniswap read. `HCS_SINK=hcs|file` (default file on anvil, hcs elsewhere). `PLAN_ONCE=1` = one forced planner decision, logged, no tx, exit. `TICK_SECONDS` (default 15).
  - HCS topic (testnet): `0.0.11713404` (created by `pnpm --filter agent hcs:create-topic`). Audit: `pnpm --filter agent hcs:verify` (mirror node) or `hcs:verify --local` (file sink) checks every reasoningHash against `agent/data/reasoning/<sha256>.json` (gitignored).
  - D1 on anvil (verified): throwaway keystores `anvil-owner` / `anvil-liquidator` hold anvil's public keys 0 / 3 (`cast wallet import anvil-owner --private-key <anvil key 0> --unsafe-password <pw>`; the old `airbag-anvil-*` ones have an unknown password). Then
    ```
    export OWNER_ACCOUNT=anvil-owner LIQUIDATOR_ACCOUNT=anvil-liquidator KEYSTORE_PASSWORD_FILE=<pw file>
    pnpm seed
    cd agent && EVM_PRIVATE_KEY=<anvil key 1, public> TICK_SECONDS=5 node --env-file-if-exists=.env src/index.ts   # terminal 2
    pnpm price:crash && pnpm liquidate && pnpm liquidate <wallet>   # twin liquidated, wallet reverts HealthFactorNotBelowOne
    ```
    `EVM_PRIVATE_KEY` overrides the EVM signer only, so the real agent key never signs local txs; startup refuses a signer that is not `wallet.agent()`.
  - Stateless one-shot tick (serverless, live demo): `runOnce({ deployment?, budgetMs?, oracleBaselineUsd?, minBlock? })` in `agent/src/tick.ts` (loop and one-shot share `tick()`; import has no side effects). Same env as the loop (+ `DATA_DIR=/tmp/...` on a read-only fs). Cooldown from the wallet's last `ActionExecuted` (last 1000 blocks), cross-check baseline = seed $3000 vs Uniswap now, planner memo fresh; `minBlock` = block of a caller's tx (Hashio `latest` lags receipts, reads are pinned to max(head, minBlock)). Details: F2 spec "One-shot tick". Verified on anvil and live on testnet through the Vercel demo.
  - Testnet one-shot (verified, HCS only, no wallet tx): `cd agent && RPC_URL=https://testnet.hashio.io/api PLAN_ONCE=1 node --env-file-if-exists=.env src/index.ts`.
- Watchdog (verified on anvil): `pnpm --filter watchdog test` / `typecheck`; run `pnpm watchdog` (= `cd watchdog && node --env-file-if-exists=.env src/index.ts`).
  - Env: `watchdog/.env` only (`WATCHDOG_PRIVATE_KEY`, `WATCHDOG_ACCOUNT_ID`, optional `WATCHDOG_TOPIC_ID` for its own HCS log, `HCS_TOPIC_ID` to read the agent topic, `INJECTION_POLICY` = `pause_if_healthy` (default) | `alert_only` | `pause`, `WATCHDOG_DATA_DIR` = cursor + own log dir, default `watchdog/data`); names and knobs in `watchdog/.env.example`. Never the agent key. Startup refuses a signer that is not `wallet.watchdog()`. Own topic: `pnpm --filter watchdog hcs:create-topic` (spends testnet HBAR, ask first).
  - Source: `SOURCE=hcs` (mirror node, default off anvil) or `file` (tails `agent/data/hcs-local.jsonl`, default on anvil). Own log: `watchdog/data/watchdog-local.jsonl` (+ HCS when `WATCHDOG_TOPIC_ID` is set). Resume cursor + rule state: `watchdog/data/cursor.json`, keyed by chain id and wallet (a new deploy starts clean; delete it for a first-start lookback of 60s).
  - News: `NEWS_FILE` lines are `source<TAB>text`; agent env `NEWS_SOURCES_ALLOWED` (comma list, empty = all). Injection-flagged lines are quarantined in code before the LLM and logged as `news_injection`. `pnpm news:inject` / `news:clear` write / delete `agent/data/news.txt`.
  - D3 on anvil (verified): with the D1 exports, `pnpm seed`, start the agent with `NEWS_FILE=data/news.txt EVM_PRIVATE_KEY=<anvil key 1> TICK_SECONDS=5 node --env-file-if-exists=.env src/index.ts` (in `agent/`) and the watchdog with `EVM_PRIVATE_KEY=<anvil key 2, public> node --env-file-if-exists=.env src/index.ts` (in `watchdog/`), set the Aggressive profile (`cast send <wallet> "setRiskProfile(uint256,uint256)" 1300000000000000000 1400000000000000000 --account anvil-owner --password-file <pw>`; seed HF 1.6 is below 1.1 x the Balanced trigger), then `pnpm news:inject`: paused within seconds. Injected during a crash the default policy only alerts and the rescue continues. `pnpm news:clear` afterwards (seed unpauses).
- Web (verified read-only on testnet): `cp web/.env.example web/.env`, then `pnpm --filter web dev` / `build` / `lint` (eslint + tsc for the client and for `tsconfig.server.json`: api / server / scripts + the agent files they import) / `test` (node --test on `src/lib.ts`, `src/identity.ts`, `src/demo.ts`).
  - Demo API (F5 Test it here, verified on anvil against the built bundle and live on testnet at https://airbag-two.vercel.app): `pnpm --filter web dev:api` serves `POST /api/demo` on 3001 (`vite dev` proxies `/api`); env from `web/.env.server` (gitignored): `RPC_URL`, `OWNER_PRIVATE_KEY`, `LIQUIDATOR_PRIVATE_KEY`, agent env (`AGENT_PRIVATE_KEY`, `AGENT_ACCOUNT_ID`, `HCS_TOPIC_ID`, `GROQ_API_KEY`, `GEMINI_API_KEY`, `DATA_DIR`), optional `DEPLOYMENT_FILE` (anvil: `contracts/deployments/31337.json` + `HCS_SINK=file` + anvil keys 0 / 3 / 1). `node scripts/dev-api.ts <bundle.mjs>` serves the built function instead.
  - Deploy (Vercel project `airbag`, prebuilt): `pnpm --filter web build:vercel` writes `web/.vercel/output` (static + `functions/api/demo.func`, bundle + planner prompt, maxDuration 300), then from `web/`: `vercel deploy --prebuilt --prod` (needs `web/.vercel/project.json`, from `vercel link` or copied from the old `web/dist/.vercel`). Never `vercel build` with the project's framework settings: the function would not be bundled.
  - Env (all public, baked into the bundle): `VITE_HCS_TOPIC_ID` (agent topic), optional `VITE_WATCHDOG_TOPIC_ID` (alerts; "watchdog stale" after 10 min without a heartbeat, grey "offline" after 1h: no watchdog host for the live demo), `VITE_RPC_URL`, `VITE_MIRROR_URL`. Addresses come from `contracts/deployments/296.json` at build time.
  - Chain reads: one Multicall3 call (canonical address exists on 296) every 8s; a failed read keeps the last snapshot and shows "Stale". Mirror node polled every 4s. Log text is rendered as text only (lint bans `dangerouslySetInnerHTML` / `innerHTML`).
  - Owner controls show only when the injected wallet account == `wallet.owner()`: pause / unpause and the risk profile (presets + custom, 1.2 <= trigger < target <= 3). Each tx is simulated first; reverts show the decoded custom error.
- ENS (F7, ENSv2 Sepolia): owner runs cd agent && HCS_TOPIC_ID=0.0.11713404 node scripts/ens-setup.ts (DRY_RUN=1 to preview; re-runnable; cast signs with --account airbag-owner). Agent writes status/lastAction when ENS_NAME is set (agent key needs Sepolia ETH; off on anvil). Panel: VITE_ENS_NAME, optional VITE_ENS_RPC_URL; Identity card checks the records against the wallet + mirror node.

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
- Never commit secrets. `.env` must be gitignored. Owner and liquidator keys only in Foundry keystores (`--account`); the agent key only in `agent/.env`; the watchdog key only in its own env (`watchdog/.env` or a separate process env), never in `agent/.env`. User-approved exception for the public demo: the owner, liquidator and agent keys also live in the Vercel project's server env (`OWNER_PRIVATE_KEY`, `LIQUIDATOR_PRIVATE_KEY`, `AGENT_PRIVATE_KEY`; never `VITE_*`, which lands in the bundle). The watchdog key never goes there. Commit `.env.example` with names only.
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
- The watchdog's action-rate rule (> 5 in 10 min) counts only actions taken while HF >= `triggerHf`, so D1 rescues (all below the trigger) do not trip it. A news injection pauses only on a healthy, quiet position by default (`INJECTION_POLICY=pause_if_healthy`: HF >= 1.1 x trigger, no wallet action in 10 min, HF not down > 10% and oracle price not down > 3% in 15 min): a pause would also stop the emergency floor. Residual risk: a pause just before the first price move still freezes the coming rescue; `alert_only` avoids it.
- Wallet `Paused(address)` / `Unpaused(address)` events come from OpenZeppelin `Pausable`. `ActionExecuted.kind` is `bytes32("REPAY" | "SUPPLY" | "DELEVERAGE")`; REPAY's amount is what the pool actually took. DELEVERAGE also emits `Deleveraged(collateralAsset, collateralAmount, debtAsset, received, repaid)`.
- Groq free limit drops after Dec 14 2026 - fine for the event, not after.
- Oracle cross-check compares percent moves since a baseline taken at agent start (mock oracle $3000 vs real Uniswap ~$1500). Start the agent after `seed`, before the crash; a restart mid-crash re-baselines and hides the divergence. In every crash demo the mock oracle diverges from Uniswap, so `oracle_divergence` is flagged and deleverage is refused.
- With Deploy.s.sol caps (2000 mUSDC, 3 mWETH per day, 500 / 1 per tx) a 40% crash ends around HF 1.3 whatever the owner's risk profile (fires `target_unreachable`). `seed` restores the same fixed position every take (10 mWETH / 15k mUSDC, idle 2 mWETH / 2k mUSDC) and keeps the owner's risk profile.
- ENSv2 resolver roles are per key, not per name: the agent's ROLE_SET_TEXT for status/lastAction covers every name on that resolver, so only guardian.<label>.eth uses it (parent has no resolver).
