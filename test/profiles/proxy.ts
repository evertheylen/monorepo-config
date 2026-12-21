import base from './base.ts';

export default {
  ...base,
  api: { ...base.api, port: 8081 },
};
