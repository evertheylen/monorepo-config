import { setConfig } from "../dist/index.js";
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
