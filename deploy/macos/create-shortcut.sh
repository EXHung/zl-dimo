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
  <key>NSAppSleepDisabled</key>
  <true/>
  <key>LSArchitecturePriority</key>
  <array>
    <string>arm64</string>
    <string>x86_64</string>
  </array>
  <key>LSRequiresNativeExecution</key>
  <true/>
</dict>
</plist>
`;
const launcher = `#!/bin/bash
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
dimo_native=""
if [[ "$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null)" == 1 ]]; then dimo_native="/usr/bin/arch -arm64 -x86_64"; fi
$dimo_native ${[nodeBin, cliPath, 'open', ...options].map(quote).join(' ')} >/dev/null 2>&1 || \\
  (osascript -e 'display alert "Dimo Travel" message "Không khởi chạy được Dimo Travel. Nếu một cửa sổ Chrome DIMO cũ còn mở, hãy thoát hẳn nó (Cmd+Q) rồi bấm lại. Nếu vẫn lỗi, kiểm tra cài đặt Node.js và kho dữ liệu."' >/dev/null 2>&1 &)
`;
// The alert runs on its own and the launcher ends at once. While an alert waited for a click, macOS kept the app
// running, and a second click on the shortcut only brought it to the front instead of trying again.
writeFileSync(join(appDir, 'Contents', 'Info.plist'), plist, { mode: 0o644 });
const binPath = join(appDir, 'Contents', 'MacOS', 'dimo-travel');
writeFileSync(binPath, launcher, { mode: 0o755 });
chmodSync(binPath, 0o755);
JS

echo "$dimo_app"
