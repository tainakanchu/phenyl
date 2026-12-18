#!/usr/bin/env bash
# Starts a local single-node replica set for the tests.
# Skipped when MONGODB_URL is set (an already running MongoDB). In CI the
# Nix job leaves it unset, so mongod comes from the flake's dev shell.
set -eu
if [ -n "${MONGODB_URL:-}" ]; then
  echo "[init-mongodb.sh] Using the external MongoDB at ${MONGODB_URL:-mongodb://localhost:27017}; not starting mongod."
  exit 0
fi

DBPATH=test/tmp/mongodb
# The pid file tells close-mongodb.sh which process is ours, so a mongod the
# developer runs separately is never stopped.
PIDFILE=test/tmp/mongod.pid
rm -rf "$DBPATH" "$PIDFILE"
mkdir -p "$DBPATH"
mongod --dbpath "$DBPATH" --replSet phenyl-mongodb-replset --fork --syslog \
  --port 27017 --pidfilepath "$PWD/$PIDFILE"
mongosh --quiet --port 27017 --eval "rs.initiate({_id: 'phenyl-mongodb-replset', members: [{_id: 0, host: 'localhost:27017'}]})"
mongosh --quiet --port 27017 --eval "while(true) {if (rs.isMaster().ismaster) break;sleep(1000)};"
