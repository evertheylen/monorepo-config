import type { ConfigInput } from 'monorepo-config';
import type { complex } from './config-def.ts';

export default {
  complex: { bla: 'bla' },
  another_util: { foo2: 'test' },
  some_util: { foo: 'bar' }
} satisfies ConfigInput<typeof complex>;
