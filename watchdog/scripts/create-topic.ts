// Creates the Watchdog's own HCS topic on Hedera testnet (operator and submit key = the watchdog account), then
// appends WATCHDOG_TOPIC_ID to watchdog/.env (non-secret). Spends testnet HBAR. Run: pnpm --filter watchdog hcs:create-topic
import { appendFileSync, readFileSync } from "node:fs";
import { Client, PrivateKey, TopicCreateTransaction } from "@hashgraph/sdk";

const { WATCHDOG_TOPIC_ID, WATCHDOG_ACCOUNT_ID, WATCHDOG_PRIVATE_KEY } = process.env;
if (WATCHDOG_TOPIC_ID) throw new Error(`WATCHDOG_TOPIC_ID already set (${WATCHDOG_TOPIC_ID}); unset it to create a new topic`);
if (!WATCHDOG_ACCOUNT_ID || !WATCHDOG_PRIVATE_KEY) throw new Error("set WATCHDOG_ACCOUNT_ID and WATCHDOG_PRIVATE_KEY in watchdog/.env");
const key = PrivateKey.fromStringECDSA(WATCHDOG_PRIVATE_KEY);
const client = Client.forTestnet().setOperator(WATCHDOG_ACCOUNT_ID, key);
const resp = await new TopicCreateTransaction().setTopicMemo("Airbag watchdog alerts (F4)").setSubmitKey(key.publicKey).execute(client);
const topicId = (await resp.getReceipt(client)).topicId!.toString();
client.close();
const envPath = new URL("../.env", import.meta.url);
const sep = readFileSync(envPath, "utf8").endsWith("\n") ? "" : "\n";
appendFileSync(envPath, `${sep}WATCHDOG_TOPIC_ID=${topicId}\n`);
console.log(`topic ${topicId}  https://hashscan.io/testnet/topic/${topicId}`);
