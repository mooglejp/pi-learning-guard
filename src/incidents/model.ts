export type IncidentTriggerKind =
  | "user_correction"
  | "tool_failure"
  | "verification_gap"
  | "unsafe_attempt"
  | "repeated_failure"
  | "manual"
  | "regression_test_failure";

export interface Incident {
  schema_version: 1;
  id: string;
  created_at: string;
  scope: { kind: "project" | "global"; project_root_fingerprint: string };
  session: { id: string; turn_index: number; cwd: string };
  trigger: { kind: IncidentTriggerKind; detector: string; confidence: number };
  summary: string;
  expected: string;
  observed: string;
  evidence_refs: string[];
  redaction: { applied: boolean; patterns: string[] };
  status: "open" | "resolved" | "possible_correction";
  dedupe_fingerprint: string;
  related_incident_ids?: string[];
}

export interface IncidentDraft {
  trigger: Incident["trigger"];
  summary: string;
  expected: string;
  observed: string;
  evidenceRefs: string[];
  status?: Incident["status"];
  toolName?: string;
  executable?: string;
  argvShape?: string[];
  reasonCode?: string;
  relevantExtensions?: string[];
}
