#!/bin/bash
source "$(dirname "$0")/common.sh"
dimo status
launchctl print "$dimo_domain/$dimo_label" 2>/dev/null | grep 'state =' || true
