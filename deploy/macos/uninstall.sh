#!/bin/bash
source "$(dirname "$0")/common.sh"
bash "$(dirname "$0")/stop.sh"
if launchctl print "$dimo_domain/$dimo_label" >/dev/null 2>&1; then
  launchctl bootout "$dimo_domain/$dimo_label"
fi
rm -f -- "$dimo_plist"
rm -rf -- "${DIMO_SHORTCUT_DIR:-$HOME/Desktop}/Dimo Travel.app"
