#!/bin/bash
# Build the contract and deploy it to Stellar testnet.
# Needs: Stellar CLI >= 30, Rust with the wasm32v1-none target.
# Uses three CLI identities (created and funded by friendbot if missing):
#   cf-owner (issues invoices, withdraws), cf-recorder (books deposits), cf-payer (demo payer).
set -euo pipefail
cd "$(dirname "$0")/.."
NET=${NET:-testnet}
for k in cf-owner cf-recorder cf-payer; do
  stellar keys address "$k" >/dev/null 2>&1 || stellar keys generate "$k" --network "$NET" --fund
done
stellar contract build
ID=$(stellar contract deploy \
  --wasm target/wasm32v1-none/release/counterfoil.wasm \
  --source cf-owner --network "$NET" \
  -- --owner cf-owner --recorder cf-recorder)
LEDGER=$(stellar ledger latest --network "$NET" 2>/dev/null | grep -oE '[0-9]{5,}' | head -1 || true)
cat > counterfoil.json <<JSON
{
  "contractId": "$ID",
  "startLedger": ${LEDGER:-0}
}
JSON
echo "deployed: $ID"
cat counterfoil.json
