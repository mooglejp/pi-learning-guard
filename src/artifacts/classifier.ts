import type { Reflection } from "../reflection/model.js";
import type { ArtifactType } from "./model.js";

export function classifyReflection(reflection: Reflection): ArtifactType {
  if (reflection.classification !== reflection.proposal.artifact_type) {
    throw new Error("Inconsistent artifact classification");
  }
  return reflection.classification;
}
