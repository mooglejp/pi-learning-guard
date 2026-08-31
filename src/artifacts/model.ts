export type ArtifactType = "knowledge" | "skill" | "verifier";

export interface ArtifactCandidate<T = unknown> {
  schema_version: 1;
  id: string;
  incident_ids: string[];
  reflection_ids: string[];
  artifact_type: ArtifactType;
  scope: "project" | "global";
  state: "candidate" | "shadow" | "active" | "rejected" | "suspended" | "retired";
  created_at: string;
  created_by: "critic" | "user" | "import";
  content_hash: string;
  content: T;
}
