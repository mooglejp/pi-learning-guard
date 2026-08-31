import { join } from "node:path";

import { atomicWriteFile } from "../storage/atomic-file.js";
import type { ArtifactCandidate } from "./model.js";

export function validateSkillCandidate(candidate: ArtifactCandidate): string {
  if (candidate.artifact_type !== "skill" || candidate.state !== "candidate") {
    throw new Error("Skill validation requires a skill candidate");
  }
  const content = String(candidate.content);
  if (!content.startsWith("---\n") || !content.includes("\n---\n")) {
    throw new Error("Skill candidate has invalid frontmatter");
  }
  if (/(?:rm\s+-rf|git\s+reset\s+--hard|curl.+\|\s*(?:sh|bash)|\.\.\/)/iu.test(content)) {
    throw new Error("Skill candidate contains an unsafe command or path");
  }
  return content;
}

export async function applySkill(candidate: ArtifactCandidate, projectRoot: string): Promise<string> {
  const content = validateSkillCandidate(candidate);
  const directory = join(projectRoot, ".agents", "skills", `learning-guard-${candidate.id}`);
  const path = join(directory, "SKILL.md");
  await atomicWriteFile(path, content);
  return path;
}
