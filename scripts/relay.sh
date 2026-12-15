#!/bin/sh
# The orchestrator's alert feed, run as a Monitor in the orchestrator's session (since 2026-12-10): prints each new alert line and
# writes data/relay.json, {since, beat}, every 30 s so the board can say "watcher on since …" or "off since …".
umask 077 # data/ names sessions and repos: alerts.jsonl and relay.json are owner-only
cd "$(dirname "$0")/.." || exit 1
mkdir -p data && touch data/alerts.jsonl
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
# A re-arm (the orchestrator restarts this every 30 min, a gap of up to about a minute) keeps the old "since" while the last beat is
# under 120 s old, so the board does not say "on since" the restart. The old file is read before the loop rewrites it.
if [ -f data/relay.json ]; then
  old=$(cat data/relay.json 2>/dev/null)
  stamp='\([0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z\)'
  old_since=$(printf '%s\n' "$old" | sed -n "s/.*\"since\":\"$stamp\".*/\1/p")
  old_beat=$(printf '%s\n' "$old" | sed -n "s/.*\"beat\":\"$stamp\".*/\1/p")
  if [ -n "$old_since" ] && [ -n "$old_beat" ]; then
    # GNU date reads -d; BSD (macOS) date reads -j -f
    beat_s=$(date -u -d "$old_beat" +%s 2>/dev/null || date -u -j -f %Y-%m-%dT%H:%M:%SZ "$old_beat" +%s 2>/dev/null)
    age=$(( $(date -u +%s) - ${beat_s:-0} ))
    if [ -n "$beat_s" ] && [ "$age" -ge 0 ] && [ "$age" -lt 120 ]; then since=$old_since; fi
  fi
fi
( while :; do
    printf '{"since":"%s","beat":"%s"}\n' "$since" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > data/relay.json.tmp && mv data/relay.json.tmp data/relay.json
    sleep 30
  done ) &
beat=$!
trap 'kill $beat 2>/dev/null' EXIT INT TERM
tail -n 0 -F data/alerts.jsonl
