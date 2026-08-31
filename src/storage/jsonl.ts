import { open, readFile } from "node:fs/promises";

import { atomicWriteFile } from "./atomic-file.js";
import { canonicalize } from "./canonical-json.js";
import { withFileLock, type FileLockOptions } from "./lock.js";

export interface JsonlRecovery<T> {
  records: T[];
  recovered: boolean;
  quarantinedTailPath?: string;
}

export async function appendJsonl(
  path: string,
  record: unknown,
  lockOptions?: FileLockOptions,
): Promise<void> {
  await withFileLock(
    `${path}.lock`,
    async () => {
      const handle = await open(path, "a", 0o600);
      try {
        await handle.writeFile(`${canonicalize(record)}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
    lockOptions,
  );
}

export async function readJsonlRecover<T>(path: string): Promise<JsonlRecovery<T>> {
  const content = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  if (content === "") return { records: [], recovered: false };

  const lines = content.split("\n");
  const hasTrailingNewline = lines.at(-1) === "";
  if (hasTrailingNewline) lines.pop();
  const records: T[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    try {
      records.push(JSON.parse(line) as T);
    } catch (error) {
      const isTail = index === lines.length - 1;
      if (!isTail) throw new Error(`Corrupt JSONL record at line ${index + 1} in ${path}`, { cause: error });
      return recoverTail(path, content, lines, index, records);
    }
  }

  if (!hasTrailingNewline && lines.length > 0) {
    return recoverTail(path, content, lines, lines.length - 1, records.slice(0, -1));
  }
  return { records, recovered: false };
}

async function recoverTail<T>(
  path: string,
  original: string,
  lines: string[],
  badIndex: number,
  records: T[],
): Promise<JsonlRecovery<T>> {
  const validPrefix = lines.slice(0, badIndex).map((line) => `${line}\n`).join("");
  const tailOffset = Buffer.byteLength(validPrefix, "utf8");
  const tail = Buffer.from(original, "utf8").subarray(tailOffset);
  const quarantinePath = `${path}.corrupt-${Date.now()}`;
  await atomicWriteFile(quarantinePath, tail);
  await atomicWriteFile(path, validPrefix);
  return { records, recovered: true, quarantinedTailPath: quarantinePath };
}
