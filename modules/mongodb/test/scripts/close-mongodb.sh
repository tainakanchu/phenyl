#!/usr/bin/env bash
# Stops the mongod started by init-mongodb.sh (nothing to do when MONGODB_URL
# points at an external MongoDB, or in CI). Only the process recorded in the
# pid file is stopped, and the data directory is removed after it has exited.
set -u
if [ -n "${MONGODB_URL:-}" ] || [ -n "${CI:-}" ]; then
  echo "[close-mongodb.sh] Using an external MongoDB; nothing to stop."
  exit 0
fi

PIDFILE=test/tmp/mongod.pid
if [ -f "$PIDFILE" ]; then
  pid=$(cat "$PIDFILE")
  if kill "$pid" 2> /dev/null; then
    # Wait up to 30 s for a clean shutdown before removing its dbpath.
    for _ in $(seq 1 60); do
      kill -0 "$pid" 2> /dev/null || break
      # A zombie (not reaped because mongod forked) counts as exited.
      [ "$(ps -o stat= -p "$pid" 2> /dev/null | cut -c1)" = "Z" ] && break
      sleep 0.5
    done
  fi
fi
rm -rf test/tmp
