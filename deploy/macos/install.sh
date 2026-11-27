#!/bin/bash
source "$(dirname "$0")/common.sh"
"$dimo_node" -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major !== 24 || minor < 14) throw Error("DIMO requires Node.js 24.14 or newer in the 24.x series")'
cd "$dimo_project"
npm ci --ignore-scripts --no-fund
if [[ "$dimo_mode" = live ]]; then
  if [[ -n "${DIMO_ACCOUNT:-}" ]]; then
    dimo setup --account "$DIMO_ACCOUNT" --confirmed
  else
    dimo setup --confirmed
  fi
else
  dimo setup
fi
dimo_data_root="$(dimo paths | "$dimo_node" -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).root')"
umask 077
if [[ "${DIMO_INSTALL_AGENT:-0}" = 1 ]]; then
  mkdir -p "$HOME/Library/LaunchAgents" "$dimo_data_root/logs"
  if [[ -e "$dimo_plist" ]]; then
    echo "The launch agent already exists. Uninstall it first to change the configured DIMO workspace." >&2
    exit 1
  fi
  "$dimo_node" --input-type=module - "$dimo_plist" "$dimo_label" "$dimo_data_root" "$dimo_node" "$dimo_cli" ${dimo_args[@]+"${dimo_args[@]}"} <<'JS'
import { writeFileSync } from 'node:fs';
const [file, label, root, node, cli, ...options] = process.argv.slice(2);
const escape = value => value.replace(/[<>&]/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;'})[c]);
const str = value => '<string>' + escape(value) + '</string>';
const args = [node, cli, 'collect', ...options];
writeFileSync(file, '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
  '<plist version="1.0"><dict>' +
  '<key>Label</key>' + str(label) + '<key>ProgramArguments</key><array>' + args.map(str).join('') + '</array>' +
  '<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>' +
  '<key>ThrottleInterval</key><integer>120</integer>' +
  '<key>StandardErrorPath</key>' + str(root + '/logs/collector-stderr.log') + '</dict></plist>\n',
  { flag: 'wx', mode: 0o600 });
JS
  plutil -lint "$dimo_plist"
  launchctl bootstrap "$dimo_domain" "$dimo_plist"
fi
if [[ "${DIMO_REGISTER_MCP:-0}" = 1 ]]; then
  dimo_codex="$(command -v codex)"
  dimo_config="${CODEX_HOME:-$HOME/.codex}/config.toml"
  if "$dimo_codex" mcp get dimo-zalo >/dev/null 2>&1; then
    echo 'The dimo-zalo MCP entry already exists. Switch it explicitly before registering a different store.' >&2
    exit 1
  fi
  if [[ -f "$dimo_config" ]]; then
    cp "$dimo_config" "$(mktemp "$dimo_data_root/codex-config.XXXXXXXX")"
  fi
  "$dimo_codex" mcp add dimo-zalo -- "$dimo_node" "$dimo_cli" mcp ${dimo_args[@]+"${dimo_args[@]}"}
fi
if [[ "${DIMO_SKIP_SHORTCUT:-0}" != 1 ]]; then
  bash "$(dirname "$0")/create-shortcut.sh" >/dev/null
fi
dimo doctor
