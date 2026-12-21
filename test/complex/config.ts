import { complex } from "./config-def.ts";
import { loadConfigProfile, loadProfile } from "../../dist/index.js";

export const loader = loadProfile({
  profileEnvVar: 'CONFIG',
  importProfile: profile => import(`./${profile}.ts`).then(m => m.default),
});

export const config = await loadConfigProfile(complex, loader);

