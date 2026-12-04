// F7 owner setup: registers <label>.eth and guardian.<label>.eth on ENSv2 Sepolia, writes the profile records and
// lets the agent key write `status` / `lastAction` only. Re-runnable: every step checks onchain state first, so a run
// after a failure (or after the owner changes caps) only sends what is missing or out of date.
//
//   cd agent && HCS_TOPIC_ID=0.0.11713404 DRY_RUN=1 node scripts/ens-setup.ts   # print the plan, send nothing
//   cd agent && HCS_TOPIC_ID=0.0.11713404 node scripts/ens-setup.ts             # send as the owner (cast prompts)
//
// The owner signs with its Foundry keystore through `cast send --account $OWNER_ACCOUNT` (default airbag-owner,
// optional KEYSTORE_PASSWORD_FILE). No key is read by this script. Values come from contracts/deployments/296.json
// and live reads of the Guardrail Wallet (Hedera testnet) and the mirror node.
// Env: ENS_RPC_URL (Sepolia, default publicnode), ENS_PARENT_LABEL (default airbag), ENS_URL (optional panel link),
// HEDERA_RPC_URL / MIRROR_URL, CAST_UNLOCKED=1 (anvil fork only: send with --unlocked --from <owner>).
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createPublicClient, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, formatUnits, http, keccak256, labelhash, namehash, parseAbi, toHex, type Address, type Hex } from "viem";
import { sepolia } from "viem/chains";
import { loadDeployment } from "../src/config.ts";
import { AGENT_KEYS, dnsName, resolverAbi, ROLE_SET_TEXT } from "../src/ens.ts";

const env = process.env;
// ENSv2 protocol contracts on Sepolia (docs.ens.domains/learn/deployments, "Sepolia (ENSv2)"; ABIs verified on Sourcify).
const ENS = {
  ethRegistrar: "0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3",
  ethRegistry: "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4",
  factory: "0xda70306c98e97ece36f997a21368e53298572991",
  resolverImpl: "0x115eb53f0c60696633855f90b138178fb40b2b2c",
  userRegistryImpl: "0x9bd8a88719068d09ecee662f36c0e3856708366a",
  mockUsdc: "0x240b0316df57887dbbe58b586508b19e633a14aa", // registration is paid in MockUSDC; its mint() is open
} as const satisfies Record<string, Address>;
const ALL_ROLES = BigInt(`0x${"1".repeat(64)}`); // EACBaseRolesLib.ALL_ROLES
// RegistryRolesLib: what the owner keeps on the subname token (resolver, subregistry, renew, transfer).
const SUBNAME_ROLES = (1n << 24n) | ((1n << 24n) << 128n) | (1n << 20n) | ((1n << 20n) << 128n) | (1n << 16n) | ((1n << 28n) << 128n);
const YEAR = 31_536_000n;
const ZERO = "0x0000000000000000000000000000000000000000"; // no resolver / no subregistry

const RPC = env.ENS_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const HEDERA_RPC = env.HEDERA_RPC_URL ?? "https://testnet.hashio.io/api";
const MIRROR = env.MIRROR_URL ?? "https://testnet.mirrornode.hedera.com";
const LABEL = env.ENS_PARENT_LABEL ?? "airbag";
const PARENT = `${LABEL}.eth`;
const NAME = `guardian.${PARENT}`;
const DRY = env.DRY_RUN === "1";
const topic = env.HCS_TOPIC_ID;
if (!topic || !/^0\.0\.\d+$/.test(topic)) throw new Error("set HCS_TOPIC_ID (agent decision log topic, e.g. 0.0.11713404)");

const dep = loadDeployment(296) as ReturnType<typeof loadDeployment> & { owner: Address };
const owner = dep.owner;
const signer = env.CAST_UNLOCKED === "1" ? ["--unlocked", "--from", owner] : ["--account", env.OWNER_ACCOUNT ?? "airbag-owner", ...(env.KEYSTORE_PASSWORD_FILE ? ["--password-file", env.KEYSTORE_PASSWORD_FILE] : [])];
const pub = createPublicClient({ chain: sepolia, transport: http(RPC) });
const hedera = createPublicClient({ transport: http(HEDERA_RPC) });

const abi = {
  registrar: parseAbi([
    "function isAvailable(string label) view returns (bool)",
    "function getRegisterPrice(string label, uint64 duration, address paymentToken) view returns (uint256 base, uint256 premium)",
    "function makeCommitment(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, bytes32 referrer) pure returns (bytes32)",
    "function MIN_COMMITMENT_AGE() view returns (uint64)",
    "function commit(bytes32 commitment)",
    "function register(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, address paymentToken, bytes32 referrer) returns (uint256)",
  ]),
  registry: parseAbi([
    "function findOwner(string label) view returns (address)",
    "function findExpiry(string label) view returns (uint64)",
    "function getSubregistry(string label) view returns (address)",
    "function getParent() view returns (address parent, string label)",
    "function getResolver(string label) view returns (address)",
    "function setResolver(uint256 anyId, address resolver)",
    "function setSubregistry(uint256 anyId, address registry)",
    "function setParent(address parent, string label)",
    "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)",
    "function initialize((address account, uint256 roleBitmap)[] grants)",
  ]),
  factory: parseAbi([
    "function deployProxy(address implementation, uint256 salt, bytes data) returns (address)",
    "function predictProxyAddress(address deployer, uint256 salt) view returns (address)",
  ]),
  erc20: parseAbi([
    "function balanceOf(address) view returns (uint256)",
    "function allowance(address, address) view returns (uint256)",
    "function approve(address, uint256) returns (bool)",
    "function mint(address to, uint256 amount)",
    "function symbol() view returns (string)",
    "function decimals() view returns (uint8)",
  ]),
  wallet: parseAbi(["function agent() view returns (address)", "function paused() view returns (bool)", "function policy(address) view returns (uint256 maxPerTx, uint256 dailyCap)"]),
};

let sent = 0;
/** One owner tx through cast (keystore signer). DRY_RUN prints it instead. */
function send(what: string, to: Address, data: Hex) {
  const args = ["send", to, data, "--rpc-url", RPC, ...signer, ...(env.CAST_FLAGS ?? "").split(" ").filter(Boolean)];
  console.log(`\n# ${what}\ncast ${args.map((a) => (a === RPC ? "$ENS_RPC_URL" : a)).join(" ")}`);
  sent++;
  if (DRY) return;
  execFileSync("cast", args, { stdio: "inherit" }); // cast prompts for the keystore password on this terminal
}
const code = async (a: Address) => ((await pub.getCode({ address: a })) ?? "0x") !== "0x";
const read = <T>(address: Address, a: readonly unknown[], functionName: string, args: readonly unknown[] = []) =>
  pub.readContract({ address, abi: a as never, functionName: functionName as never, args: args as never }) as Promise<T>;

// ---- Values: everything from the deployment file, the live wallet and the mirror node --------------------------
const W = { address: dep.wallet, abi: abi.wallet } as const;
const [agent, paused] = await Promise.all([hedera.readContract({ ...W, functionName: "agent" }), hedera.readContract({ ...W, functionName: "paused" })]);
const acct = (await (await fetch(`${MIRROR}/api/v1/accounts/${agent}`)).json()) as { account?: string };
if (!acct.account) throw new Error(`mirror node has no Hedera account for agent ${agent}`);
const policy = async (field: 0 | 1) =>
  (
    await Promise.all(
      [dep.mUSDC, dep.mWETH].map(async (t) => {
        const [p, sym, dec] = await Promise.all([
          hedera.readContract({ ...W, functionName: "policy", args: [t] }),
          hedera.readContract({ address: t, abi: abi.erc20, functionName: "symbol" }),
          hedera.readContract({ address: t, abi: abi.erc20, functionName: "decimals" }),
        ]);
        return `${formatUnits(p[field], dec)} ${sym}@${t}`;
      }),
    )
  ).join(", ");
const url = env.ENS_URL;
const records: Record<string, string> = {
  description: "Airbag guardian: AI liquidation-defense agent on Hedera testnet, inside an onchain Guardrail Wallet.",
  "agent-context": `Airbag guardian. Defends one lending position on Hedera testnet (chain 296) from liquidation. It can only repay, supply collateral or deleverage through the Guardrail Wallet in hedera.wallet, within the caps in policy.*. Every decision is logged to the HCS topic in hedera.hcsTopic. status and lastAction are written by the agent itself; check them against the wallet.`,
  "hedera.account": acct.account,
  "hedera.wallet": dep.wallet,
  "hedera.hcsTopic": topic,
  "policy.maxPerTx": await policy(0),
  "policy.dailyCap": await policy(1),
  // Unset ENS_URL clears both (a stale panel link must not outlive the hosting).
  url: url ?? "",
  "agent-endpoint[web]": url ?? "",
};
const initial: Record<string, string> = { status: paused ? "paused" : "active", lastAction: "none" };

const node = namehash(NAME);
const dns = dnsName(NAME);
const resolverSalt = BigInt(keccak256(encodeAbiParameters([{ type: "string" }, { type: "address" }, { type: "uint256" }], ["OwnedResolver", owner, 0n])));
const registrySalt = BigInt(keccak256(encodeAbiParameters([{ type: "string" }, { type: "bytes32" }, { type: "uint256" }], ["UserRegistry", namehash(PARENT), 0n])));
const resolver = await read<Address>(ENS.factory, abi.factory, "predictProxyAddress", [owner, resolverSalt]);
const userRegistry = await read<Address>(ENS.factory, abi.factory, "predictProxyAddress", [owner, registrySalt]);
const setText = (key: string, value: string) => encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dns, key, value] });

console.log(`ENS setup for ${NAME} (Sepolia ENSv2) as owner ${owner}${DRY ? " - DRY RUN, nothing is sent" : ""}`);
console.log(`agent ${agent} (${acct.account}), wallet ${dep.wallet}, resolver ${resolver}, subname registry ${userRegistry}`);
console.table({ ...records, ...initial });

// 1. Resolver (owner's PermissionedResolver proxy), created with every record already set.
if (!(await code(resolver))) {
  const init = encodeFunctionData({
    abi: resolverAbi,
    functionName: "initialize",
    args: [[{ account: owner, roleBitmap: ALL_ROLES }], Object.entries({ ...records, ...initial }).filter(([, v]) => v !== "").map(([k, v]) => setText(k, v))],
  });
  send("deploy the guardian resolver with all records", ENS.factory, encodeFunctionData({ abi: abi.factory, functionName: "deployProxy", args: [ENS.resolverImpl, resolverSalt, init] }));
}
// 2. Subname registry for <label>.eth.
if (!(await code(userRegistry))) {
  const init = encodeFunctionData({ abi: abi.registry, functionName: "initialize", args: [[{ account: owner, roleBitmap: ALL_ROLES }]] });
  send("deploy the subname registry", ENS.factory, encodeFunctionData({ abi: abi.factory, functionName: "deployProxy", args: [ENS.userRegistryImpl, registrySalt, init] }));
}
// 3. <label>.eth: commit, wait, register (paid in MockUSDC) with the subname registry. No resolver on the parent: the
// agent's per-key grant covers every name on the guardian resolver, so only guardian.<label>.eth may use it.
const parentOwner = await read<Address>(ENS.ethRegistry, abi.registry, "findOwner", [LABEL]);
if (parentOwner.toLowerCase() !== owner.toLowerCase()) {
  if (!(await read<boolean>(ENS.ethRegistrar, abi.registrar, "isAvailable", [LABEL]))) throw new Error(`${PARENT} is taken: set ENS_PARENT_LABEL to a free label`);
  const [base, premium] = await read<[bigint, bigint]>(ENS.ethRegistrar, abi.registrar, "getRegisterPrice", [LABEL, YEAR, ENS.mockUsdc]);
  const price = base + premium;
  console.log(`\n${PARENT} costs ${formatUnits(price, 6)} MockUSDC for 1 year`);
  if ((await read<bigint>(ENS.mockUsdc, abi.erc20, "balanceOf", [owner])) < price)
    send("mint MockUSDC (open mint on Sepolia)", ENS.mockUsdc, encodeFunctionData({ abi: abi.erc20, functionName: "mint", args: [owner, price] }));
  if ((await read<bigint>(ENS.mockUsdc, abi.erc20, "allowance", [owner, ENS.ethRegistrar])) < price)
    send("approve the ETH registrar", ENS.mockUsdc, encodeFunctionData({ abi: abi.erc20, functionName: "approve", args: [ENS.ethRegistrar, price] }));
  const secret = toHex(randomBytes(32));
  const ref = `0x${"0".repeat(64)}` as Hex;
  const commitment = await read<Hex>(ENS.ethRegistrar, abi.registrar, "makeCommitment", [LABEL, owner, secret, userRegistry, ZERO, YEAR, ref]);
  send(`commit ${PARENT}`, ENS.ethRegistrar, encodeFunctionData({ abi: abi.registrar, functionName: "commit", args: [commitment] }));
  const age = Number(await read<bigint>(ENS.ethRegistrar, abi.registrar, "MIN_COMMITMENT_AGE")) + 15;
  console.log(`# wait ${age}s (MIN_COMMITMENT_AGE + margin)`);
  if (!DRY) await new Promise((r) => setTimeout(r, age * 1000));
  send(`register ${PARENT}`, ENS.ethRegistrar, encodeFunctionData({ abi: abi.registrar, functionName: "register", args: [LABEL, owner, secret, userRegistry, ZERO, YEAR, ENS.mockUsdc, ref] }));
} else {
  if ((await read<Address>(ENS.ethRegistry, abi.registry, "getSubregistry", [LABEL])).toLowerCase() !== userRegistry.toLowerCase())
    send(`point ${PARENT} at the subname registry`, ENS.ethRegistry, encodeFunctionData({ abi: abi.registry, functionName: "setSubregistry", args: [BigInt(labelhash(LABEL)), userRegistry] }));
}
// 4. Subname registry knows its parent (canonical name), then guardian.<label>.eth.
const live = !DRY || (await code(userRegistry));
const parentLink = live ? await read<[Address, string]>(userRegistry, abi.registry, "getParent") : undefined;
if (!parentLink || parentLink[0].toLowerCase() !== ENS.ethRegistry || parentLink[1] !== LABEL)
  send("link the subname registry to its parent", userRegistry, encodeFunctionData({ abi: abi.registry, functionName: "setParent", args: [ENS.ethRegistry, LABEL] }));
if (!live || (await read<Address>(userRegistry, abi.registry, "findOwner", ["guardian"])).toLowerCase() !== owner.toLowerCase()) {
  const expiry = DRY && parentOwner.toLowerCase() !== owner.toLowerCase() ? BigInt(Math.floor(Date.now() / 1000)) + YEAR : await read<bigint>(ENS.ethRegistry, abi.registry, "findExpiry", [LABEL]);
  send(`register ${NAME}`, userRegistry, encodeFunctionData({ abi: abi.registry, functionName: "register", args: ["guardian", owner, ZERO, resolver, SUBNAME_ROLES, expiry] }));
} else if ((await read<Address>(userRegistry, abi.registry, "getResolver", ["guardian"])).toLowerCase() !== resolver.toLowerCase()) {
  send(`point ${NAME} at the guardian resolver`, userRegistry, encodeFunctionData({ abi: abi.registry, functionName: "setResolver", args: [BigInt(labelhash("guardian")), resolver] }));
}
// 5. Agent may write status / lastAction only (per-key EAC grant), and the owner records stay current.
const resolverLive = !DRY || (await code(resolver));
const eac = parseAbi([
  "function revokeRoles(uint256 resource, uint256 roleBitmap, address account) returns (bool)",
  "function getAssigneeCount(uint256 resource, uint256 roleBitmap) view returns (uint256 counts, uint256 mask)",
]);
// Previous agent keys (after a key rotation) to strip of their status / lastAction grant: ENS_REVOKE_AGENTS=0x..,0x..
const revokeFrom = (env.ENS_REVOKE_AGENTS ?? "").split(",").map((a) => a.trim()).filter((a) => {
  if (!a) return false;
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return void console.warn(`WARNING: ENS_REVOKE_AGENTS entry "${a}" is not an address, skipped.`);
  if (a.toLowerCase() === agent.toLowerCase()) return void console.warn(`WARNING: ENS_REVOKE_AGENTS entry ${a} is the current agent, skipped.`);
  return true;
}) as Address[];
const grants: Hex[] = [];
const revokes: Hex[] = [];
for (const key of AGENT_KEYS) {
  // EAC resource of a per-key grant = uint256(keccak256(bytes(key))) (PermissionedResolver.decodeSetter; confirmed on the fork).
  const res = BigInt(keccak256(toHex(key)));
  const has = resolverLive && (await read<boolean>(resolver, resolverAbi, "hasRoles", [res, ROLE_SET_TEXT, agent]));
  if (!has) grants.push(encodeFunctionData({ abi: resolverAbi, functionName: "grantSetterRoles", args: [setText(key, ""), agent] }));
  for (const old of revokeFrom)
    if (resolverLive && (await read<boolean>(resolver, resolverAbi, "hasRoles", [res, ROLE_SET_TEXT, old])))
      revokes.push(encodeFunctionData({ abi: eac, functionName: "revokeRoles", args: [res, ROLE_SET_TEXT, old] }));
}
const stale: Hex[] = [];
if (resolverLive && (await code(resolver)))
  for (const [k, v] of Object.entries(records)) {
    const cur = await read<Hex>(resolver, resolverAbi, "resolve", [dns, encodeFunctionData({ abi: resolverAbi, functionName: "text", args: [node, k] })]);
    if ((cur === "0x" ? "" : decodeFunctionResult({ abi: resolverAbi, functionName: "text", data: cur })) !== v) stale.push(setText(k, v));
  }
if (grants.length || revokes.length || stale.length) {
  const what = [grants.length ? `grant the agent ${AGENT_KEYS.join(" + ")}` : "", revokes.length ? `revoke ${revokes.length} old agent grant(s)` : "", stale.length ? `update ${stale.length} owner record(s)` : ""];
  send(what.filter(Boolean).join("; "), resolver, encodeFunctionData({ abi: resolverAbi, functionName: "multicall", args: [[...grants, ...revokes, ...stale]] }));
}

// Grants cannot be enumerated onchain, so count them: more than the agent's one means an old key still holds it.
if (!DRY)
  for (const key of AGENT_KEYS) {
    const res = BigInt(keccak256(toHex(key)));
    const [counts] = await read<[bigint, bigint]>(resolver, eac, "getAssigneeCount", [res, ROLE_SET_TEXT]);
    const n = Number((counts >> 4n) & 0xfn); // ROLE_SET_TEXT is nybble 1
    if (n > 1) console.warn(`WARNING: ${n} accounts may write "${key}" (expected 1, the agent). Rerun with ENS_REVOKE_AGENTS=<old agent address> to revoke.`);
  }

console.log(`\n${sent ? `${sent} owner tx${sent > 1 ? "s" : ""} ${DRY ? "planned" : "sent"}` : "nothing to do"}.`);
if (!DRY) {
  const got = await Promise.all(["hedera.wallet", "status", "lastAction"].map((key) => pub.getEnsText({ name: NAME, key }).catch((e: Error) => `error: ${e.message.split("\n")[0]}`)));
  console.log(`resolves via the Universal Resolver: hedera.wallet=${got[0]} status=${got[1]} lastAction=${got[2]}`);
}
