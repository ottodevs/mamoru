#!/usr/bin/env bash
# Fetches the Solidity dependencies at pinned commits into lib/ (gitignored). Run from anywhere.
# Needs foundry: nix shell nixpkgs#foundry --command ./contracts/owner-ops/install.sh
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p lib
forge install --no-git \
  foundry-rs/forge-std@77041d2ce690e692d6e03cc812b57d1ddaa4d505
