import { readFileSync } from "node:fs";

// Read at run time so the version lives in package.json only. The file sits one
// level up from both src/ and dist/.
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

export const VERSION = manifest.version;
