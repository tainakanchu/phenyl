#!/bin/bash
# Stops the mongod started by init-mongodb.sh (nothing to do when MONGODB_URL
# points at an external MongoDB, or in CI).
if [ -n "$MONGODB_URL" ] || [ -n "$CI" ]; then
  echo "[close-mongodb.sh] Using an external MongoDB; nothing to stop."
else
  pkill -x mongod > /dev/null
  rm -rf test/tmp/mongodb
fi
