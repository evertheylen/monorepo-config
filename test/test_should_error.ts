import { defineEnvironment, setConfig } from "../dist/index.js";
import { z } from "zod";
import type { complex } from "./complex/config-def.ts";
import { some_util as configDef } from "./some_util/config-def.ts";

// @ts-expect-error Missing the required package 'some_util'.
setConfig(configDef, {});

setConfig(configDef, {
  some_util: {
    // @ts-expect-error 'foo' must be a string.
    foo: 123
  }
});

const incompleteProfile = {
  complex: { bla: 'test' },
  another_util: { foo2: 'test' }
};

// @ts-expect-error Missing the transitive dependency 'some_util'.
incompleteProfile satisfies typeof complex.input;

const env = defineEnvironment({ KEY: z.string().transform(value => value.length) });
env.KEY satisfies number;
// @ts-expect-error The schema's output is not its string input.
env.KEY satisfies string;
// @ts-expect-error Inputs are read-only.
env.KEY = 123;
// @ts-expect-error Undeclared environment variable.
env.UNKNOWN;
