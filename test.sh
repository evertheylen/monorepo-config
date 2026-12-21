#!/bin/bash
set -eu

node --test test/profile.test.ts
CONFIG=staging node test/complex/test.ts
CONFIG=production CONFIG_OVERRIDES='{"some_util":{"foo":"patched"}}' node test/complex/test.ts
node test/simple/test_simple.ts
