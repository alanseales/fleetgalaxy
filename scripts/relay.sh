#!/bin/sh
# Zeus's alert feed, run as a Monitor in Zeus's session (since 2026-12-10): prints each new alert line and
# writes data/relay.json, {since, beat}, every 30 s so the board can say "watcher on since …" or "off since …".
umask 077 # data/ names sessions and repos: alerts.jsonl and relay.json are owner-only
cd "$(dirname "$0")/.." || exit 1
mkdir -p data && touch data/alerts.jsonl
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
( while :; do
    printf '{"since":"%s","beat":"%s"}\n' "$since" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > data/relay.json.tmp && mv data/relay.json.tmp data/relay.json
    sleep 30
  done ) &
beat=$!
trap 'kill $beat 2>/dev/null' EXIT INT TERM
tail -n 0 -F data/alerts.jsonl
