#!/bin/bash
# (climb loop) Runs on a worker while its arena server is up (loop.js starts it with each chunk, replacing the
# last one) and stops the worker's arenas itself, within ~5 s, without waiting for the Mini:
#   memory free under GUARD_MIN_FREE %; swap over GUARD_SWAP_BASE_MB + GUARD_SWAP_MB; past GUARD_UNTIL (epoch s: the
#   end of the night window); with GUARD_IDLE=1 (Talon's laptop) on battery or any keyboard / mouse input; and no
#   chunk (loop-bulk.pid) running for GUARD_IDLE_MIN minutes (the loop is gone: nothing is left running).
# Writes ARENA_HOME/guard-trip.json with the reason, then runs worker-clean.sh. Exits when the server is down.
#   GUARD_MIN_FREE=30 GUARD_SWAP_MB=512 GUARD_SWAP_BASE_MB=1850 GUARD_UNTIL=... ARENA_HOME=... worker-guard.sh
set -u
HOME_DIR="${ARENA_HOME:-$HOME/builds/mc-arena}"
HERE="$(cd "$(dirname "$0")" && pwd)"
echo $$ > "$HOME_DIR/loop-guard.pid"
alive() { [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }
swap_mb() { sysctl -n vm.swapusage | awk '{for(i=1;i<=NF;i++) if($i=="used") {v=$(i+2); sub("M","",v); print int(v)}}'; }
idle_s() { ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print int($NF/1000000000); exit}'; }
BASE="${GUARD_SWAP_BASE_MB:-$(swap_mb)}"
LAST_IDLE=$(idle_s)
NOBULK_SINCE=$(date +%s)
sleep 5
while alive "$HOME_DIR/server.pid" || alive "$HOME_DIR/loop-bulk.pid"; do
  why=""
  now=$(date +%s)
  if [ -n "${GUARD_MIN_FREE:-}" ]; then
    free=$(memory_pressure | tail -1 | grep -o '[0-9]*' | head -1)
    [ -n "$free" ] && [ "$free" -lt "$GUARD_MIN_FREE" ] && why="memory free ${free}% < ${GUARD_MIN_FREE}%"
  fi
  if [ -z "$why" ] && [ -n "${GUARD_SWAP_MB:-}" ]; then
    s=$(swap_mb); [ -n "$s" ] && [ $((s - BASE)) -gt "$GUARD_SWAP_MB" ] && why="swap ${s} MB, was ${BASE} MB"
  fi
  if [ -z "$why" ] && [ -n "${GUARD_UNTIL:-}" ] && [ "$now" -ge "$GUARD_UNTIL" ]; then why="window over"; fi
  if [ -z "$why" ] && [ "${GUARD_IDLE:-0}" = 1 ]; then
    pmset -g batt | head -1 | grep -q 'AC Power' || why="on battery"
    i=$(idle_s)
    [ "${GUARD_INPUT:-1}" != 0 ] && [ -z "$why" ] && [ -n "$i" ] && [ -n "$LAST_IDLE" ] && [ "$i" -lt "$LAST_IDLE" ] && why="in use (input ${i}s ago)"
    LAST_IDLE=$i
  fi
  if alive "$HOME_DIR/loop-bulk.pid"; then NOBULK_SINCE=$now
  elif [ -z "$why" ] && [ $((now - NOBULK_SINCE)) -ge $(( ${GUARD_IDLE_MIN:-15} * 60 )) ]; then why="no chunk for ${GUARD_IDLE_MIN:-15} min"; fi
  if [ -n "$why" ]; then
    printf '{"at":"%s","epoch":%s,"reason":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$now" "$why" > "$HOME_DIR/guard-trip.json"
    rm -f "$HOME_DIR/loop-guard.pid"
    "$HERE/worker-clean.sh" >/dev/null 2>&1
    exit 0
  fi
  sleep 5
done
rm -f "$HOME_DIR/loop-guard.pid"
