import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const testsDir = resolve("dist", "tests");
const testFiles = readdirSync(testsDir)
  .filter((name) => name.endsWith(".test.js"))
  .sort()
  .map((name) => join(testsDir, name));

if (testFiles.length === 0) {
  process.stderr.write(`No compiled test files found in ${testsDir}\n`);
  process.exit(1);
}

const result = spawnSync(process.execPath, ["--test", ...testFiles], {
  stdio: "inherit",
});

if (result.error) {
  process.stderr.write(`Failed to run node --test: ${result.error.message}\n`);
  process.exit(1);
}

process.exit(result.status ?? 1);
