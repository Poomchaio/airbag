import { useMemo } from "react";
import { AGENT_TOPIC, HASHSCAN, WATCHDOG_TOPIC, dep, hederaTestnet } from "./chain.ts";
import { Alerts, Toasts, isAlert } from "./Alerts.tsx";
import { Feed } from "./Feed.tsx";
import { Guardrails } from "./Guardrails.tsx";
import { useNow, usePosition, useTopic } from "./hooks.ts";
import { ago, consensusMs } from "./lib.ts";
import { Position } from "./Position.tsx";
import { useInjectedWallet } from "./wallet.ts";

const STALE_MS = 30_000;
const WATCHDOG_STALE_MS = 10 * 60_000;
const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;

export function App() {
  const now = useNow();
  const pos = usePosition();
  const agent = useTopic(AGENT_TOPIC);
  const watchdog = useTopic(WATCHDOG_TOPIC);
  const wallet = useInjectedWallet();

  const alerts = useMemo(
    () => [...agent.msgs.filter(isAlert), ...watchdog.msgs.filter(isAlert)].sort((a, b) => consensusMs(b.consensus) - consensusMs(a.consensus)),
    [agent.msgs, watchdog.msgs],
  );
  const lastBeat = watchdog.msgs.find((m) => m.msg?.type === "heartbeat");
  const beatAge = lastBeat ? now - consensusMs(lastBeat.consensus) : undefined;
  const watchdogStale = !!WATCHDOG_TOPIC && watchdog.at !== undefined && (beatAge === undefined || beatAge > WATCHDOG_STALE_MS);
  const chainStale = !!pos.error || (pos.at !== undefined && now - pos.at > STALE_MS);
  const isOwner = !!wallet.account && !!pos.snap && wallet.account.toLowerCase() === pos.snap.owner.toLowerCase();

  return (
    <>
      <header className="top">
        <div className="brand">
          <h1>Airbag</h1>
          <p className="muted small">Sleep through the crash. Owner control panel.</p>
        </div>
        <div className="top-right">
          <span className="chip">{hederaTestnet.name}</span>
          {WATCHDOG_TOPIC ? (
            <span className={`chip ${watchdogStale ? "chip-bad" : "chip-ok"}`} title={WATCHDOG_TOPIC}>
              {watchdogStale ? `Watchdog stale${beatAge !== undefined ? ` (${ago(beatAge)})` : ""}` : `Watchdog ok${beatAge !== undefined ? ` (${ago(beatAge)})` : ""}`}
            </span>
          ) : null}
          {wallet.account ? (
            <span className="chip" title={wallet.account}>
              {isOwner ? "Owner " : "Viewer "}
              {short(wallet.account)}
            </span>
          ) : wallet.available ? (
            <button type="button" className="btn" onClick={() => void wallet.connect().catch(() => {})}>
              Connect wallet
            </button>
          ) : (
            <span className="muted small">Read-only. Owner controls need a browser wallet.</span>
          )}
        </div>
      </header>

      <main>
        <p className="meta small">
          <span>
            Wallet{" "}
            <a href={`${HASHSCAN}/contract/${dep.wallet}`} target="_blank" rel="noreferrer">
              {short(dep.wallet)}
            </a>
          </span>
          <span className={chainStale ? "warn" : "muted"} role="status">
            {pos.at === undefined
              ? pos.error
                ? `Cannot reach the RPC: ${pos.error}`
                : "Loading onchain data..."
              : chainStale
                ? `Stale: last update ${ago(now - pos.at)}${pos.error ? ` (${pos.error})` : ""}`
                : `Updated ${ago(now - pos.at)}`}
          </span>
          {wallet.account && !isOwner && pos.snap ? <span className="muted">Read-only: connected account is not the owner.</span> : null}
          {wallet.account && wallet.chainId !== undefined && wallet.chainId !== hederaTestnet.id ? (
            <span className="muted">Wallet on chain {wallet.chainId}; it will be asked to switch to 296 on send.</span>
          ) : null}
        </p>
        <div className="grid">
          <div className="col">
            <Position snap={pos.snap} history={pos.history} />
            <Guardrails snap={pos.snap} account={isOwner ? wallet.account : undefined} onTx={pos.refresh} />
            <Alerts alerts={alerts} now={now} />
          </div>
          <div className="col">
            <Feed msgs={agent.msgs} error={agent.error} now={now} topic={AGENT_TOPIC} />
          </div>
        </div>
      </main>
      <footer className="muted small">
        Data: Hedera JSON-RPC relay and mirror node (testnet). Log text comes from the agent and is shown as plain text.
      </footer>
      <Toasts alerts={alerts} />
    </>
  );
}
