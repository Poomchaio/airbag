#!/usr/bin/env bash
# Scenario D2 (F6): rule bot vs LLM agent on the same price path, local anvil only.
#
#   script/d2.sh [rules|llm ...]     # default: rules llm (two sequential runs, `seed` before each)
#
# Each run: seed (same position, caps reset) -> owner risk profile 1.5 / 1.8 (the spec rule "HF < 1.5 -> to 1.8")
# -> agent with PLANNER=<mode> -> wick (15%, back after WICK_SECONDS) -> settle -> crash (40%) -> liquidation
# attempt on the wallet -> rescues settle -> stop. Rule bot = PLANNER=rules: same watcher, Safety Checker, caps
# and emergency floor as the LLM agent; only the planner differs.
# Prints a markdown table and writes it to agent/data/d2/results.md (per-run logs in agent/data/d2/<mode>/).
#
# Env: EVM_PRIVATE_KEY = anvil's public account 1 key (the wallet's agent on a local deploy; required, so the real
# agent key never signs local txs). OWNER_ACCOUNT / LIQUIDATOR_ACCOUNT / KEYSTORE_PASSWORD_FILE as for sim.sh.
# Knobs: SETTLE_SECONDS (after wick, default 60), AFTER_CRASH_SECONDS (default 240), CRASH_PCT, WICK_PCT.
set -euo pipefail
cd "$(dirname "$0")/../.."
export RPC_URL=http://127.0.0.1:8545 # never testnet
[[ $(cast chain-id --rpc-url "$RPC_URL") == 31337 ]] || { echo "d2 runs on local anvil (31337) only" >&2; exit 1; }
[[ -n ${EVM_PRIVATE_KEY:-} ]] || { echo "set EVM_PRIVATE_KEY to anvil's public account 1 key" >&2; exit 1; }
PW_FLAGS=()
if [[ -n ${KEYSTORE_PASSWORD_FILE:-} ]]; then PW_FLAGS=(--password-file "$KEYSTORE_PASSWORD_FILE"); fi
SETTLE_SECONDS=${SETTLE_SECONDS:-60}
AFTER_CRASH_SECONDS=${AFTER_CRASH_SECONDS:-240}
DEP=contracts/deployments/31337.json
WALLET=$(jq -r .wallet $DEP) POOL=$(jq -r .pool $DEP) WETH=$(jq -r .mWETH $DEP) USDC=$(jq -r .mUSDC $DEP)
OUT=agent/data/d2
call() { cast call --rpc-url "$RPC_URL" "$@" | awk '{print $1}'; }
hf() { cast --to-unit "$(call "$POOL" "healthFactor(address)(uint256)" "$WALLET")" ether; }
spent() { cast --to-unit "$(call "$WALLET" "spentToday(address)(uint256)" "$1")" "$2"; }
now() { date -u +%Y-%m-%dT%H:%M:%S.000Z; }
r3() { printf %.3f "$1"; }

run() {
  local mode=$1 dir=$OUT/$1
  rm -rf "$dir"
  mkdir -p "$dir"
  echo "== $mode: seed"
  pnpm -s seed >"$dir/sim.log" 2>&1
  cast send --rpc-url "$RPC_URL" --account "${OWNER_ACCOUNT:-airbag-owner}" ${PW_FLAGS[@]+"${PW_FLAGS[@]}"} "$WALLET" \
    "setRiskProfile(uint256,uint256)" 1500000000000000000 1800000000000000000 >/dev/null
  # Own DATA_DIR per run: clean log, no cooldown carried over from an earlier run.
  (cd agent && DATA_DIR="$PWD/data/d2/$mode" PLANNER=$mode HCS_SINK=file TICK_SECONDS=5 \
    exec node --env-file-if-exists=.env src/index.ts) >"$dir/agent.log" 2>&1 &
  local agent=$!
  (while :; do echo "$(hf)"; sleep 1; done) >"$dir/hf.txt" 2>/dev/null &
  local sampler=$!
  sleep 20 # a few ticks + the Uniswap baseline before the first move

  local t_wick t_crash
  t_wick=$(now)
  echo "== $mode: wick"
  pnpm -s price:wick "${WICK_PCT:-15}" >>"$dir/sim.log" 2>&1
  sleep "$SETTLE_SECONDS"
  local wick_usdc wick_weth
  wick_usdc=$(spent "$USDC" 6) wick_weth=$(spent "$WETH" 18)

  t_crash=$(now)
  echo "== $mode: crash"
  pnpm -s price:crash "${CRASH_PCT:-40}" >>"$dir/sim.log" 2>&1
  sleep 20
  local liquidated=no
  if pnpm -s liquidate "$WALLET" >>"$dir/sim.log" 2>&1; then liquidated=yes; fi
  sleep "$AFTER_CRASH_SECONDS"
  local final
  final=$(hf)
  kill "$sampler"
  kill -INT "$agent"
  wait "$agent" || true

  local log=$dir/hcs-local.jsonl
  local wick_actions llm calls_fb rejected msgs crash_first gas=0 tx
  wick_actions=$(jq -s --arg a "$t_wick" --arg b "$t_crash" '[.[] | select(.type == "action" and .ts >= $a and .ts < $b)] | length' "$log")
  llm=$(jq -s '[.[] | select(.type == "proposal" and (.detail // "" | test("^(groq|gemini):")))] | length' "$log")
  calls_fb=$(jq -s --arg m "$mode" '[.[] | select($m == "llm" and .type == "proposal" and .detail == "rules")] | length' "$log")
  rejected=$(jq -s '[.[] | select(.type == "verdict" and (.detail | startswith("rejected")))] | length' "$log")
  msgs=$(wc -l <"$log" | tr -d ' ')
  # HF before the first crash action = the HF on its proposal (the action line carries the HF after it)
  crash_first=$(jq -rs --arg b "$t_crash" '. as $all | [.[] | select(.type == "action" and .ts >= $b)][0] as $a
    | if $a then "\($a.action) at HF \([$all[] | select(.type == "proposal" and .reasoningHash == $a.reasoningHash)][0].hf)" else "none" end' "$log")
  for tx in $(jq -r 'select(.type == "action" and .tx) | .tx' "$log"); do
    gas=$((gas + $(cast receipt --rpc-url "$RPC_URL" "$tx" gasUsed)))
  done
  local lowest
  lowest=$(grep -E '^[0-9.]+$' "$dir/hf.txt" | sort -g | head -1)
  local actions_all
  actions_all=$(jq -s '[.[] | select(.type == "action")] | length' "$log")
  printf '| %s | %s | %s mUSDC / %s mWETH | %s | %s mUSDC / %s mWETH | %s | %s | %s | %s | %s | %s (%s fell back to rules) | %s | %s |\n' \
    "$mode" "$wick_actions" "$wick_usdc" "$wick_weth" "$crash_first" "$(spent "$USDC" 6)" "$(spent "$WETH" 18)" \
    "$actions_all" "$gas" "$(r3 "$lowest")" "$(r3 "$final")" "$liquidated" "$llm" "$calls_fb" "$rejected" "$msgs" >>"$OUT/rows.md"
}

mkdir -p $OUT
rm -f $OUT/rows.md
modes=("$@")
[[ ${#modes[@]} -gt 0 ]] || modes=(rules llm)
for mode in "${modes[@]}"; do
  [[ $mode == rules || $mode == llm ]] || { echo "mode must be rules or llm: $mode" >&2; exit 1; }
done
for mode in "${modes[@]}"; do run "$mode"; done
{
  echo "D2 on anvil $(now): wick ${WICK_PCT:-15}% for ${WICK_SECONDS:-30}s, then ${CRASH_PCT:-40}% crash; risk profile 1.5 / 1.8"
  echo
  echo "| Planner | Actions on wick | Cap spent on wick | First crash action | Cap spent total | Actions total | Gas (agent txs) | Lowest HF | Final HF | Liquidated | LLM calls | Rejected | Log msgs |"
  echo "|---|---|---|---|---|---|---|---|---|---|---|---|---|"
  cat $OUT/rows.md
} | tee $OUT/results.md
