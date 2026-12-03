// Audits the decision log: checks every reasoningHash against data/reasoning/<hash>.json
// (sha256 of the file must equal the hash). Source: the HCS topic via the Hedera mirror node, or the local mirror.
//   pnpm --filter agent hcs:verify [topicId]     (default: HCS_TOPIC_ID)
//   pnpm --filter agent hcs:verify --local       (data/hcs-local.jsonl, e.g. anvil runs with the file sink)
import { existsSync, readFileSync } from "node:fs";
import { DATA_DIR } from "../src/config.ts";
import { sha256 } from "../src/hcs.ts";

type Msg = { seq: number | string; type: string; action?: string; reasoningHash?: string };
const msgs: Msg[] = [];
if (process.argv[2] === "--local") {
  readFileSync(`${DATA_DIR}/hcs-local.jsonl`, "utf8").split("\n").filter(Boolean).forEach((l, i) => msgs.push({ seq: `L${i + 1}`, ...JSON.parse(l) }));
} else {
  const topic = process.argv[2] ?? process.env.HCS_TOPIC_ID;
  if (!topic) throw new Error("usage: hcs:verify <topicId> | --local (or set HCS_TOPIC_ID)");
  let url: string | undefined = `https://testnet.mirrornode.hedera.com/api/v1/topics/${topic}/messages?limit=100`;
  while (url) {
    const page = (await (await fetch(url)).json()) as { messages: { sequence_number: number; message: string }[]; links: { next: string | null } };
    for (const m of page.messages) msgs.push({ seq: m.sequence_number, ...JSON.parse(Buffer.from(m.message, "base64").toString("utf8")) });
    url = page.links.next ? `https://testnet.mirrornode.hedera.com${page.links.next}` : undefined;
  }
}

let checked = 0, missing = 0, bad = 0;
for (const msg of msgs) {
  if (!msg.reasoningHash) continue;
  const file = `${DATA_DIR}/reasoning/${msg.reasoningHash}.json`;
  const status = !existsSync(file) ? "missing" : sha256(readFileSync(file, "utf8")) === msg.reasoningHash ? "ok" : "MISMATCH";
  if (status === "missing") missing++;
  if (status === "MISMATCH") bad++;
  checked++;
  console.log(`#${msg.seq} ${msg.type} ${msg.action ?? ""} ${msg.reasoningHash.slice(0, 12)}... ${status}`);
}
console.log(`${msgs.length} messages, ${checked} with reasoningHash: ${checked - missing - bad} match, ${missing} missing locally, ${bad} mismatched`);
process.exit(bad ? 1 : 0);
