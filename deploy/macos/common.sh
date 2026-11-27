#!/bin/bash
set -euo pipefail
dimo_project="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
dimo_node="$(command -v node)"
dimo_cli="$dimo_project/src/cli.mjs"
dimo_mode=mock
dimo_args=()
if [[ "${DIMO_LIVE:-0}" = 1 ]]; then
  dimo_mode=live
  dimo_args+=("--live")
fi
if [[ -n "${DIMO_DATA_DIR:-}" ]]; then dimo_args+=("--data-dir" "$DIMO_DATA_DIR"); fi
dimo_label="com.dimo.zalo-intelligence.$dimo_mode"
dimo_domain="gui/$(id -u)"
dimo_plist="$HOME/Library/LaunchAgents/$dimo_label.plist"
dimo() { "$dimo_node" "$dimo_cli" "$@" ${dimo_args[@]+"${dimo_args[@]}"}; }
