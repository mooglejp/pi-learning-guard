import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

import { readJsonlRecover } from "../../src/storage/jsonl.js";

const execFileAsync = promisify(execFile);

test("independent Node processes serialize JSONL writes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-process-lock-"));
  const path = join(directory, "events.jsonl");
  try {
    const moduleUrl = pathToFileURL(resolve("dist/src/storage/jsonl.js")).href;
    const program = `import { appendJsonl } from ${JSON.stringify(moduleUrl)};
const [path, base] = process.argv.slice(1);
for (let i = 0; i < 20; i += 1) await appendJsonl(path, { value: Number(base) + i });`;
    await Promise.all([
      execFileAsync(process.execPath, ["--input-type=module", "--eval", program, path, "0"]),
      execFileAsync(process.execPath, ["--input-type=module", "--eval", program, path, "20"]),
    ]);
    const records = (await readJsonlRecover<{ value: number }>(path)).records;
    assert.deepEqual(records.map(({ value }) => value).sort((a, b) => a - b), Array.from({ length: 40 }, (_, i) => i));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
