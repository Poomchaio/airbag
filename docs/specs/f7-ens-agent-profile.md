# F7 - ENS Agent Profile & Policy Check

**Solves:** P9 (can't look up who an agent is or what rules it follows). Partners: ENS, Hedera (HCS-14).

**Priority:** Should. Built after F1-F6, before F8.

## Idea

The truth lives on Hedera (Guardrail Wallet values, HCS log). ENS gives the agent a human-readable name that points to that truth, so anyone who knows only the name can find and verify the agent.

Principle: **every important record points to something checkable onchain.** ENS is the claim; Hedera is the proof; the Control Panel (F5) compares them.

## Name

- Parent name on **Sepolia** (zero spend): `airbag.eth` (free on ENSv2 Sepolia on 2026-12-04; `ENS_PARENT_LABEL` picks another label if it is taken). Agent: `guardian.airbag.eth`.
- We can only create subnames under a name we own.

## Decision: ENSv2 on Sepolia (checked 2026-12-04)

- docs.ens.domains/learn/deployments: Sepolia now runs **ENSv2**; the ENSv1 Sepolia contracts "still exist but are no longer in use", and the Universal Resolver (`0xeEeE...EeEe`, same address as mainnet) resolves through ENSv2. Checked onchain: the UR proxy points at UniversalResolverV2, whose root registry maps `eth` to ETHRegistry `0xd4eb...a8b4`. So ENSv1 (Registry + Public Resolver) would not resolve; ENSv2 is the only working write path, and it is what the ENS track asks for.
- ENSIP-26 (Draft) defines `agent-context` and `agent-endpoint[<protocol>]` only. We publish `agent-context` (and `agent-endpoint[web]` when the panel is hosted); no ENSIP-26 key fits the Hedera claims, so they keep the `hedera.*` / `policy.*` keys below.
- Write access: ENSv2 **Enhanced Access Control** on a `PermissionedResolver`. `grantSetterRoles(setText(name, key, ""), agent)` gives the agent `ROLE_SET_TEXT` for exactly one key. Scope is per key, not per name (any name on that resolver), so the guardian resolver serves only `guardian.airbag.eth`; the parent has no resolver. Agent key: `status` and `lastAction` only; `setText(.., "description", ..)` from the agent reverts `EACUnauthorizedAccountRoles` (checked on the fork).
- Owner txs (all `cast send --account airbag-owner`, the same owner key as the Guardrail Wallet), script `agent/scripts/ens-setup.ts`, re-runnable (each step checks state first):
  1. VerifiableFactory `deployProxy(PermissionedResolverImpl, salt, initialize([(owner, ALL_ROLES)], [setText x 9]))`: resolver born with every record.
  2. `deployProxy(UserRegistryImpl, salt, initialize([(owner, ALL_ROLES)]))`: subname registry (addresses predicted with `predictProxyAddress`).
  3. MockUSDC `mint` (open on Sepolia) + `approve`; ETHRegistrar `commit`, wait 75s, `register("airbag", owner, secret, userRegistry, 0x0, 1 year, MockUSDC, 0)`: 8.000021 MockUSDC.
  4. UserRegistry `setParent(ETHRegistry, "airbag")`, `register("guardian", owner, 0x0, resolver, roles, parent expiry)`.
  5. Resolver `multicall(grantSetterRoles(status), grantSetterRoles(lastAction), setText for any stale owner record)`. Rerun the script after a cap change to refresh `policy.*`. A rerun also re-links the subname registry if its parent (registry or label) differs, re-points an existing guardian name at the guardian resolver, and clears `url` / `agent-endpoint[web]` when `ENS_URL` is unset. After a key rotation, `ENS_REVOKE_AGENTS=<old address>,..` revokes the old key's `status` / `lastAction` grants in the same multicall; grants cannot be listed onchain, so every run counts the holders per key (`getAssigneeCount`) and warns if more than the agent hold one (checked on the fork: extra grant -> warning, revoke run -> old key `hasRoles` false). The grant check uses resource `uint256(keccak256(bytes(key)))` (from `decodeSetter`); confirmed on the fork: `hasRoles` is true for the agent on `status` / `lastAction`, false on `description`.
- Verified on an anvil fork of Sepolia (owner impersonated, no key, no spend): 9 txs, ~2.1M gas in total; the Universal Resolver returns the records; rerun = "nothing to do"; an edited record is restored by a rerun with one tx.
- Agent writes (`agent/src/ens.ts`): one `multicall(setText...)` tx from the agent's EVM key on Sepolia after each executed action and on a pause / unpause seen by the watcher (only on a change; current values are read first, so a restart does not rewrite). Own serial queue, never awaited by a tick or a rescue; bursts coalesce into one tx; a failure is one `ens_update_failed` alert per failure streak. Off when `ENS_NAME` is unset, with `PLAN_ONCE=1`, and always off on anvil (31337), so local runs never touch the live profile. At most one write runs and one waits (an outage backlog collapses into one tx); an invalid `ENS_NAME` disables it with one alert instead of stopping the agent; a throwing alert callback cannot break the queue. On exit the HCS log and the ENS queue flush in parallel; ENS gets at most 10s, then a still-pending write is dropped and the process exits. After a failure the resolver is looked up again (the owner may re-point the name).

## Policy check (in F5 Control Panel)

1. Read all records for the name: one Universal Resolver call, `resolve(name, multicall(text(node, key) x 12))` (fixed key list). UR address from viem's `sepolia` chain, not from our code.
2. Verify and read the Guardrail Wallet at `hedera.wallet` (Hedera JSON-RPC): its runtime code (`eth_getCode`) must equal the code of this panel's own deployment (`dep.wallet`, read at runtime) compared by position: the two immutables (`agent`, `watchdog`) are inlined as 32-byte words at fixed offsets (5 + 3 in this build; found where the reference holds its own values, identical to the compiler's `immutableReferences`); the candidate must hold its `agent()` word in every agent slot, its `watchdog()` word in every watchdog slot, and be byte-identical everywhere else. Zero or equal agent / watchdog values are rejected, so a crafted code cannot swap or zero slots behind honest-looking getters. Then `agent()` / `watchdog()` / `paused()`, and `policy` / `symbol` / `decimals` per token named in `policy.*` (at most 10 entries).
3. Read the newest 5 HCS messages via `hedera.hcsTopic` (mirror node; their `payer_account_id` must be `hedera.account`), the account's EVM address (mirror node) and the `lastAction` receipt.
4. Compare each row of the table above: green when it matches, red with the reason when not, "checking" while a read is in flight. `lastAction = none` and the description records are info rows. Caps compare as canonical decimal strings (no float rounding); `lastAction` also needs the wallet's `ActionExecuted` event for the token that `policy.*` names for its symbol. A missing / invalid / unreadable wallet turns every wallet-derived row red, never "checking" forever.

**What green means.** `hedera.wallet` runs authentic GuardrailWallet code (same build as this panel's deployment), its `agent()` is `hedera.account`, its caps / pause state are the records' values, the topic's recent messages are paid by that account, and `lastAction` is that agent's call to that wallet. A contract that only answers the same getters (fake wallet, no guardrails) fails the code check, and then every wallet-derived row is red ("Cannot trust"). Not covered: the owner's own settings inside an authentic wallet (allowlisted pools / swapper, oracle, slippage). A different authentic wallet than this panel's deployment is a yellow "deployment" note, not a failure (the other cards show the panel's own wallet). Verified in the browser with an anvil fork of Hedera testnet + a Sepolia fork: a stub copying every getter -> red; a second real GuardrailWallet deployed with other immutables -> code green + "different wallet" note; the testnet wallet -> all green.

No hard-coded values: everything starts from the ENS name (default `VITE_ENS_NAME`, any name can be typed). The card is its own lazy chunk (ENS normalization data, ~31 kB gzip, stays out of the main bundle) and refreshes every 30s. Record text is rendered as React text only; explorer links are built only from values that passed the format checks. Pure compare logic: `web/src/identity.ts` (tests `web/test/identity.test.ts`); I/O: `web/src/ens.ts`; UI: `web/src/Identity.tsx`.

## HCS-14 (Could)

- Register a Universal Agent ID (UAID) with the Hashgraph Online Standards SDK.
- UAID profile points to Hedera account, HCS topic and ENS name.
- Hedera tracks suggest "ERC-8004 or HCS-14" for onchain agent identity.

## Acceptance criteria

- [x] `guardian.airbag.eth` resolves on Sepolia with the records above (live 2026-12-05: Universal Resolver returns `hedera.wallet` / `hedera.hcsTopic` / `status=active`; also verified end to end on an anvil fork earlier)
- [ ] Agent updates `status` and `lastAction` automatically after an action and on pause (updater verified on the fork: one coalesced `multicall(setText)` tx, unchanged values send nothing, a key without the grant is reported once; live Sepolia grant for the agent key is in place; full agent loop write against live Sepolia not yet recorded)
- [x] Control Panel shows green when records match Hedera, red with reason when they don't (test by editing one record): verified in the browser against the fork + live Hedera testnet; owner edit of `policy.maxPerTx` to 900 -> red "mUSDC: record 900, wallet 500"; setup rerun restored it
- [x] Works from the name alone, no hard-coded addresses (unknown name -> "Name not found on Sepolia ENS (no resolver)", invalid name -> "Not a valid ENS name.")
- [ ] (Could) UAID registered; agent includes it in every HCS message (out of scope for the deadline)

## Out of scope

- Mainnet ENS.
- Agent fleets / many subnames.
- ERC-8004 registries.
