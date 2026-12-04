# F5 - Owner Control Panel

**Solves:** P7 (human oversight), P6 (see why), P2 (see position without watching chain)

## Goal

One page the owner (and anyone with the link) uses to see the agent think and act, pull the brake, and set how much risk the agent should tolerate.

## Sections

| Section | Shows | Source |
|---|---|---|
| Crash test (demo screen) | "With Airbag" (wallet) vs "Without Airbag" (unguarded twin): HF, collateral, debt, red LIQUIDATED badge with amounts + HashScan tx link, a Liquidate button per column (anyone) | Same multicall + pool `LiquidationCall` logs via mirror node |
| Position | HF (big number colored by the owner's risk profile + sparkline), collateral, debt, oracle price, liquidation price | Lending pool + oracle via JSON-RPC |
| Live decisions | Feed of triggers, proposals, verdicts, actions with reasoning, signals, link to HashScan | HCS topic via mirror node REST |
| Guardrails | Per-token caps (max per tx, daily cap), spent today (progress bar), paused state, risk profile, max slippage. Owner only: **Pause / Unpause** and the **risk profile** editor (owner signs via MetaMask) | Guardrail Wallet |
| Alerts | Toasts + list for `alert` / `pause` / `blocked` messages; "watchdog stale" badge | Agent topic + watchdog topic (F4) |
| Identity (after F7) | ENS name, UAID, policy check per record | Not built: add with F7 |
| Books | x402 revenue vs cost, net, balance | Not built: add with F8 |

## Tech

- Vite + React + viem in `web/`. Deps: react, react-dom, viem; dev: vite, @vitejs/plugin-react, typescript 6.0 (typescript-eslint does not support TS 7 yet), eslint, @eslint/js, typescript-eslint, eslint-plugin-react-hooks, globals, @types/react(-dom). No UI kit, state lib or chart lib (inline SVG sparkline).
- Network: Hedera testnet (296), Hashio relay, testnet mirror node. Addresses imported from `contracts/deployments/296.json` at build time. Topic ids from env (`VITE_HCS_TOPIC_ID`, optional `VITE_WATCHDOG_TOPIC_ID`).
- Chain reads: one Multicall3 `aggregate3` per poll (Multicall3 is at the canonical `0xcA11...CA11` on 296), every 8s. A failed read keeps the last good snapshot and shows "Stale: last update Xs ago". HF history for the sparkline is kept client-side while the page is open.
- Liquidation price: mWETH price at which HF = 1 with the mUSDC price fixed, from pool `collateralOf` / `debtOf` and the pool's `currentLiquidationThreshold` (80%).
- HF color: >= target green "Safe", trigger..target amber "Watch", < trigger red "Below trigger", < 1.1 critical. Label text as well as color.
- Feed: mirror node `/api/v1/topics/<id>/messages`, first 50 newest, then `sequencenumber=gte:<last+1>` every 4s (the mirror rejects `gt:0` with HTTP 400). Messages with a malformed consensus timestamp are dropped. The topic outlives redeploys: messages older than the current wallet's deploy block (`deployBlock` in the deployment file) are tagged "previous wallet" in the feed and left out of Alerts. Messages are decoded to known fields with checked types and rendered as text only (lint rule bans `dangerouslySetInnerHTML` / `innerHTML`): the log can carry attacker-influenced strings. Each message links to its HCS transaction on HashScan (consensus timestamp); `tx` links only when it is a 32-byte hex hash.
- Watchdog badge (only with `VITE_WATCHDOG_TOPIC_ID`): "unknown" before the first successful read, red "log unreachable" while reads fail, red "stale" when the newest `heartbeat` is older than 10 min (or none in the last 50 messages), else "ok".
- Owner: injected wallet (MetaMask). Controls render only when the connected account == `wallet.owner()`. On send: switch to 296 (add it if unknown), `simulateContract` first (a revert shows the decoded custom error, nothing is sent), then send, show the HashScan tx link and wait for the receipt.
- Risk profile editor: presets Conservative 1.8 / 2.0, Balanced 1.5 / 1.7, Aggressive 1.3 / 1.4 (F1 spec), or custom text inputs (any plain decimal, e.g. 1.33; no browser step validation). The text is parsed straight to 1e18 bigints and checked with the contract's rule (1.2 <= trigger < target <= 3) before `setRiskProfile`. Until edited, the form follows the onchain profile.
- Accessibility: screen readers hear only data-state changes (live / stale / unavailable), not the per-second "Updated Ns ago" text; a rejected wallet connect shows an error.
- Crash test card (`web/src/CrashTest.tsx`, logic in `lib.ts`, tested in `web/test/crash.test.ts`): the twin (`unguarded` in the deployment file) is read in the same multicall (no second loop). Liquidation history: mirror node `/api/v1/contracts/<pool>/results/logs` with `topic0` = `LiquidationCall` or `Borrow`, every 15s since the deploy block; the mirror only accepts topic filters with a timestamp range of at most 7 days, so the range is split into 7-day windows that share their boundary second (deduped by tx + log index; pages followed via `links.next`, a warning past 1000 events per window). The badge counts only liquidations after the user's latest `Borrow`: a liquidation always lowers the debt, `seed` borrows it back and the agent never borrows, so after a reseed the badge clears and older ones show as "Previous take: liquidated". Logs are decoded with checked shapes; the tx link shows only for a 32-byte hash. Liquidate: permissionless `liquidate(mWETH, mUSDC, user, max uint)` like `sim.sh liquidate`. The pool has no caller restriction (the twin's own EOA may liquidate itself); the only needs are mUSDC balance and allowance. Always simulated first: `HealthFactorNotBelowOne` renders as a green "Refused by the lending pool: HealthFactorNotBelowOne (HF 1.30 >= 1)" box, nothing sent, wallet not even asked to switch chain; a low allowance first checks the balance (OpenZeppelin v5 checks the allowance before the balance, so an empty account would otherwise pay for a useless approve), then approves exactly 50% of the user's mUSDC debt (the pool's close factor) and simulates again; a low balance says how much is held vs needed and sends nothing. Disabled without a connected wallet ("Connect a wallet holding mUSDC to try").
- Read-only mode without wallet, so anyone can open the link.
- Host on a free tier (Cloudflare Pages / Vercel): `pnpm --filter web build`, serve `web/dist`.

## Acceptance criteria

- [x] Opens without wallet and shows live data (testnet 2026-12-04: HF 1.600, $30k / $15k, liq price $1,875, caps 500 / 2000 mUSDC and 1 / 3 mWETH, Balanced 1.5 / 1.7, 1% slippage)
- [ ] Owner can pause/unpause from UI (simulation verified against testnet as the owner; the MetaMask send is untested)
- [ ] Owner can change the risk profile from UI (same: `setRiskProfile` simulation passes on testnet, invalid input blocked in the form, reverts decode e.g. `InvalidRiskProfile(1, 2)`, `OwnableUnauthorizedAccount`, `ExpectedPause`; send untested)
- [ ] Decision feed updates within 10s of an HCS message (4s poll of the mirror node; not timed against a fresh message, the testnet agent was not running)
- [x] Every action row links to HashScan (every message links to its HCS transaction; wallet tx hashes link to the transaction)
- [ ] Crash test card shows both positions, the twin's testnet liquidation, and refuses liquidating the Airbag wallet (testnet 2026-12-04, read-only: twin LIQUIDATED with 7,500 mUSDC covered / 4.5833 mWETH taken and the tx 0xc90f...a01a link, wallet HF 1.304; with a mock wallet as the demo liquidator, Liquidate on both columns showed "HealthFactorNotBelowOne (HF 1.30 >= 1)" / "(HF 1.04 >= 1)" from the real simulation, nothing sent. A real liquidation + approve through MetaMask is untested)
- [x] Works at phone width (360px, no horizontal scroll)
- [x] Hashio failure keeps the last data and shows "Stale" (simulated 502s in the browser)
- [x] "Watchdog stale" badge (checked with a topic that has no heartbeats)

## Out of scope

- Auth, multi-user.
- Editing caps, allowlists, slippage or withdrawals: owner script (`cast` / Foundry). The risk profile IS editable here, so the owner can tune how early the agent acts.
