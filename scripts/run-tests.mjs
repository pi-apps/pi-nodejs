// Runs the test files: `node scripts/run-tests.mjs` (unit tests) or `node scripts/run-tests.mjs e2e` (the suites
// that run against the built package). It lists the files itself, so it behaves the same in any shell (no glob
// expansion needed) and sets PI_ENV for the run.
import { existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";

const [major, minor] = process.versions.node.split(".").map(Number);
// The package itself refuses to load below 22.12 (src/nodeVersion.ts).
if (major < 22 || (major === 22 && minor < 12)) {
  console.error(`The tests need Node.js 22.12 or newer (this is ${process.versions.node}).`);
  process.exit(1);
}

const kind = process.argv[2] ?? "unit";
if (kind !== "unit" && kind !== "e2e") {
  console.error('Usage: node scripts/run-tests.mjs [unit|e2e]');
  process.exit(2);
}
const dir = kind === "e2e" ? "test/e2e" : "test";
const suffix = kind === "e2e" ? ".e2e.test.ts" : ".test.ts";
const files = (existsSync(dir) ? readdirSync(dir) : [])
  .filter((f) => f.endsWith(suffix))
  .sort()
  .map((f) => `${dir}/${f}`);
if (files.length === 0) {
  console.error(`No ${kind} test files found in ${dir}`);
  process.exit(1);
}

const result = spawnSync(process.execPath, ["--import", "tsx", "--test", ...files], {
  stdio: "inherit",
  env: { ...process.env, PI_ENV: "production" },
});
process.exit(result.status ?? 1);
