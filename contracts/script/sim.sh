#!/usr/bin/env bash
# Crash simulator (F6). Drives MockOracle on an existing deployment.
#
#   script/sim.sh status                # prices + health factors
#   script/sim.sh crash [pct]           # drop mWETH pct% (default 40) in STEPS steps, STEP_SECONDS apart
#   script/sim.sh wick [pct]            # drop pct% (default 15), hold WICK_SECONDS, then reset
#   script/sim.sh reset                 # mWETH back to $3000, mUSDC $1
#   script/sim.sh seed                  # reset + both positions to HF 1.6 + reset caps (script/Seed.s.sol)
#   script/sim.sh liquidate [user]      # liquidator account liquidates user (default: unguarded twin)
#
# Keys come from Foundry keystores, never from env or the command line:
#   OWNER_ACCOUNT (default airbag-owner, or an absolute keystore file path): oracle owner / wallet owner. LIQUIDATOR_ACCOUNT (default airbag-liquidator).
#   Create with: cast wallet import <name> --interactive. cast/forge prompt for the password, or set
#   KEYSTORE_PASSWORD_FILE to a password file path (do not use ETH_PASSWORD: it breaks read-only cast calls).
# Env: RPC_URL (default local anvil). Loads ../.env (non-secret config) if present.
# Extra flags for Hedera (e.g. --legacy) via CAST_FLAGS / FORGE_FLAGS.
# Note: -30% on an HF 1.6 position only reaches HF 1.12; -40% reaches 0.96 (liquidatable).
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -f ../.env ]]; then
  if grep -Eq '^[^#]*(_KEY=0x|PRIVATE_KEY=)' ../.env; then
    echo "error: root .env contains a private key. It must hold non-secret config only." >&2
    echo "Move owner/liquidator keys to Foundry keystores (cast wallet import <name> --interactive)" >&2
    echo "and the agent / watchdog keys to agent/.env / watchdog/.env." >&2
    exit 1
  fi
  pre_env=$(export -p) # variables already set in the environment win over .env
  set -a; . ../.env; set +a
  eval "$pre_env"
fi

RPC_URL=${RPC_URL:-http://127.0.0.1:8545}
OWNER_ACCOUNT=${OWNER_ACCOUNT:-airbag-owner}
LIQUIDATOR_ACCOUNT=${LIQUIDATOR_ACCOUNT:-airbag-liquidator}
STEPS=${STEPS:-4}
STEP_SECONDS=${STEP_SECONDS:-30}
WICK_SECONDS=${WICK_SECONDS:-30}
CAST_FLAGS=${CAST_FLAGS:-}
FORGE_FLAGS=${FORGE_FLAGS:-}
PW_FLAGS=()
if [[ -n ${KEYSTORE_PASSWORD_FILE:-} ]]; then PW_FLAGS=(--password-file "$KEYSTORE_PASSWORD_FILE"); fi
BASE=300000000000 # $3000, 8 decimals

DEP="deployments/$(cast chain-id --rpc-url "$RPC_URL").json"
[[ -f "$DEP" ]] || { echo "no $DEP - run script/Deploy.s.sol first" >&2; exit 1; }
addr() { jq -r ".$1" "$DEP"; }
ORACLE=$(addr oracle) POOL=$(addr pool) WETH=$(addr mWETH) USDC=$(addr mUSDC)
WALLET=$(addr wallet) UNGUARDED=$(addr unguarded) OWNER=$(addr owner)

# shellcheck disable=SC2086 # CAST_FLAGS / FORGE_FLAGS are intentionally word-split
# A signer is a keystore name (~/.foundry/keystores) or an absolute path to a keystore file (demo.sh throwaways).
signer() { if [[ $1 == */* ]]; then SIGNER=(--keystore "$1"); else SIGNER=(--account "$1"); fi; }
send_as() { local acct=$1; shift; signer "$acct"; cast send --rpc-url "$RPC_URL" "${SIGNER[@]}" ${PW_FLAGS[@]+"${PW_FLAGS[@]}"} $CAST_FLAGS "$@" >/dev/null; }
call() { cast call --rpc-url "$RPC_URL" "$@" | awk '{print $1}'; }
set_price() { send_as "$OWNER_ACCOUNT" "$ORACLE" "setPrice(address,uint256)" "$WETH" "$1"; echo "mWETH = \$$(($1 / 100000000))"; }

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
    send_as "$OWNER_ACCOUNT" "$ORACLE" "setPrice(address,uint256)" "$USDC" 100000000
    status ;;
  seed)
    signer "$OWNER_ACCOUNT"
    out=$(forge script script/Seed.s.sol --rpc-url "$RPC_URL" --broadcast \
      "${SIGNER[@]}" --sender "$OWNER" ${PW_FLAGS[@]+"${PW_FLAGS[@]}"} $FORGE_FLAGS 2>&1) || { echo "$out" >&2; echo "seed failed" >&2; exit 1; }
    grep -E "HF|idle|risk|Error|rror" <<<"$out" || true
    status ;;
  liquidate)
    user=${2:-$UNGUARDED}
    send_as "$LIQUIDATOR_ACCOUNT" "$USDC" "approve(address,uint256)" "$POOL" "$(cast max-uint)"
    send_as "$LIQUIDATOR_ACCOUNT" "$POOL" "liquidate(address,address,address,uint256)" "$WETH" "$USDC" "$user" "$(cast max-uint)"
    echo "liquidated $user"
    status ;;
  *) sed -n '2,17p' "$0"; exit 1 ;;
esac
