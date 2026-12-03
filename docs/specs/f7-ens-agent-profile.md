# F7 - ENS Agent Profile & Policy Check

**Solves:** P9 (can't look up who an agent is or what rules it follows). Partners: ENS, Hedera (HCS-14).

**Priority:** Should. Built after F1-F6, before F8.

## Idea

The truth lives on Hedera (Guardrail Wallet values, HCS log). ENS gives the agent a human-readable name that points to that truth, so anyone who knows only the name can find and verify the agent.

Principle: **every important record points to something checkable onchain.** ENS is the claim; Hedera is the proof; the Control Panel (F5) compares them.

## Name

- Parent name on **Sepolia** (zero spend), e.g. `airbag.eth`. Agent: `guardian.airbag.eth`.
- We can only create subnames under a name we own.

## Records

Use ENSIP-26 agent record keys where one fits (check spec before building); otherwise these:

| Key | Written by | Value | Verified against (Hedera testnet) |
|---|---|---|---|
| `hedera.account` | Owner (setup script) | Agent `0.0.x` | Guardrail Wallet `agent()` equals this account |
| `hedera.wallet` | Owner (setup script) | Guardrail Wallet EVM address | Contract exists, `agent()` matches above |
| `hedera.hcsTopic` | Owner (setup script) | Decision log topic ID | Recent messages on mirror node, sent by `hedera.account` |
| `policy.maxPerTx` | Owner (setup script) | e.g. `500` | Guardrail Wallet `maxPerTx(token)` |
| `policy.dailyCap` | Owner (setup script) | e.g. `2000` | Guardrail Wallet `dailyCap(token)` |
| `status` | **Agent, automatically** | `active` / `paused` | Guardrail Wallet `paused()` |
| `lastAction` | **Agent, automatically** | e.g. `repay 120 USDC @ <HashScan tx id>` | Tx exists, sent from the wallet, matches action |
| `description`, `url`, `avatar` | Owner | Standard records | - |

Agent-written records are updated after each executed action and on pause, so the profile is live, not a static label.

Write access for the agent: ENSv2 Enhanced Access Control (delegate only `status` and `lastAction`) if available on Sepolia; fallback: agent key owns its own subname.

## Policy check (in F5 Control Panel)

1. Read all records for the name (multicall, fixed key list).
2. Read Guardrail Wallet values via `hedera.wallet`.
3. Read recent HCS messages via `hedera.hcsTopic`.
4. Compare each row of the table above: green when it matches, red with the reason when not.

No hard-coded values: everything starts from the ENS name.

## HCS-14 (Could)

- Register a Universal Agent ID (UAID) with the Hashgraph Online Standards SDK.
- UAID profile points to Hedera account, HCS topic and ENS name.
- Hedera tracks suggest "ERC-8004 or HCS-14" for onchain agent identity.

## Acceptance criteria

- [ ] `guardian.airbag.eth` resolves on Sepolia with the records above
- [ ] Agent updates `status` and `lastAction` automatically after an action and on pause
- [ ] Control Panel shows green when records match Hedera, red with reason when they don't (test by editing one record)
- [ ] Works from the name alone, no hard-coded addresses
- [ ] (Could) UAID registered; agent includes it in every HCS message

## Out of scope

- Mainnet ENS.
- Agent fleets / many subnames.
- ERC-8004 registries.
