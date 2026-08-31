import { readdir, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import type { LearningPaths } from "./paths.js";

export interface RetentionResult {
  rotated: string[];
  deleted: string[];
}

export async function maintainStorage(
  paths: LearningPaths,
  options: { now?: Date; dryRun?: boolean; maxJsonlBytes?: number } = {},
): Promise<RetentionResult> {
  const now = options.now ?? new Date();
  const dryRun = options.dryRun ?? false;
  const maxJsonlBytes = options.maxJsonlBytes ?? 10 * 1024 * 1024;
  const result: RetentionResult = { rotated: [], deleted: [] };
  await pruneDirectory(paths.ledger, 30, now, dryRun, result);
  await pruneDirectory(paths.observations, 180, now, dryRun, result);
  for (const directory of [paths.incidents, paths.observations, paths.transitions, paths.ledger, join(paths.root, "metrics")]) {
    const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? [] : Promise.reject(error));
    for (const name of names.filter((value) => value.endsWith(".jsonl"))) {
      if (/\.\d{4}-\d{2}-\d{2}T/u.test(name)) continue;
      const path = join(directory, name);
      if ((await stat(path)).size <= maxJsonlBytes) continue;
      const rotated = join(dirname(path), `${basename(path, ".jsonl")}.${now.toISOString().replace(/[:.]/gu, "-")}.jsonl`);
      result.rotated.push(rotated);
      if (!dryRun) await rename(path, rotated);
    }
  }
  return result;
}

async function pruneDirectory(
  directory: string,
  days: number,
  now: Date,
  dryRun: boolean,
  result: RetentionResult,
): Promise<void> {
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? [] : Promise.reject(error));
  const cutoff = now.getTime() - days * 86_400_000;
  for (const name of names) {
    const path = join(directory, name);
    const metadata = await stat(path);
    if (!metadata.isFile() || metadata.mtimeMs >= cutoff) continue;
    result.deleted.push(path);
    if (!dryRun) await unlink(path);
  }
}
