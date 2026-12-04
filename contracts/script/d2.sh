#!/usr/bin/env bash
# Scenario D2 (F6): rule bot vs LLM agent on the same price path, local anvil only.
#
#   script/d2.sh [rules|llm ...]     # default: rules llm (two sequential runs, `seed` before each)
#
# Each run: seed (same position, caps reset) -> owner risk profile 1.5 / 1.8 (the spec rule "HF < 1.5 -> to 1.8")
# -> agent with PLANNER=<mode> -> wick (15%, back after WICK_SECONDS) -> settle -> crash (40%) -> liquidation
# attempt on the wallet -> rescues settle -> stop. Rule bot = PLANNER=rules: same watcher, Safety Checker, caps
# and emergency floor as the LLM agent; only the planner differs. The owner's previous risk profile is restored
# at the end (also on abort).
# Prints a markdown table and writes it to agent/data/d2/results.md (per-run logs in agent/data/d2/<mode>/).
#
# Env (required): EVM_PRIVATE_KEY = anvil's public account 1 key (the wallet's agent on a local deploy, so the
# real agent key never signs local txs); OWNER_ACCOUNT / LIQUIDATOR_ACCOUNT keystore names (or absolute keystore file paths) and
# KEYSTORE_PASSWORD_FILE as for sim.sh (password prompts would skew the wick / crash timing). Root .env is not
# read here; sim.sh reads it, but the values set here win.
# Knobs: WICK_PCT, WICK_SECONDS (sim.sh, default 30), SETTLE_SECONDS (after the wick, default 60), CRASH_PCT,
# AFTER_CRASH_SECONDS (default 240).
set -euo pipefail
# Absolute before any cd (this script and sim.sh change directory); empty stays empty.
if [[ -n ${KEYSTORE_PASSWORD_FILE:-} && -f $KEYSTORE_PASSWORD_FILE ]]; then
  KEYSTORE_PASSWORD_FILE=$(cd "$(dirname "$KEYSTORE_PASSWORD_FILE")" && pwd)/$(basename "$KEYSTORE_PASSWORD_FILE")
fi
cd "$(dirname "$0")/../.."
export RPC_URL=http://127.0.0.1:8545 # never testnet
die() { echo "d2: $*" >&2; exit 1; }
chain=$(cast chain-id --rpc-url "$RPC_URL" 2>/dev/null || true)
[[ $chain == 31337 ]] || die "needs local anvil (31337) at $RPC_URL (is anvil running?)"
[[ -n ${EVM_PRIVATE_KEY:-} ]] || die "set EVM_PRIVATE_KEY to anvil's public account 1 key"
[[ -n ${OWNER_ACCOUNT:-} && -n ${LIQUIDATOR_ACCOUNT:-} ]] || die "set OWNER_ACCOUNT and LIQUIDATOR_ACCOUNT (keystore names or absolute keystore file paths)"
[[ -r ${KEYSTORE_PASSWORD_FILE:-} ]] || die "set KEYSTORE_PASSWORD_FILE (prompts would skew the timing)"
if running=$(pgrep -fl 'src/index.ts'); then die "an agent or watchdog is already running, stop it first:
$running"; fi
export OWNER_ACCOUNT LIQUIDATOR_ACCOUNT KEYSTORE_PASSWORD_FILE
modes=("$@")
[[ ${#modes[@]} -gt 0 ]] || modes=(rules llm)
for mode in "${modes[@]}"; do
  [[ $mode == rules || $mode == llm ]] || die "mode must be rules or llm: $mode"
done
SETTLE_SECONDS=${SETTLE_SECONDS:-60}
AFTER_CRASH_SECONDS=${AFTER_CRASH_SECONDS:-240}
DEP=contracts/deployments/31337.json
[[ -f $DEP ]] || die "no $DEP - deploy to anvil first (see CLAUDE.md, Local deploy)"
WALLET=$(jq -r .wallet $DEP) POOL=$(jq -r .pool $DEP) WETH=$(jq -r .mWETH $DEP) USDC=$(jq -r .mUSDC $DEP)
OUT=agent/data/d2
call() { cast call --rpc-url "$RPC_URL" "$@" | awk '{print $1}'; }
hf() { cast --to-unit "$(call "$POOL" "healthFactor(address)(uint256)" "$WALLET")" ether; }
spent() { cast --to-unit "$(call "$WALLET" "spentToday(address)(uint256)" "$1")" "$2" | awk '{print $1 + 0}'; }
now() { date -u +%Y-%m-%dT%H:%M:%S.000Z; }
nap() { sleep "$1" & wait $!; } # a trapped signal interrupts `wait`, not a foreground sleep
r3() { if [[ $1 =~ ^[0-9.]+$ ]]; then printf %.3f "$1"; else printf %s "$1"; fi; }
signer() { if [[ $1 == */* ]]; then SIGNER=(--keystore "$1"); else SIGNER=(--account "$1"); fi; } # as sim.sh
owner_send() { signer "$OWNER_ACCOUNT"; cast send --rpc-url "$RPC_URL" "${SIGNER[@]}" --password-file "$KEYSTORE_PASSWORD_FILE" "$@" >/dev/null; }

agent='' sampler=''
prev_trigger=$(call "$WALLET" "triggerHf()(uint256)") && prev_target=$(call "$WALLET" "targetHf()(uint256)") ||
  die "cannot read the wallet risk profile (stale $DEP? redeploy to anvil)"
PREV_PROFILE=("$prev_trigger" "$prev_target")
stop_run() {
  if [[ -n $sampler ]]; then kill "$sampler" 2>/dev/null || true; fi
  if [[ -n $agent ]]; then
    kill -TERM "$agent" 2>/dev/null || true # TERM: a background job ignores SIGINT until node installs its handler
    wait "$agent" 2>/dev/null || true
  fi
  agent='' sampler=''
}
cleanup() {
  stop_run
  owner_send "$WALLET" "setRiskProfile(uint256,uint256)" "${PREV_PROFILE[@]}" 2>/dev/null ||
    echo "d2: could not restore the risk profile ${PREV_PROFILE[*]}" >&2
}
trap cleanup EXIT
trap 'exit 130' INT TERM # runs the EXIT trap. An interrupted run leaves the oracle at the dropped price until the next seed.

run() {
  local mode=$1 dir=$OUT/$1
  rm -rf "$dir"
  mkdir -p "$dir"
  echo "== $mode: seed"
  pnpm -s seed >"$dir/sim.log" 2>&1 || { tail "$dir/sim.log" >&2; die "seed failed"; }
  owner_send "$WALLET" "setRiskProfile(uint256,uint256)" 1500000000000000000 1800000000000000000
  # Own DATA_DIR per run: clean log, no cooldown carried over from an earlier run.
  (cd agent && DATA_DIR="$PWD/data/d2/$mode" PLANNER=$mode HCS_SINK=file TICK_SECONDS=5 \
    exec node --env-file-if-exists=.env src/index.ts) >"$dir/agent.log" 2>&1 &
  agent=$!
  (while :; do hf || true; sleep 1; done) >"$dir/hf.txt" 2>/dev/null &
  sampler=$!
  nap 20 # a few ticks + the Uniswap baseline before the first move
  kill -0 "$agent" 2>/dev/null || { tail "$dir/agent.log" >&2; die "agent exited, see $dir/agent.log"; }

  # Wick window = from the drop to the crash start (incl. SETTLE_SECONDS): an action decided just before the
  # price returns but logged after the reset still counts as a wick action.
  local t_wick t_crash
  t_wick=$(now)
  echo "== $mode: wick"
  pnpm -s price:wick "${WICK_PCT:-15}" >>"$dir/sim.log" 2>&1
  nap "$SETTLE_SECONDS"
  local wick_usdc wick_weth
  wick_usdc=$(spent "$USDC" 6) wick_weth=$(spent "$WETH" 18)

  t_crash=$(now)
  echo "== $mode: crash"
  pnpm -s price:crash "${CRASH_PCT:-40}" >>"$dir/sim.log" 2>&1
  nap 20
  local liquidated=no
  if pnpm -s liquidate "$WALLET" >>"$dir/sim.log" 2>&1; then liquidated=yes; fi
  nap "$AFTER_CRASH_SECONDS"
  local final
  final=$(hf)
  kill -0 "$agent" 2>/dev/null || echo "d2: WARNING agent died mid-run, see $dir/agent.log" >&2
  stop_run

  local log=$dir/hcs-local.jsonl
  local wick_actions llm calls_fb rejected msgs crash_first gas=0 tx
  wick_actions=$(jq -s --arg a "$t_wick" --arg b "$t_crash" '[.[] | select(.type == "action" and .ts >= $a and .ts < $b)] | length' "$log")
  llm=$(jq -s '[.[] | select(.type == "proposal" and (.detail // "" | test("^(groq|gemini):")))] | length' "$log")
  calls_fb=$(jq -s --arg m "$mode" '[.[] | select($m == "llm" and .type == "proposal" and .detail == "rules")] | length' "$log")
  if [[ $mode == llm && $llm == 0 ]]; then echo "d2: WARNING llm run made 0 LLM decisions (no GROQ/GEMINI key in agent/.env?)" >&2; fi
  rejected=$(jq -s '[.[] | select(.type == "verdict" and (.detail | startswith("rejected")))] | length' "$log")
  msgs=$(wc -l <"$log" | tr -d ' ')
  # HF before the first crash action = the HF on its proposal (the action line carries the HF after it)
  crash_first=$(jq -rs --arg b "$t_crash" '. as $all | [.[] | select(.type == "action" and .ts >= $b)][0] as $a
    | if $a then "\($a.action) at HF \([$all[] | select(.type == "proposal" and .reasoningHash == $a.reasoningHash)][0].hf)" else "none" end' "$log")
  for tx in $(jq -r 'select(.tx) | .tx' "$log"); do # every tx the agent sent (action, blocked, unconfirmed)
    gas=$((gas + $(cast receipt --rpc-url "$RPC_URL" "$tx" gasUsed 2>/dev/null || echo 0)))
  done
  local lowest
  lowest=$(awk '/^[0-9.]+$/ && (m == "" || $1 < m) { m = $1 } END { print (m == "" ? "n/a" : m) }' "$dir/hf.txt")
  local actions_all
  actions_all=$(jq -s '[.[] | select(.type == "action")] | length' "$log")
  printf '| %s | %s | %s mUSDC / %s mWETH | %s | %s mUSDC / %s mWETH | %s | %s | %s | %s | %s | %s (%s fell back to rules) | %s | %s |\n' \
    "$mode" "$wick_actions" "$wick_usdc" "$wick_weth" "$crash_first" "$(spent "$USDC" 6)" "$(spent "$WETH" 18)" \
    "$actions_all" "$gas" "$(r3 "$lowest")" "$(r3 "$final")" "$liquidated" "$llm" "$calls_fb" "$rejected" "$msgs" >>"$OUT/rows.md"
}

mkdir -p $OUT
rm -f $OUT/rows.md
for mode in "${modes[@]}"; do run "$mode"; done
{
  echo "D2 on anvil $(now): wick ${WICK_PCT:-15}% for ${WICK_SECONDS:-30}s, then ${CRASH_PCT:-40}% crash; risk profile 1.5 / 1.8"
  echo
  echo "| Planner | Actions on wick | Cap spent on wick | First crash action | Cap spent total | Actions total | Gas (agent txs) | Lowest HF | Final HF | Liquidated | LLM calls | Rejected | Log msgs |"
  echo "|---|---|---|---|---|---|---|---|---|---|---|---|---|"
  cat $OUT/rows.md
} | tee $OUT/results.md
