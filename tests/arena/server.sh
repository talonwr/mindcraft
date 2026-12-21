#!/bin/bash
# The arena's Paper server (1.21.11, flat world, hard, RCON on 127.0.0.1). Never a launch agent: started by hand,
# stopped by hand, nothing left running.
#   tests/arena/server.sh start | stop | status | cleanup
# ARENA_HOME (default ~/builds/mc-arena) holds server/ (the Paper jar and its config) and the logs.
# ARENA_JAVA is a Java 21 (default Homebrew's openjdk@21, keg-only, not linked system-wide).
set -u
HOME_DIR="${ARENA_HOME:-$HOME/builds/mc-arena}"
SERVER="${ARENA_SERVER_DIR:-$HOME_DIR/server}"
JAVA="${ARENA_JAVA:-/opt/homebrew/opt/openjdk@21/bin/java}"
NODE="${ARENA_NODE:-/opt/homebrew/opt/node@22/bin/node}"
HEAP="${ARENA_HEAP:-3G}"
PIDFILE="$HOME_DIR/server.pid"
HERE="$(cd "$(dirname "$0")" && pwd)"

running() { [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; }

case "${1:-}" in
  start)
    if running; then echo "already running (pid $(cat "$PIDFILE"))"; exit 0; fi
    cd "$SERVER" || exit 1
    nohup "$JAVA" -Xms1G -Xmx"$HEAP" -XX:+UseG1GC -jar server.jar --nogui > "$HOME_DIR/server.log" 2>&1 &
    echo $! > "$PIDFILE"
    for i in $(seq 1 120); do
      if grep -q 'Done (' "$HOME_DIR/server.log" 2>/dev/null; then echo "server up (pid $(cat "$PIDFILE"))"; exit 0; fi
      if ! running; then echo "server exited; see $HOME_DIR/server.log"; exit 1; fi
      sleep 1
    done
    echo "server not ready after 120 s; see $HOME_DIR/server.log"; exit 1 ;;
  stop)
    if ! running; then echo "not running"; rm -f "$PIDFILE"; exit 0; fi
    "$NODE" "$HERE/rcon.js" stop >/dev/null 2>&1 || kill "$(cat "$PIDFILE")"
    for i in $(seq 1 60); do running || break; sleep 1; done
    if running; then kill -9 "$(cat "$PIDFILE")"; fi
    rm -f "$PIDFILE"; echo "server stopped" ;;
  status)
    if running; then echo "running (pid $(cat "$PIDFILE"))"; else echo "not running"; fi ;;
  cleanup)
    # anything of the arena's left behind: the server, RED's node processes, a recording Chromium
    "$0" stop
    pkill -f "tests/arena/bulk.js" 2>/dev/null
    for f in "$HOME_DIR"/agent*.pgid; do [ -f "$f" ] || continue; kill -9 -- -"$(cat "$f")" 2>/dev/null; rm -f "$f"; done
    pkill -f "tests/arena/run.js" 2>/dev/null
    pkill -f "$HOME_DIR/browsers/" 2>/dev/null
    echo "cleaned up" ;;
  *) echo "usage: $0 start|stop|status|cleanup"; exit 1 ;;
esac
