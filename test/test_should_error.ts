import { defineEnvironment, loadConfigProfile, setConfig, type ConfigInput, type MergeConfigTypes } from "../dist/index.js";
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
incompleteProfile satisfies ConfigInput<typeof complex>;
// @ts-expect-error Making a dependency optional elsewhere cannot weaken a required contract.
incompleteProfile satisfies MergeConfigTypes<[typeof complex], [typeof configDef]>;
incompleteProfile satisfies MergeConfigTypes<[], [typeof complex]>;

const env = defineEnvironment({ KEY: z.string().transform(value => value.length), NAME: z.string() });
env.KEY satisfies number | undefined;
// @ts-expect-error A declared input may not have been supplied.
env.KEY satisfies number;
// @ts-expect-error The schema's output is not its string input.
env.KEY satisfies string | undefined;
// @ts-expect-error Inputs are read-only.
env.KEY = 123;
// @ts-expect-error Undeclared environment variable.
env.UNKNOWN;

const profile = {
  complex: { bla: env.NAME },
  another_util: { foo2: undefined },
  some_util: { foo: env.NAME },
} satisfies ConfigInput<typeof complex>;
profile satisfies MergeConfigTypes<[typeof complex]>;
profile satisfies MergeConfigTypes<[], [typeof complex]>;
configDef.output.foo satisfies string;

// @ts-expect-error Undefined fields are allowed, missing fields are not.
({ some_util: {} } satisfies ConfigInput<typeof configDef>);
// @ts-expect-error A required package must still have a section.
({ some_util: undefined } satisfies MergeConfigTypes<[typeof configDef]>);
// @ts-expect-error Supplied values must still match the schema's input type.
({ some_util: { foo: env.KEY } } satisfies ConfigInput<typeof configDef>);
// @ts-expect-error Manual configuration still requires a string.
setConfig(configDef, { some_util: { foo: undefined } });
// @ts-expect-error Loaders must be supplied explicitly.
loadConfigProfile(configDef);
// @ts-expect-error Configuration cannot be overwritten.
setConfig(configDef, { some_util: { foo: 'new' } }, { forceOverride: true });
