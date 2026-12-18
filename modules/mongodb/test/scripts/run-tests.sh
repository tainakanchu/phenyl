#!/usr/bin/env bash
# Runs the test suite against a MongoDB:
# - MONGODB_URL (or CI) set: use that external MongoDB as is.
# - otherwise: start a local mongod (see init-mongodb.sh) and always stop it
#   afterwards, including on failure or interruption.
# pnpm does not run "posttest" after a successful "test", so setup and
# teardown live in this one script instead of pre/post hooks.
set -u
cd "$(dirname "$0")/../.."

# Only stop what init started: if init fails (e.g. port 27017 is taken by
# another mongod), there is nothing of ours to stop.
test/scripts/init-mongodb.sh || exit $?
trap 'test/scripts/close-mongodb.sh' EXIT
vitest run ${@+"$@"}
