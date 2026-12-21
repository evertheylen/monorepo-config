import { loadConfigProfile, loadProfile } from "../../dist/index.js";
import { another_util } from "./config-def.ts";

const loader = loadProfile({
  profileEnvVar: 'CONFIG',
  importProfile: profile => import(`../complex/${profile}.ts`).then(m => m.default),
});

export const CONFIG = await loadConfigProfile(another_util, loader);

