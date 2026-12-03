import { chmodSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const cliWrapper = [
  "#!/usr/bin/env node",
  'import { runCli } from "./src/cli.js";',
  "",
  "runCli().catch((err) => {",
  "  const message = err instanceof Error ? err.message : String(err);",
  "  process.stderr.write(`[mcp-sieve] Fatal error: ${message}\\n`);",
  "  process.exit(1);",
  "});",
  "",
].join("\n");

writeFileSync(resolve("dist/cli.js"), cliWrapper, "utf8");

for (const executable of ["dist/cli.js", "dist/src/cli.js", "dist/src/index.js"]) {
  try {
    chmodSync(resolve(executable), 0o755);
  } catch {
    // chmod may be unsupported or a no-op on some platforms/filesystems.
  }
}
