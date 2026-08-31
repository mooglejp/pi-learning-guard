export interface Observation {
  schema_version: 1;
  id: string;
  timestamp: string;
  rule_id: string;
  rule_revision: number;
  rule_content_hash: string;
  rule_state: "shadow" | "active";
  session_id: string;
  phase: "pre_tool" | "post_turn" | "completion";
  matched: boolean;
  decision: "not_applicable" | "pass" | "warn" | "block" | "would_block" | "evaluation_error";
  reason_code: string | null;
  evidence_refs: string[];
  user_feedback: null | "confirmed_violation" | "disputed";
  evaluator_version: string;
}

export interface ObservationReport {
  ruleId: string;
  matched: number;
  wouldBlock: number;
  confirmedViolation: number;
  disputed: number;
  evaluationError: number;
  distinctSessions: number;
  feedbackCount: number;
  disputeRate: number;
}
