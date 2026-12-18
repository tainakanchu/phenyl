#!/bin/bash
# Starts a local single-node replica set for the tests.
# Skipped when MONGODB_URL is set (an external MongoDB, e.g. the CI service
# container) or in CI.
if [ -n "$MONGODB_URL" ] || [ -n "$CI" ]; then
  echo "[init-mongodb.sh] Using the external MongoDB at ${MONGODB_URL:-mongodb://localhost:27017}; not starting mongod."
else
  mkdir -p test/tmp/mongodb
  mongod --dbpath test/tmp/mongodb --replSet phenyl-mongodb-replset --fork --syslog --port 27017
  mongosh --port 27017 --eval "rs.initiate({_id: 'phenyl-mongodb-replset', members: [{_id: 0, host: 'localhost:27017'}]})"
  mongosh --port 27017 --eval "while(true) {if (rs.isMaster().ismaster) break;sleep(1000)};"
fi
