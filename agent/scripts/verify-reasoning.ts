// Audits the decision log: checks every reasoningHash against data/reasoning/<hash>.json
// (sha256 of the file must equal the hash). Source: the HCS topic via the Hedera mirror node, or the local mirror.
//   pnpm --filter agent hcs:verify [topicId]     (default: HCS_TOPIC_ID)
//   pnpm --filter agent hcs:verify --local       (data/hcs-local.jsonl, e.g. anvil runs with the file sink)
import { existsSync, readFileSync } from "node:fs";
import { DATA_DIR } from "../src/config.ts";
import { sha256 } from "../src/hcs.ts";

type Msg = { seq: number | string; type?: string; action?: string; reasoningHash?: unknown };
const parse = (seq: number | string, text: string): Msg => {
  try {
    const body = JSON.parse(text);
    return typeof body === "object" && body !== null ? { ...body, seq } : { seq, type: "unparseable" }; // seq last: not spoofable
  } catch {
    return { seq, type: "unparseable" }; // anyone can read the topic; never trust message bodies
  }
};
const msgs: Msg[] = [];
if (process.argv[2] === "--local") {
  readFileSync(`${DATA_DIR}/hcs-local.jsonl`, "utf8").split("\n").filter(Boolean).forEach((l, i) => msgs.push(parse(`L${i + 1}`, l)));
} else {
  const topic = process.argv[2] ?? process.env.HCS_TOPIC_ID;
  if (!topic || !/^0\.0\.\d+$/.test(topic)) throw new Error("usage: hcs:verify <0.0.topicId> | --local (or set HCS_TOPIC_ID)");
  let url: string | undefined = `https://testnet.mirrornode.hedera.com/api/v1/topics/${topic}/messages?limit=100`;
  while (url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`mirror node HTTP ${res.status}`);
    const page = (await res.json()) as { messages: { sequence_number: number; message: string }[]; links: { next: string | null } };
    for (const m of page.messages) msgs.push(parse(m.sequence_number, Buffer.from(m.message, "base64").toString("utf8")));
    url = page.links.next?.startsWith("/api/") ? `https://testnet.mirrornode.hedera.com${page.links.next}` : undefined;
  }
}

let checked = 0, missing = 0, bad = 0;
for (const msg of msgs) {
  if (msg.reasoningHash === undefined) continue;
  checked++;
  const hash = String(msg.reasoningHash);
  // Validated before it touches a file path.
  const status = !/^[0-9a-f]{64}$/.test(hash)
    ? "INVALID_HASH"
    : !existsSync(`${DATA_DIR}/reasoning/${hash}.json`)
      ? "missing"
      : sha256(readFileSync(`${DATA_DIR}/reasoning/${hash}.json`, "utf8")) === hash
        ? "ok"
        : "MISMATCH";
  if (status === "missing") missing++;
  else if (status !== "ok") bad++;
  const clean = (v: unknown) => String(v ?? "").replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "?").slice(0, 40); // no terminal escapes
  console.log(`#${msg.seq} ${clean(msg.type)} ${clean(msg.action)} ${clean(hash.slice(0, 12))}... ${status}`);
}
console.log(`${msgs.length} messages, ${checked} with reasoningHash: ${checked - missing - bad} match, ${missing} missing locally, ${bad} invalid or mismatched`);
process.exit(bad ? 1 : 0);
