/**
 * Loads Playwright without adding it to package.json: uses a locally/globally installed
 * `playwright` (CJS resolution honours NODE_PATH). Browser tests are opt-in and are not
 * part of `pnpm test` (CI has no browser).
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function loadPlaywright(): any {
  try {
    return require("playwright");
  } catch {
    throw new Error(
      "playwright is not installed. Install it (e.g. `npm i -g playwright && npx playwright install chromium`) or set NODE_PATH."
    );
  }
}
