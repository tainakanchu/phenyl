#!/bin/bash
# Runs the test suite against a MongoDB:
# - MONGODB_URL (or CI) set: use that external MongoDB as is.
# - otherwise: start a local mongod (see init-mongodb.sh) and always stop it
#   afterwards, including on failure or interruption.
# pnpm does not reliably run "posttest" after a successful "test", so
# setup and teardown live in this one script instead of pre/post hooks.
set -u
cd "$(dirname "$0")/../.."

trap 'test/scripts/close-mongodb.sh' EXIT
test/scripts/init-mongodb.sh || exit $?
vitest run "$@"
