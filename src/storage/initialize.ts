import { access, mkdir } from "node:fs/promises";

import { stringify } from "yaml";

import { DEFAULT_CONFIG } from "../config/defaults.js";
import { atomicWriteFile } from "./atomic-file.js";
import type { LearningPaths } from "./paths.js";

export async function initializeLearningStorage(
  paths: LearningPaths,
  scope: "project" | "global",
): Promise<boolean> {
  await Promise.all(
    [
      paths.incidents,
      paths.reflections,
      paths.candidates,
      paths.rules,
      paths.observations,
      paths.transitions,
      paths.ledger,
      paths.snapshots,
      paths.quarantine,
      paths.locks,
    ].map((path) => mkdir(path, { recursive: true })),
  );

  const exists = await access(paths.config).then(() => true, () => false);
  if (!exists) {
    await atomicWriteFile(paths.config, stringify({ ...DEFAULT_CONFIG, scope }));
  }
  return !exists;
}
