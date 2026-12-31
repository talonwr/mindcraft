#!/bin/bash
# (climb loop) Stops THIS worker's arena processes and nothing else: the loop's pool.js (or a bulk.js) and its runners (by this
# checkout's absolute path), RED's agents (the process groups recorded per slot in ARENA_HOME, only if still
# main.js / init_agent.js), any node whose working directory is this checkout and runs arena / RED code, the Paper
# server (pid file, then any java whose working directory is ARENA_HOME/server), the loop's caffeinate and guard.
# Never a broad pkill: on the Mini everything else is production.
#   ARENA_HOME=... tests/arena/worker-clean.sh
set -u
HOME_DIR="${ARENA_HOME:-$HOME/builds/mc-arena}"
DIR="$(cd "$(dirname "$0")/../.." && pwd)"
HERE="$DIR/tests/arena"
SERVER="${ARENA_SERVER_DIR:-$HOME_DIR/server}"

killpidfile() { [ -f "$1" ] || return 0; local p; p=$(cat "$1"); [ -n "$p" ] && [ "$p" != "$$" ] && kill "${2:--TERM}" "$p" 2>/dev/null; rm -f "$1"; }

# 1. the bulk and its runners
killpidfile "$HOME_DIR/loop-bulk.pid"
pkill -TERM -f "$HERE/pool.js" 2>/dev/null
pkill -TERM -f "$HERE/bulk.js" 2>/dev/null
pkill -TERM -f "$HERE/run.js" 2>/dev/null
sleep 3
pkill -KILL -f "$HERE/pool.js" 2>/dev/null
pkill -KILL -f "$HERE/bulk.js" 2>/dev/null
pkill -KILL -f "$HERE/run.js" 2>/dev/null
# 2. RED's agents: the recorded process groups (as agent.js checks: only if still mindcraft's)
for f in "$HOME_DIR"/agent*.pgid; do
  [ -f "$f" ] || continue
  g=$(cat "$f")
  if [ -n "$g" ] && [ "$g" -gt 1 ] && ps -axo pgid=,command= | awk -v g="$g" '$1==g' | grep -qE 'main\.js|init_agent\.js'; then kill -9 -- -"$g" 2>/dev/null; fi
  rm -f "$f"
done
# 3. orphans: node processes whose cwd is this checkout and that run RED / the arena
for p in $(lsof -a -c node -d cwd -Fpn 2>/dev/null | awk -v d="$DIR" '/^p/{p=substr($0,2)} /^n/{if (substr($0,2)==d) print p}'); do
  ps -o command= -p "$p" 2>/dev/null | grep -qE 'main\.js|init_agent\.js|tests/arena/' && kill -9 "$p" 2>/dev/null
done
# 4. the server: rcon stop / pid file (server.sh), then any java left in the server directory
ARENA_HOME="$HOME_DIR" "$HERE/server.sh" stop >/dev/null 2>&1
for p in $(lsof -a -c java -d cwd -Fpn 2>/dev/null | awk -v d="$SERVER" '/^p/{p=substr($0,2)} /^n/{if (substr($0,2)==d) print p}'); do kill -9 "$p" 2>/dev/null; done
# 5. the loop's caffeinate and guard (pid files only)
killpidfile "$HOME_DIR/loop-caff.pid"
killpidfile "$HOME_DIR/loop-guard.pid"
echo "clean"
