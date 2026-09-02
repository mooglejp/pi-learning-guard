import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const compiler = fileURLToPath(
  new URL("../node_modules/typescript/bin/tsc", import.meta.url),
);

if (!existsSync(compiler)) {
  console.log(
    "Skipping build: TypeScript is not installed (production-only Pi package install).",
  );
  process.exit(0);
}

const result = spawnSync(process.execPath, [compiler, "-p", "tsconfig.json"], {
  cwd: fileURLToPath(new URL("..", import.meta.url)),
  stdio: "inherit",
});

if (result.error) {
  throw result.error;
}

process.exit(result.status ?? 1);
