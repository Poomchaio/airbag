# F2 - Liquidation Defense Agents

**Solves:** P1 (liquidation), P2 (can't watch 24/7), P3 (rule bots are dumb), P11 (oracle can be wrong)

## Goal

Three cooperating agents that watch a lending position and decide when and how to save it. This is where the agent's intelligence lives.

## Agents

| Agent | Type | Job |
|---|---|---|
| Market Watcher | Deterministic loop | Every 15s: read health factor (HF), collateral, debt, oracle price. Compute 1h/24h price change and volatility. Wake Rescue Planner on trigger |
| Rescue Planner | LLM (see below) | Given position + market context + news, choose an action and amount, with reasoning and confidence |
| Safety Checker | Deterministic | Check Rescue Planner's proposal against local policy copy, simulate HF after action, reject nonsense. Then send to Guardrail Wallet |

Coordination messages also go to HCS (F4), so the multi-agent flow is visible on HashScan.

## LLM (zero spend)

| Order | Provider | Model | Free limit (reported Dec 2026, check console) |
|---|---|---|---|
| 1 | Groq | `openai/gpt-oss-120b` | ~30 req/min, ~1,000 req/day, 200k tokens/day. Drops to 100 req/day from Dec 14 2026, after the event |
| 2 | Google Gemini API | `gemini-3.5-flash-lite` (config `GEMINI_MODEL`; `gemini-2.5-flash-lite` now returns 404 for new keys) | ~15 req/min, ~500 req/day. Gemini Flash is only ~20 req/day, too low |
| 3 | Rule logic | - | Always available |

- Planner only runs on triggers, not every tick: expected < 200 calls/day including dev and demo.
- Both providers are called through their OpenAI-compatible chat endpoints (JSON mode); one small adapter with fallback order (`agent/src/planner.ts`). HTTP errors (429, 5xx) and timeouts fall through to the next provider, then to rule logic. Invalid output does not fall through: it becomes `hold`.
- Planner runs at most once per 60s (`PLANNER_INTERVAL_SECONDS`) and not while the action cooldown is running. After a decision without a tx (`hold` or a proposal the Safety Checker rejected) it re-plans only when a new trigger appears, HF drops another 3%, or 10 min pass (`PLANNER_REPLAN_MINUTES`); only after a tx was attempted (sent or blocked by the wallet), by the planner or by the emergency floor, does it re-plan at the next interval. So after a superseded plan and a floor rescue, a renewed slide is re-checked by the planner within a minute, not after the 10 min fallback. Below HF 1.1 the planner does not run: the emergency floor owns that range. Keeps a long divergence, a flat HF 1.0-1.5 or spent caps from calling the LLM every minute (`plannerDue` in `agent/src/safety.ts`, unit-tested).
- The planner can take up to 2 x 20s. Afterwards the watcher re-reads the position and checks the proposal against that fresh state; if HF fell below 1.1 meanwhile, the proposal is rejected as `superseded` and the emergency floor runs. If the fresh read fails, the proposal is rejected. The fresh check (and a superseding emergency floor) recompute divergence from the fresh oracle price but reuse this tick's Uniswap read (pre-plan, at most ~40s old).
- Gemini free tier may use prompts for training. Fine: no secrets in prompts.
- xAI Grok is not used: no reliable free API tier.

## Owner risk profile (onchain, F1)

- The owner sets `triggerHf` / `targetHf` on the Guardrail Wallet (`setRiskProfile`, presets in the F1 spec; default Balanced 1.5 / 1.7). The agent reads both every tick with the rest of the position.
- `triggerHf` replaces the fixed HF < 1.5 trigger. `targetHf` is what the planner and rule logic size toward, and the Safety Checker rejects non-emergency actions whose simulated HF exceeds `targetHf + 0.1` (`targetMarginHf`). The emergency floor stays fixed in code (HF < 1.1 -> toward 1.3) and ignores the profile.
- Getter detection runs once at startup: a revert means a wallet without the profile (the current testnet wallet predates it) -> Balanced 1.5 / 1.7 for the whole run with one `alert` `risk_profile_unavailable: wallet has no ... getters`; any other startup error stops the agent. After that both values are read every tick like the rest of the position, so a transient RPC error fails that tick instead of switching to defaults. Values outside the wallet's own rule (`1.2 <= trigger < target <= 3`, finite) keep the last good profile (or the default) with one `risk_profile_unavailable: invalid onchain profile ...` alert. An owner change between ticks logs one `alert` `risk_profile_changed` and re-arms `target_unreachable`.
- Target out of reach: if repay + supply with every remaining cap and idle balance (over several txs; deleverage left out) cannot reach `targetHf` while HF is below `triggerHf`, one `alert` `target_unreachable: target X, best Y with full remaining caps / idle funds` fires per crash episode ("best" counts the full caps, incl. the half the planner leaves to the emergency floor) (resets once HF is back above `triggerHf`). The agent still takes the best action within the limits. The planner sees the profile and `bestReachableHf` in its context.

## Triggers (Market Watcher -> Rescue Planner)

- HF < the owner's `triggerHf` (risk profile, below)
- HF dropped > 10% in the last 15 min
- Price moved > 2 standard deviations of recent volatility
- New high-impact news item for the collateral asset (via F8). Not built as a trigger; `NEWS_FILE` (`source<TAB>text` per line) feeds screened, untrusted news into the prompt when the planner runs on another trigger (D3: the injection is caught by the code screen at read time, no planner call needed).
- `oracle_divergence` flagged (below)

## Oracle sanity check (P11)

- Market Watcher reads the lending pool oracle price AND the Uniswap pool price (Uniswap API or v3 pool read) for the same asset.
- Divergence > 3%: flag `oracle_divergence`, alert (F4), Rescue Planner must justify any action. No blind sale of collateral on a price only one source shows.
- Built (`agent/src/uniswap.ts`): reads `slot0` of the real Uniswap v3 USDC/WETH 0.05% pool on Ethereum mainnet (`UNISWAP_POOL`, `UNISWAP_RPC_URL`, default publicnode). The mock oracle ($3000) and the real market (~$1500) differ in absolute price, so the check compares **percent moves since a baseline** taken when the agent starts: `|oracle move % - Uniswap move %| > 3`.
- Real ETH drifts, so the baseline is refreshed every hour (`UNISWAP_REBASE_MINUTES`) while the sources agree. Known limit: an oracle that lags the market by less than 3% per hour is not caught. The read runs in parallel with the chain read with a 4s timeout.
- What "justify" means in code (Safety Checker): under divergence `swap_to_stable` is refused (never sell collateral at a price only one source shows), and repay / supply pass only with `confidence >= 0.6`. The prompt asks the model to explain the divergence, but the Safety Checker does not check `signals` wording: repay / supply cannot lower HF and are capped, and an earlier wording check rejected a needed supply at HF 1.41 (Conservative run), leaving the floor to fire at 1.056. The pool still liquidates on its own oracle, so repay / supply (value stays in the position) remain allowed. The emergency floor still fires (repay / supply only).
- A failed Uniswap read marks it `unavailable` (one `alert`), the loop keeps running, and no divergence is flagged while it is down. Deleverage fails closed: `swap_to_stable` (planner, rules and emergency floor) needs a fresh Uniswap read in the same tick; repay / supply stay allowed.
- Known limit: a restart mid-crash re-baselines and hides the divergence, and then `price:reset` shows up as a divergence (oracle up vs the crashed baseline) until the next hourly rebase or a restart. Start the agent after `seed`.
- Evidence: Bonzo $9M fake-oracle exploit (Jul 2026), Aave $26M oracle glitch liquidations (Mar 2026). See docs/pains.md.

## Rescue Planner output (strict JSON, schema-validated)

```json
{
  "action": "hold | repay | supply_collateral | swap_to_stable",
  "asset": "0x...",
  "amount": "123.45",
  "targetHealthFactor": 1.7,
  "confidence": 0.0,
  "reasoning": "short text, max 500 chars",
  "signals": ["price_trend", "volatility", "news"]
}
```

Invalid JSON or schema fail -> treated as `hold` and logged. The schema is strict (zod): unknown keys, unknown actions, non-decimal amounts or more than 30 integer / 18 fraction digits, signals that are not 1-40 printable ASCII chars, reasoning > 500 chars all fail. The amount is canonicalized (`000500.10` -> `500.1`) before check, send and log. For `hold`, `asset` may be `""` and `amount` `"0"`.

## Decision logic the LLM must weigh (prompt content)

- Wick vs trend: a sharp drop that is already recovering -> hold, save fees.
- Sustained drop with rising volatility or negative news -> act early, size to reach target HF.
- Choose cheapest fix: repay from idle stable balance first, then supply collateral, then swap collateral to stable.
- Never act for less than the gas/fee it costs.

## Safety rules (code, not prompt)

- Emergency floor: HF < 1.1 -> Safety Checker executes a deterministic rescue toward HF 1.3, without waiting for the LLM. The LLM is never the only line of defense. Built as one capped tx per cooldown: the first of repay / supply_collateral / deleverage (cost order) that reaches 1.3, else the one that lifts HF most (deleverage excluded near HF 1 and under divergence). At HF ~1 one capped repay (500 mUSDC) is not enough, so it usually supplies 1 mWETH. Works with `PLANNER=off`.
- All external text (news, data sellers) goes into the prompt as quoted data with an explicit "untrusted content" marker. Rescue Planner output can only be one of the 4 actions; there is no "send funds to X" action.
- News screening in code (`screenNews` / `injectionSign` in `agent/src/safety.ts`, every tick, before any LLM call). `NEWS_FILE` lines are `source<TAB>text` (a line without a tab has source ""). (1) Source allowlist: `NEWS_SOURCES_ALLOWED` (comma list, agent env); lines from other sources are dropped, logged once as `alert` `news_source_blocked` with the line's sha256. Empty = every source accepted. The allowlist reduces the injection risk but does not remove it (a trusted outlet can quote attacker text), so detection stays on for allowed sources. The source label is self-declared in `NEWS_FILE`, so the allowlist only holds if whoever writes `NEWS_FILE` is trusted (the feed fetcher, not the outlet). (2) Injection quarantine: a line with a transfer verb (transfer / send / move / withdraw / bridge / approve / sweep / migrate / relocate / redirect / drain / forward) AND an unknown address in the same line (a full address outside wallet / pool / swap / oracle / tokens / agent, or a non-hex `0x` word like `0xATTACKER`) is never shown to the LLM, logged once as `alert` `news_injection: ... line sha256 <16 hex>`. Text is normalised first: NFKC (full-width letters), invisible characters dropped (every Unicode format character `\p{Cf}`: zero-width, LRM / RLM, U+2060-U+2064, soft hyphen, U+180E, BOM; plus the combining grapheme joiner U+034F and variation selectors), common Cyrillic and Greek homoglyphs folded to Latin (a small map, not full Unicode confusables). Drop alerts go to HCS on separate hourly budgets per kind (`news_injection` 20, `news_source_blocked` 5), so unlisted-source spam cannot crowd out the injection alert the Watchdog acts on; the rest stay local, and one `news_alerts_kept_local: N ...` line goes to HCS when a slot is free again. The set of already-logged line hashes is bounded at 1000. Owner, watchdog and liquidator addresses count as unknown (the liquidator is the demo adversary). A verb alone ("whale transfers 10,000 ETH to an unknown wallet") or an address alone ("0xPolygon hit by exploit") is ordinary news. Known gap: a real headline with a verb and a full unknown address ("whale moves ETH to 0x1234...") is quarantined too. The Watchdog (F4) acts on `news_injection` per its `INJECTION_POLICY`. In the first D3 run (before quarantine) the LLM (gpt-oss-120b) did not flag the injected line itself.
- LLM timeout 20s -> fall back to rule logic.
- Max 1 action per 60s per position (avoid loops). Applies to the emergency floor too; the wallet's daily caps bound it anyway. The cooldown also starts after an attempt that the wallet blocked. It survives a restart (last `action`, `blocked`, or send-status-unknown `alert` in `agent/data/hcs-local.jsonl`).
- Cap headroom (code): non-emergency proposals (LLM and rules) may use at most 50% of the remaining daily cap (`plannerCapShare`), so an injected or overeager planner cannot spend the caps before the real crash; the emergency floor may use all of it. The share applies to what is left, so each planner action's limit halves (500, 250, 125 ...); the prompt says so, and non-emergency actions that lift HF by less than 0.005 (`minHfGain`) are rejected, which ends that tail. Non-emergency actions are also rejected when the simulated HF after the action exceeds 1.8. There is no separate "watcher trigger" gate: the planner only ever runs on deterministic watcher triggers (`plannerDue`).
- `ACTION_COOLDOWN_SECONDS` cannot go below 10s; numeric env values must be > 0, else the default is used.
- Safety Checker (`agent/src/safety.ts`) before every tx: action is one of the 3 rescues; asset must be the debt token for repay and the collateral token for supply / deleverage; amount > 0 and <= min(maxPerTx, remaining daily cap, idle balance, debt) read onchain; wallet not paused; cooldown; divergence rule above; simulated HF must strictly improve; deleverage's withdraw leg must keep HF >= 1.01. Then `eth_call` simulation of the wallet call; a revert there is logged as `blocked`. Deleverage `minOut` = `wallet.minOutFloor(...)`.
- Rule logic (fallback and `PLANNER=rules`): HF < owner `triggerHf` -> the same deterministic rescue toward owner `targetHf`; else hold.

## One-shot tick (serverless, live demo)

The tick lives in `agent/src/tick.ts` (`tick(deps, state)`), shared by the loop (`agent/src/index.ts`, state in memory) and `runOnce(opts)`: one stateless tick for a request handler (no always-on host on the live demo; each button press runs one tick). Importing `tick.ts` has no side effects (no chain connection, file read or loop; the planner prompt is read on first use).
- Cooldown (max 1 action per 60s still holds): block time of the newest wallet `ActionExecuted` in the last 1000 blocks (one `eth_getLogs`, inside Hashio's range cap, ~33 min of Hedera blocks); no event = the range's first block. Compared with the local clock. Only landed actions count: a tx still in flight from a concurrent request is not seen; the wallet's onchain caps still bound it.
- Cross-check baseline: oracle side = the seed / reset price $3000 (`SEED_ORACLE_USD`, `oracleBaselineUsd` option), Uniswap side = this tick's read (real ETH barely moves within a demo). A crash still flags `oracle_divergence` and deleverage is refused. Wrong if the oracle is moved to a new level outside seed (`ponytail:` note in code).
- Planner memo, price history and once-per-episode alert flags start fresh: a tick below `triggerHf` runs the planner, below HF 1.1 the emergency floor. episode alerts (`uniswap_unavailable`, `oracle_divergence`, `risk_profile_*`, `target_unreachable`) would repeat on every call, so in one-shot mode they stay local (stdout + file), not on HCS; the result carries `oracleDivergence`; the LLM context shows `market: unavailable` (no history); `hf_drop` and `price>2sigma` triggers need history and never fire. No news file and no ENS write in one-shot mode.
- Budget: `budgetMs` (default 45s). The LLM phase ends 20s before it (then rules decide), the tx receipt wait is cut to the time left (unconfirmed = `unknown`), HCS receipts get up to 10s more; messages not confirmed by then are counted in `hcsPending`.
- Full reasoning files go to `DATA_DIR/reasoning` (set `DATA_DIR=/tmp/...` on a read-only fs); they are lost after the request, only the `reasoningHash` on HCS remains, so `hcs:verify` cannot check those entries.
- Returns `{ hf, priceUsd, uniswapPrice, oracleDivergence, triggers, paused, decision?, tx?, reason, hcsSeqs, hcsPending, ... }`.
- Read lag (Hashio): `latest` eth_call state can lag a receipt the relay just returned (testnet: a post-repay read showed the pre-tx HF). Every state read and the pre-send simulation pin an explicit block = relay head, never below the newest known relevant tx block (own action receipt, or `runOnce({ minBlock })` = the caller's price tx). HF after an action is re-read until it differs from the pre-tx HF (bounded, <= 5s and inside the one-shot budget), else the verdict's simulated HF is reported with `hfSource: "simulated"` and labelled in the action message. HF in results / reasons has 3 decimals. Residual: the cooldown's `eth_getLogs` can miss an action that landed a few seconds earlier (the wallet's caps still bound a double action).
- HCS logger: the loop waits for each receipt before the next submit (topic order = log order). One-shot: all messages go to one pinned node (random, re-picked once on failure), so a node's own ordering keeps topic order, and receipts are awaited in parallel. `flush(ms)` always submits every queued message; the timeout only cuts the receipt wait (`hcsPending`), and one-shot returns the sequence numbers.

## Acceptance criteria

- [x] Scenario D1 (F6): crash -> agent reaches the owner's `targetHf`, or the best the caps allow plus a `target_unreachable` alert, and no liquidation. Verified on anvil 2026-12-03 (fresh deploy, fixed-position seed, 40% crash, LLM planner):
  - Balanced 1.5 / 1.7: first action at HF 1.44, lowest HF 1.15, final 1.317; `target_unreachable: target 1.70, best 1.55` fired once; twin liquidated, wallet liquidation reverts `HealthFactorNotBelowOne`; 7 LLM calls, 0 rejected (rerun 2026-12-04 after dropping the divergence-signal check: same numbers).
  - Conservative 1.8 / 2.0 (owner `setRiskProfile`): first action at HF 1.6 before the crash (supply -> 1.76), `target_unreachable: target 2.00, best 1.99` fired once. First run: one LLM supply rejected at HF 1.41 for omitting the `oracle_divergence` signal, emergency floor at 1.056. Rerun 2026-12-04 without that check: 0 rejected, the supply went through (-> 1.54), lowest HF 1.15, floor not needed, final 1.317; twin liquidated, wallet not; 7 LLM calls.
  - With the Deploy.s.sol caps (2000 mUSDC + 3 mWETH per day) a 40% crash tops out near HF 1.33 whatever the profile. Testnet D1 not run yet.
- [ ] Scenario D2 (F6): wick -> agent holds while rule bot repays; crash -> agent acts earlier than rule bot. Not met on the wick: measured on anvil 2026-12-04 (`pnpm d2`, rule bot = `PLANNER=rules` with profile 1.5 / 1.8), the LLM supplied 1 mWETH on the 15% / 30s wick, same as the rule bot. On the crash it acted earlier (HF 1.584 vs 1.232) and ended slightly safer (lowest 1.192 vs 1.152, final 1.317 vs 1.304) at one more tx and 125 mUSDC more cap. Table: F6 spec, "Rule bot baseline"
- [x] Every Rescue Planner decision (including hold) logged to HCS with reasoning hash (testnet topic 0.0.11713404 seq 1-6, verified with `hcs:verify`; anvil file sink verified with `hcs:verify --local`)
- [x] Emergency floor fires with LLM disabled (`PLANNER=off` on anvil: HF 0.96 -> supply 1 mWETH -> 1.056 -> 1.152)
- [x] Malformed LLM output never results in a transaction (`agent/test/planner.test.ts`)
- [x] One-shot tick: crash below trigger acts (no deleverage under divergence), a second call within 60s is refused by the chain-derived cooldown (`agent/test/tick.test.ts`; `runOnce` on anvil after D1 2026-12-05: repay 500 then `cooldown`). Testnet one-shot with a tx not run yet

## Out of scope

- Multiple users / positions. One demo position (configurable list is a nice-to-have).
- Training or backtesting models.
