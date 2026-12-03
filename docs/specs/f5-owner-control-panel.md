# F5 - Owner Control Panel

**Solves:** P7 (human oversight), P6 (see why), P2 (see position without watching chain)

## Goal

One page the owner (and anyone with the link) uses to see the agent think and act, and pull the brake.

## Sections

| Section | Shows | Source |
|---|---|---|
| Position | HF (big number + chart), collateral, debt, liquidation price | Lending pool via JSON-RPC |
| Live decisions | Feed of triggers, proposals, verdicts, actions with reasoning, link to HashScan | HCS topic via mirror node REST |
| Guardrails | Per-token caps, daily budget used (progress bar), paused state, **Pause** button (owner signs via MetaMask) | Guardrail Wallet |
| Identity (after F7) | ENS name, UAID, policy check per record (green/red + reason) | ENS Sepolia + Guardrail Wallet + HCS |
| Books | x402 revenue vs cost, net, balance | HCS ledger |
| Alerts | Toasts + list | Watchdog (F4) |

## Tech

- Vite + React + viem (Hedera JSON-RPC relay + Sepolia for ENS).
- Owner connects MetaMask on Hedera testnet (chain id 296).
- Read-only mode without wallet, so anyone can open the link.
- Host on a free tier (Cloudflare Pages / Vercel).

## Acceptance criteria

- [ ] Opens without wallet and shows live data
- [ ] Owner can pause/unpause from UI
- [ ] Decision feed updates within 10s of an HCS message
- [ ] Every action row links to HashScan
- [ ] Works at phone width

## Out of scope

- Auth, multi-user, settings editor (policy set via script).
