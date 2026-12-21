import { secrets } from './env-vars.ts';

export default {
  api: {
    key: secrets.API_KEY,
    password: secrets.PASSWORD,
    privateKey: secrets.PRIVATE_KEY,
    port: 8080,
  },
  logger: { pretty: true },
};
