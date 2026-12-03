// Audits the HCS decision log: fetches the topic's messages from the Hedera mirror node and checks every
// reasoningHash against data/reasoning/<hash>.json (sha256 of the file must equal the hash).
//   pnpm --filter agent hcs:verify [topicId]     (default: HCS_TOPIC_ID)
import { existsSync, readFileSync } from "node:fs";
import { DATA_DIR } from "../src/config.ts";
import { sha256 } from "../src/hcs.ts";

const topic = process.argv[2] ?? process.env.HCS_TOPIC_ID;
if (!topic) throw new Error("usage: hcs:verify <topicId> (or set HCS_TOPIC_ID)");
let url: string | undefined = `https://testnet.mirrornode.hedera.com/api/v1/topics/${topic}/messages?limit=100`;
let checked = 0, missing = 0, bad = 0;
while (url) {
  const page = (await (await fetch(url)).json()) as { messages: { sequence_number: number; message: string }[]; links: { next: string | null } };
  for (const m of page.messages) {
    const msg = JSON.parse(Buffer.from(m.message, "base64").toString("utf8"));
    if (!msg.reasoningHash) continue;
    const file = `${DATA_DIR}/reasoning/${msg.reasoningHash}.json`;
    const status = !existsSync(file) ? "missing" : sha256(readFileSync(file, "utf8")) === msg.reasoningHash ? "ok" : "MISMATCH";
    if (status === "missing") missing++;
    if (status === "MISMATCH") bad++;
    checked++;
    console.log(`#${m.sequence_number} ${msg.type} ${msg.action ?? ""} ${msg.reasoningHash.slice(0, 12)}… ${status}`);
  }
  url = page.links.next ? `https://testnet.mirrornode.hedera.com${page.links.next}` : undefined;
}
console.log(`${checked} messages with reasoningHash: ${checked - missing - bad} match, ${missing} missing locally, ${bad} mismatched`);
process.exit(bad ? 1 : 0);
