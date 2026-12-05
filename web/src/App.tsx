import { Suspense, lazy, useMemo, useState } from "react";
import { AGENT_TOPIC, HASHSCAN, WATCHDOG_TOPIC, dep, hederaTestnet } from "./chain.ts";
import { Alerts, Toasts, isAlert } from "./Alerts.tsx";
import { CrashTest } from "./CrashTest.tsx";
import { Feed } from "./Feed.tsx";
import { Guardrails } from "./Guardrails.tsx";
import { useDeployTime, useLiquidations, useNow, usePosition, useTopic } from "./hooks.ts";
import { ago, consensusMs, liquidationsFor } from "./lib.ts";
import { Skeleton } from "./Position.tsx";
import { TestIt } from "./TestIt.tsx";
import { useInjectedWallet } from "./wallet.ts";

// F7 card in its own chunk: ENS name normalization data stays out of the main bundle.
const Identity = lazy(() => import("./Identity.tsx").then((m) => ({ default: m.Identity })));

const STALE_MS = 30_000;
const WATCHDOG_STALE_MS = 10 * 60_000;
/** No heartbeat for this long = the watchdog is simply not running (the live demo has no host for it), not an outage. */
const WATCHDOG_OFFLINE_MS = 60 * 60_000;
const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;

export function App() {
  const now = useNow();
  const pos = usePosition();
  const agent = useTopic(AGENT_TOPIC);
  const watchdog = useTopic(WATCHDOG_TOPIC);
  const wallet = useInjectedWallet();
  const deployedAt = useDeployTime();
  const liquidations = useLiquidations(deployedAt);
  const [connectError, setConnectError] = useState<string>();

  // Alerts about a previous wallet deployment are history, not something to act on.
  const alerts = useMemo(
    () =>
      [...agent.msgs, ...watchdog.msgs]
        .filter((m) => isAlert(m) && (deployedAt === undefined || consensusMs(m.consensus) >= deployedAt))
        .sort((a, b) => consensusMs(b.consensus) - consensusMs(a.consensus)),
    [agent.msgs, watchdog.msgs, deployedAt],
  );
  const lastBeat = watchdog.msgs.find((m) => m.msg?.type === "heartbeat");
  const beatAge = lastBeat ? now - consensusMs(lastBeat.consensus) : undefined;
  const beatText = beatAge !== undefined ? ` (heartbeat ${ago(beatAge)})` : "";
  // unknown until the first successful read; error while the topic is unreadable (404, typo, mirror down).
  const watchdogBadge = watchdog.error
    ? { cls: "chip-bad", text: `Watchdog log unreachable${beatText}`, title: watchdog.error }
    : watchdog.at === undefined
      ? { cls: "", text: "Watchdog unknown", title: "Waiting for the first read of the watchdog topic" }
      : beatAge === undefined || beatAge > WATCHDOG_OFFLINE_MS
        ? { cls: "chip-off", text: "Watchdog offline (runs locally, see D3)", title: `No heartbeat in the last hour${beatText}: the watchdog is not hosted for the live demo` }
        : beatAge > WATCHDOG_STALE_MS
          ? { cls: "chip-bad", text: `Watchdog stale${beatText}`, title: "No heartbeat in the last 10 min" }
        : { cls: "chip-ok", text: `Watchdog ok${beatText}`, title: "" };
  const chainStale = !!pos.error || (pos.at !== undefined && now - pos.at > STALE_MS);
  // Screen readers hear only state changes, not the per-second "Updated Ns ago" tick.
  const chainState = pos.at === undefined ? (pos.error ? "Onchain data unavailable." : "Loading onchain data.") : chainStale ? "Onchain data is stale." : "Onchain data is live.";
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
            <span className={`chip ${watchdogBadge.cls}`} title={`${WATCHDOG_TOPIC}${watchdogBadge.title ? `: ${watchdogBadge.title}` : ""}`}>
              {watchdogBadge.text}
            </span>
          ) : null}
          {wallet.account ? (
            <span className="chip" title={wallet.account}>
              {isOwner ? "Owner " : "Viewer "}
              {short(wallet.account)}
            </span>
          ) : wallet.available ? (
            <>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setConnectError(undefined);
                  wallet.connect().catch((e: { code?: number }) =>
                    setConnectError(e?.code === 4001 ? "Connection rejected in the wallet." : "Could not connect the wallet."),
                  );
                }}
              >
                Connect wallet
              </button>
              {connectError ? (
                <span className="error small" role="alert">
                  {connectError}
                </span>
              ) : null}
            </>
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
          <span className="sr-only" role="status">
            {chainState}
          </span>
          <span className={chainStale ? "warn" : "muted"}>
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
        <CrashTest
          snap={pos.snap}
          history={pos.history}
          liquidations={liquidations}
          wallet={wallet}
          onTx={() => {
            pos.refresh();
            liquidations.refresh();
          }}
        />
        <div className="grid">
          <div className="col">
            <Guardrails snap={pos.snap} account={isOwner ? wallet.account : undefined} onTx={pos.refresh} />
            <Alerts alerts={alerts} now={now} />
            <Suspense fallback={<Skeleton title="Agent identity" />}>
              <Identity now={now} />
            </Suspense>
          </div>
          <div className="col">
            <Feed msgs={agent.msgs} error={agent.error} now={now} topic={AGENT_TOPIC} deployedAt={deployedAt} />
          </div>
        </div>
      </main>
      <footer className="muted small">
        Data: Hedera JSON-RPC relay and mirror node (testnet), ENS on Sepolia. Log and record text is shown as plain text.
      </footer>
      {/* Dock sits over the page so Crash test HF stays in view while demo buttons are pressed. */}
      <TestIt
        snap={pos.snap}
        twinLiquidated={liquidationsFor(liquidations.events, dep.unguarded).count > 0}
        now={now}
        onDone={() => {
          pos.refresh();
          liquidations.refresh();
        }}
      />
      <Toasts alerts={alerts} />
    </>
  );
}
