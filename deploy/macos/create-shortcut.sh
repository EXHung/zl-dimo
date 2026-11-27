#!/bin/bash
source "$(dirname "$0")/common.sh"

dimo_shortcut_dir="${DIMO_SHORTCUT_DIR:-$HOME/Desktop}"
dimo_app="$dimo_shortcut_dir/Dimo Travel.app"
mkdir -p "$dimo_app/Contents/MacOS"

"$dimo_node" --input-type=module - "$dimo_app" "$dimo_node" "$dimo_cli" ${dimo_args[@]+"${dimo_args[@]}"} <<'JS'
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [appDir, nodeBin, cliPath, ...options] = process.argv.slice(2);
const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Dimo Travel</string>
  <key>CFBundleDisplayName</key>
  <string>Dimo Travel</string>
  <key>CFBundleIdentifier</key>
  <string>vn.dimotravel.zalo-intelligence.launcher</string>
  <key>CFBundleVersion</key>
  <string>1.0</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleExecutable</key>
  <string>dimo-travel</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
`;
const launcher = `#!/bin/bash
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
${[nodeBin, cliPath, 'open', ...options].map(quote).join(' ')} >/dev/null 2>&1 || \\
  osascript -e 'display alert "Dimo Travel" message "Không khởi chạy được Dimo Travel. Hãy kiểm tra lại cài đặt Node.js và kho dữ liệu."'
`;
writeFileSync(join(appDir, 'Contents', 'Info.plist'), plist, { mode: 0o644 });
const binPath = join(appDir, 'Contents', 'MacOS', 'dimo-travel');
writeFileSync(binPath, launcher, { mode: 0o755 });
chmodSync(binPath, 0o755);
JS

echo "$dimo_app"
