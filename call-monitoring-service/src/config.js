import { resolve } from 'node:path';
import { loadDotEnv, makeConfig } from './config-core.js';

export { loadDotEnv, makeConfig } from './config-core.js';

// Standalone CLI compatibility only. Embedded Test Bot uses its own isolated loader.
const env = {};
loadDotEnv(resolve(process.cwd(), '.env'), env);
loadDotEnv(resolve(process.cwd(), 'runtime/service.env'), env);
export const config = makeConfig(env);
