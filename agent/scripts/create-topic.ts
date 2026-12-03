// Creates the Airbag HCS decision-log topic on Hedera testnet with the agent account as operator,
// then appends HCS_TOPIC_ID to agent/.env (non-secret). Run: pnpm --filter agent hcs:create-topic
import { appendFileSync, readFileSync } from "node:fs";
import { Client, PrivateKey, TopicCreateTransaction } from "@hashgraph/sdk";
import { AGENT_DIR, config } from "../src/config.ts";

if (config.hcsTopicId) throw new Error(`HCS_TOPIC_ID already set (${config.hcsTopicId}); unset it to create a new topic`);
if (!config.hederaAccountId || !config.hederaKey) throw new Error("set AGENT_ACCOUNT_ID and AGENT_PRIVATE_KEY in agent/.env");
const key = PrivateKey.fromStringECDSA(config.hederaKey);
const client = Client.forTestnet().setOperator(config.hederaAccountId, key);
// Submit key = agent key, so only the agent can write to its own log.
const resp = await new TopicCreateTransaction().setTopicMemo("Airbag decision log (F4)").setSubmitKey(key.publicKey).execute(client);
const topicId = (await resp.getReceipt(client)).topicId!.toString();
client.close();

const envPath = `${AGENT_DIR}.env`;
const sep = readFileSync(envPath, "utf8").endsWith("\n") ? "" : "\n";
appendFileSync(envPath, `${sep}HCS_TOPIC_ID=${topicId}\n`);
console.log(`topic ${topicId}  https://hashscan.io/testnet/topic/${topicId}`);
