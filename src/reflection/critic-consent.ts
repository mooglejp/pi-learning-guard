import { readFile } from "node:fs/promises";

import { atomicWriteFile } from "../storage/atomic-file.js";
import type { LearningPaths } from "../storage/paths.js";

export interface CriticConsent {
  schema_version: 1;
  enabled: boolean;
  provider?: string;
  model?: string;
  data_scope: "redacted_incident";
  updated_at: string;
}

export async function readCriticConsent(paths: LearningPaths): Promise<CriticConsent | undefined> {
  const source = await readFile(paths.critic, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (source === undefined) return undefined;
  const value = JSON.parse(source) as Partial<CriticConsent>;
  if (
    value.schema_version !== 1 || typeof value.enabled !== "boolean" ||
    value.data_scope !== "redacted_incident" || typeof value.updated_at !== "string" ||
    (value.enabled && (
      typeof value.provider !== "string" || value.provider.trim() === "" ||
      typeof value.model !== "string" || value.model.trim() === ""
    ))
  ) throw new Error("Invalid critic.json; run /learn setup to replace it or /learn critic-off to disable it");
  return value as CriticConsent;
}

export async function writeCriticConsent(
  paths: LearningPaths,
  selection?: { provider: string; model: string },
): Promise<CriticConsent> {
  const consent: CriticConsent = selection
    ? {
        schema_version: 1,
        enabled: true,
        provider: selection.provider,
        model: selection.model,
        data_scope: "redacted_incident",
        updated_at: new Date().toISOString(),
      }
    : {
        schema_version: 1,
        enabled: false,
        data_scope: "redacted_incident",
        updated_at: new Date().toISOString(),
      };
  await atomicWriteFile(paths.critic, `${JSON.stringify(consent, null, 2)}\n`);
  return consent;
}
