#!/usr/bin/env bash
# Crash simulator (F6). Drives MockOracle on an existing deployment.
#
#   script/sim.sh status                # prices + health factors
#   script/sim.sh crash [pct]           # drop mWETH pct% (default 40) in STEPS steps, STEP_SECONDS apart
#   script/sim.sh wick [pct]            # drop pct% (default 15), hold WICK_SECONDS, then reset
#   script/sim.sh reset                 # mWETH back to $3000, mUSDC $1
#   script/sim.sh seed                  # reset + both positions back to HF 1.6 (script/Seed.s.sol)
#   script/sim.sh liquidate [user]      # liquidate user (default: unguarded twin) if HF < 1
#
# Env: DEPLOYER_PRIVATE_KEY (oracle owner; also the liquidator), RPC_URL (default local anvil).
# Loads ../.env if present. Extra flags for Hedera (e.g. --legacy) via CAST_FLAGS / FORGE_FLAGS.
# Note: -30% on an HF 1.6 position only reaches HF 1.12; -40% reaches 0.96 (liquidatable).
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -f ../.env ]]; then set -a; . ../.env; set +a; fi

: "${DEPLOYER_PRIVATE_KEY:?set DEPLOYER_PRIVATE_KEY}"
RPC_URL=${RPC_URL:-http://127.0.0.1:8545}
STEPS=${STEPS:-4}
STEP_SECONDS=${STEP_SECONDS:-30}
WICK_SECONDS=${WICK_SECONDS:-30}
CAST_FLAGS=${CAST_FLAGS:-}
FORGE_FLAGS=${FORGE_FLAGS:-}
BASE=300000000000 # $3000, 8 decimals

DEP="deployments/$(cast chain-id --rpc-url "$RPC_URL").json"
[[ -f "$DEP" ]] || { echo "no $DEP - run script/Deploy.s.sol first" >&2; exit 1; }
addr() { jq -r ".$1" "$DEP"; }
ORACLE=$(addr oracle) POOL=$(addr pool) WETH=$(addr mWETH) USDC=$(addr mUSDC)
WALLET=$(addr wallet) UNGUARDED=$(addr unguarded)

# shellcheck disable=SC2086 # CAST_FLAGS / FORGE_FLAGS are intentionally word-split
send() { cast send --rpc-url "$RPC_URL" --private-key "$DEPLOYER_PRIVATE_KEY" $CAST_FLAGS "$@" >/dev/null; }
call() { cast call --rpc-url "$RPC_URL" "$@" | awk '{print $1}'; }
set_price() { send "$ORACLE" "setPrice(address,uint256)" "$WETH" "$1"; echo "mWETH = \$$(($1 / 100000000))"; }

status() {
  echo "mWETH price (8 dec): $(call "$ORACLE" "getPrice(address)(uint256)" "$WETH")"
  echo "wallet HF (1e18):    $(call "$POOL" "healthFactor(address)(uint256)" "$WALLET")"
  echo "unguarded HF (1e18): $(call "$POOL" "healthFactor(address)(uint256)" "$UNGUARDED")"
}

case "${1:-status}" in
  status) status ;;
  crash)
    pct=${2:-40}
    for ((i = 1; i <= STEPS; i++)); do
      set_price $((BASE * (100 * STEPS - pct * i) / (100 * STEPS)))
      if ((i < STEPS)); then sleep "$STEP_SECONDS"; fi
    done
    status ;;
  wick)
    set_price $((BASE * (100 - ${2:-15}) / 100))
    sleep "$WICK_SECONDS"
    set_price "$BASE"
    status ;;
  reset)
    set_price "$BASE"
    send "$ORACLE" "setPrice(address,uint256)" "$USDC" 100000000
    status ;;
  seed)
    forge script script/Seed.s.sol --rpc-url "$RPC_URL" --broadcast $FORGE_FLAGS | grep -E "HF|Error" || true
    status ;;
  liquidate)
    user=${2:-$UNGUARDED}
    send "$USDC" "approve(address,uint256)" "$POOL" "$(cast max-uint)"
    send "$POOL" "liquidate(address,address,address,uint256)" "$WETH" "$USDC" "$user" "$(cast max-uint)"
    echo "liquidated $user"
    status ;;
  *) sed -n '2,13p' "$0"; exit 1 ;;
esac
