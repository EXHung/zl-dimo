#!/bin/bash
source "$(dirname "$0")/common.sh"
[[ -f "$dimo_plist" ]]
dimo enable
if ! launchctl print "$dimo_domain/$dimo_label" >/dev/null 2>&1; then
  launchctl bootstrap "$dimo_domain" "$dimo_plist"
fi
launchctl kickstart "$dimo_domain/$dimo_label"
