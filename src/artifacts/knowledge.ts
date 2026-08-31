import { readFile } from "node:fs/promises";

import { atomicWriteFile } from "../storage/atomic-file.js";
import type { ArtifactCandidate } from "./model.js";

const HEADING = "## Learned knowledge (pi-learning-guard)";

export async function knowledgeDiff(candidate: ArtifactCandidate, target: string): Promise<string> {
  assertKnowledge(candidate);
  const current = await readFile(target, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const marker = `<!-- pi-learning-guard:${candidate.id} -->`;
  if (current.includes(marker)) return "No changes; candidate is already applied.";
  return [
    `--- ${target}`,
    `+++ ${target}`,
    `+${HEADING}`,
    `+${marker}`,
    ...String(candidate.content).trimEnd().split("\n").map((line) => `+${line}`),
  ].join("\n");
}

export async function applyKnowledge(candidate: ArtifactCandidate, target: string): Promise<void> {
  assertKnowledge(candidate);
  const current = await readFile(target, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const marker = `<!-- pi-learning-guard:${candidate.id} -->`;
  if (current.includes(marker)) return;
  const prefix = current.trimEnd();
  const heading = current.includes(HEADING) ? "" : `${HEADING}\n\n`;
  const addition = `${heading}${marker}\n${String(candidate.content).trim()}\n`;
  await atomicWriteFile(target, `${prefix}${prefix ? "\n\n" : ""}${addition}`);
}

function assertKnowledge(candidate: ArtifactCandidate): void {
  if (candidate.artifact_type !== "knowledge" || candidate.state !== "candidate") {
    throw new Error("Knowledge apply requires a knowledge candidate");
  }
}
