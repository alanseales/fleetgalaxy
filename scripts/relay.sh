#!/bin/sh
# The orchestrator's alert feed, run as a Monitor in the orchestrator's session (since 2026-12-10): prints each new alert line and
# writes data/relay.json, {since, beat}, every 30 s so the board can say "watcher on since …" or "off since …".
# `relay.sh --check` prints "on" or "off" (beat under 120 s old or not) and exits: the watcher's backstop, so a Monitor whose
# re-arm was lost (the expiry notice landed on a turn that failed, a usage limit or an API error) is restarted on the next check.
umask 077 # data/ names sessions and repos: alerts.jsonl and relay.json are owner-only
cd "$(dirname "$0")/.." || exit 1
stamp='\([0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z\)'
# Sets age, the seconds since the last beat in data/relay.json (empty when there is none), and old_since. Not run in $(…): its
# variables must reach the caller. The file is read before the loop rewrites it.
beat_age() {
  age= old_since=
  [ -f data/relay.json ] || return 0
  old=$(cat data/relay.json 2>/dev/null)
  old_since=$(printf '%s\n' "$old" | sed -n "s/.*\"since\":\"$stamp\".*/\1/p")
  old_beat=$(printf '%s\n' "$old" | sed -n "s/.*\"beat\":\"$stamp\".*/\1/p")
  [ -n "$old_beat" ] || return 0
  # GNU date reads -d; BSD (macOS) date reads -j -f
  beat_s=$(date -u -d "$old_beat" +%s 2>/dev/null || date -u -j -f %Y-%m-%dT%H:%M:%SZ "$old_beat" +%s 2>/dev/null)
  [ -n "$beat_s" ] && age=$(( $(date -u +%s) - beat_s ))
  return 0
}
fresh() { [ -n "$1" ] && [ "$1" -ge 0 ] && [ "$1" -lt 120 ]; }
# Only alerts newer than the last one printed (by their "at"), and none from before this start: the server rewrites
# alerts.jsonl whole when it trims it at start, and `tail -F` then prints the kept day of old alerts again as if new.
# A line with no readable "at" is printed (an alert is never dropped for its shape). The same filter as `--filter`, for tests.
fresh_only() {
  awk -v last="$1" '{
    if (match($0, /"at":"[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9][.0-9]*Z"/)) {
      at = substr($0, RSTART + 6, RLENGTH - 7)
      if (at !~ /\./) sub(/Z$/, ".000Z", at)
      if (at <= last) next
      last = at
    }
    print; fflush()
  }'
}
if [ "$1" = --filter ]; then
  fresh_only "$2"
  exit 0
fi
if [ "$1" = --check ]; then
  beat_age
  if fresh "$age"; then echo on; else echo off; fi
  exit 0
fi
mkdir -p data && touch data/alerts.jsonl
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
# A re-arm (the Monitor expires every 30 min, a gap of up to about a minute) keeps the old "since" while the last beat is under
# 120 s old, so the board does not say "on since" the restart.
# the fifo that joins tail to the filter below; made first, so a failure here leaves nothing running
pipe="data/.relay-$$.fifo"
rm -f "$pipe" && mkfifo -m 600 "$pipe" || exit 1
beat_age
if [ -n "$old_since" ] && fresh "$age"; then since=$old_since; fi
( while :; do
    # the tree went away (a test's scratch copy, a moved install): stop the whole relay rather than beat into nothing forever
    printf '{"since":"%s","beat":"%s"}\n' "$since" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > data/relay.json.tmp && mv data/relay.json.tmp data/relay.json || kill $$
    sleep 30
  done ) &
beat=$!
start="$(date -u +%Y-%m-%dT%H:%M:%S).000Z"
# tail and the filter run in the background, joined by a fifo so both pids are known, and are waited on: a signal
# interrupts `wait` at once, where a foreground pipeline would hold off the trap
tail -n 0 -F data/alerts.jsonl > "$pipe" 2>/dev/null &
feed=$!
fresh_only "$start" < "$pipe" &
filter=$!
trap 'kill $beat $feed $filter 2>/dev/null; rm -f "$pipe"' EXIT
trap 'exit 143' INT TERM
wait $filter
