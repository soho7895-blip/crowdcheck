// Copies migrations/0001_init.sql into src/schema.ts so the Netlify function can create tables.
import { readFileSync, writeFileSync } from "node:fs";
const sql = readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");
writeFileSync(
  new URL("../src/schema.ts", import.meta.url),
  `// Generated from migrations/0001_init.sql by scripts/gen-schema.mjs. Do not edit.\nexport const SCHEMA = ${JSON.stringify(sql)};\n`,
);
