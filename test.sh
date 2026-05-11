#!/bin/bash


CONFIG=staging node test/complex/test.ts
CONFIG=production node test/complex/test.ts
node test/simple/test_simple.ts
