#!/usr/bin/env bash
# Pull the latest version and install it. Settings and data are kept.
#   sudo deploy/update.sh
set -euo pipefail

[[ $EUID -eq 0 ]] || { echo "Run this with sudo." >&2; exit 1; }
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# No stash: that would quietly drop local edits, such as a customised agreement.md. Git keeps edits to
# files the update does not touch, and stops before changing anything if they overlap.
if ! git pull --ff-only; then
  echo "Nothing was updated. If git named local changes above, commit or discard them and try again." >&2
  exit 1
fi
exec deploy/install.sh
