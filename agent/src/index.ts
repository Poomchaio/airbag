// Market Watcher (F2) loop: runs the shared tick (src/tick.ts) every TICK_SECONDS, keeping its state in memory
// (plus the cooldown from the local log, so it survives a restart). A stateless single tick is `runOnce` in tick.ts.
//
//   pnpm --filter agent dev                 # run the loop
//   PLAN_ONCE=1 pnpm --filter agent dev     # one forced planner decision, logged, no tx sent, then exit
import { readFileSync } from "node:fs";
import { connect } from "./chain.ts";
import { config, DATA_DIR } from "./config.ts";
import { makeEnsUpdater } from "./ens.ts";
import { makeLogger, safeErr } from "./hcs.ts";
import { knownAddresses, newsAlertBudget, screenNews } from "./safety.ts";
import { freshState, tick } from "./tick.ts";

const PLAN_ONCE = process.env.PLAN_ONCE === "1";
const chain = await connect();
const sink = config.hcsSink ?? (chain.chainId === 31337 ? "file" : "hcs");
const log = makeLogger({ agent: sink === "hcs" ? config.hederaAccountId! : chain.agentAddress, sink, topicId: config.hcsTopicId, accountId: config.hederaAccountId, key: config.hederaKey });
const known = knownAddresses(chain.dep, [chain.agentAddress]);
// F7: live ENS profile. Best effort on its own queue: never awaited by a tick or a rescue; one alert per failure streak.
const ens = config.ensName && config.evmKey && chain.chainId !== 31337 && !PLAN_ONCE
  ? makeEnsUpdater({ name: config.ensName, rpcUrl: config.ensRpcUrl, key: config.evmKey, onError: (e) => log("alert", { detail: `ens_update_failed: ${safeErr(e)}` }), onOk: (r, tx) => console.log(`[ens] ${Object.keys(r).join(", ")} -> ${tx}`) })
  : undefined;
console.log(`airbag agent: chain ${chain.chainId}, wallet ${chain.dep.wallet}, signer ${chain.agentAddress}, planner ${config.planner}, log sink ${sink}${sink === "hcs" ? ` topic ${config.hcsTopicId}` : ""}`);

const st = freshState({ lastActionMs: lastLoggedActionMs() }); // the cooldown survives a restart

/** Last tx attempt in the local log: action, blocked, or a send with unknown status. */
function lastLoggedActionMs(): number {
  try {
    const attempt = (m: { type?: string; detail?: string; tx?: string }) =>
      m.type === "action" || m.type === "blocked" || (m.type === "alert" && (!!m.tx || !!m.detail?.startsWith("send status unknown")));
    const lines = readFileSync(`${DATA_DIR}/hcs-local.jsonl`, "utf8").trim().split("\n").reverse();
    for (const line of lines) {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue; // one bad line must not lose the cooldown
      }
      if (!attempt(m)) continue;
      const ms = Date.parse(m.ts);
      return Number.isFinite(ms) && ms <= Date.now() ? ms : 0;
    }
    return 0;
  } catch {
    return 0;
  }
}

const newsDropped = new Set<string>(); // line hashes already logged (bounded below)
// HCS alerts per hour and kind; the rest stay local, so a flood of bad lines cannot run up topic fees. Separate
// budgets: unlisted-source spam must not crowd out the injection alert the Watchdog acts on.
const newsBudget = newsAlertBudget({ news_injection: 20, news_source_blocked: 5 });
/**
 * Reads NEWS_FILE (`source<TAB>text` per line) every tick and screens it in code before any LLM sees it: lines
 * from sources outside NEWS_SOURCES_ALLOWED are dropped, lines with an injection sign are quarantined. Each dropped
 * line is logged once as an alert (`news_source_blocked` / `news_injection`, with its sha256); the Watchdog acts
 * on `news_injection` per its INJECTION_POLICY.
 */
function screenNewsFile() {
  if (!process.env.NEWS_FILE) return;
  let lines: string[];
  try {
    lines = readFileSync(process.env.NEWS_FILE, "utf8").split("\n").map((l) => l.trim()).filter(Boolean).slice(-20);
  } catch {
    lines = [];
  }
  const r = screenNews(lines, config.newsSourcesAllowed, known);
  const kept = newsBudget.summary(Date.now());
  if (kept) log("alert", { detail: kept });
  for (const d of r.dropped) {
    if (newsDropped.has(d.hash)) continue;
    newsDropped.add(d.hash);
    if (newsDropped.size > 1000) newsDropped.delete(newsDropped.values().next().value!); // oldest first
    log("alert", { detail: d.detail }, { localOnly: !newsBudget.take(d.kind, Date.now()) });
  }
  st.news = r.accepted.slice(-5); // screened news for the planner (last 5)
}

let stopping = false;
const stop = () => {
  if (stopping) process.exit(130); // second Ctrl-C: exit now
  stopping = true;
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
while (!stopping) {
  try {
    screenNewsFile();
    await tick({ chain, log, ens, planOnce: PLAN_ONCE }, st);
  } catch (e) {
    console.error("[tick] error:", e); // RPC hiccup: keep watching
  }
  if (PLAN_ONCE) break;
  for (let i = 0; i < config.tickSeconds * 10 && !stopping; i++) await new Promise((r) => setTimeout(r, 100));
}
const [, ensDone = true] = await Promise.all([log.flush(), ens?.flush(10_000)]); // HCS never waits on Sepolia; ENS gets 10s
console.log(ensDone ? "agent stopped" : "agent stopped (ENS update still pending, dropped)");
if (!ensDone) process.exit(0); // a pending Sepolia receipt poll must not hang shutdown
