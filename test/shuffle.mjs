// Runs the unit tests from the `test` script in a shuffled order, to catch
// tests that only pass because an earlier one left module state behind.
// TEST_SEED=<0..4294967295> reproduces an order; without it a random seed is
// picked and printed. Needs Node >= 26.1 (--test-random-seed).
import { readFileSync } from "node:fs";
import { randomInt } from "node:crypto";
import { spawnSync } from "node:child_process";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const files = pkg.scripts.test.split(/\s+/).filter((t) => t.endsWith(".test.mjs"));
if (files.length === 0) {
  console.error("test:shuffle: no test files found in the `test` script");
  process.exit(1);
}

const raw = process.env.TEST_SEED;
let seed;
if (raw === undefined || raw === "") {
  seed = randomInt(0, 2 ** 32);
} else if (/^\d+$/.test(raw) && Number(raw) <= 2 ** 32 - 1) {
  seed = Number(raw);
} else {
  console.error(`test:shuffle: TEST_SEED must be an integer from 0 to 4294967295, got "${raw}"`);
  process.exit(1);
}

console.log(`test:shuffle: seed ${seed} (reproduce with TEST_SEED=${seed} npm run test:shuffle)`);
const r = spawnSync(process.execPath, ["--test", `--test-random-seed=${seed}`, ...files], {
  stdio: "inherit",
});
if (r.error) throw r.error;
process.exit(r.status ?? 1);
