#!/bin/bash
source "$(dirname "$0")/common.sh"
dimo stop
for ((dimo_wait=0; dimo_wait<60; dimo_wait++)); do
  if ! launchctl print "$dimo_domain/$dimo_label" 2>/dev/null | grep -q 'state = running'; then exit 0; fi
  sleep 1
done
echo 'Collector has not exited. Check its status before forcing the task to stop.' >&2
exit 1
