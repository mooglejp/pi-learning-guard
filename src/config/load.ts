import { readFile } from "node:fs/promises";

import { parseDocument } from "yaml";

import { DEFAULT_CONFIG, type LearningGuardConfig } from "./defaults.js";
import { createSchemaRegistry } from "../schemas/validator.js";

export interface ConfigLoadResult {
  config: LearningGuardConfig;
  warnings: string[];
}

export async function loadConfig(path: string, schemaDirectory: string): Promise<ConfigLoadResult> {
  const source = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (source === undefined) return { config: DEFAULT_CONFIG, warnings: [] };

  try {
    const document = parseDocument(source, {
      merge: false,
      uniqueKeys: true,
    });
    if (document.errors.length > 0) throw new Error(document.errors.map(String).join("; "));
    if (source.match(/(^|\s)[&*!][^\s]*/u)) throw new Error("YAML tags, anchors, and aliases are forbidden");
    const value = document.toJS({ maxAliasCount: 0 }) as unknown;
    const schemas = await createSchemaRegistry(schemaDirectory);
    return { config: schemas.assert<LearningGuardConfig>("config", value), warnings: [] };
  } catch (error) {
    return {
      config: DEFAULT_CONFIG,
      warnings: [`Invalid config at ${path}; using safe defaults: ${String(error)}`],
    };
  }
}
