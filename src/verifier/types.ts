import type { CanonicalToolCall, WorkspaceSnapshot } from "../ledger/model.js";
import type { EvidenceLedger } from "../ledger/store.js";

export type RuleState = "candidate" | "shadow" | "active" | "rejected" | "suspended" | "retired";
export type RulePhase = "pre_tool" | "post_turn" | "completion";
export type RuleAction = "observe" | "warn" | "block" | "require_approval";
export type FactName =
  | "changed_files"
  | "tool_name"
  | "command"
  | "working_tree_dirty"
  | "file_exists"
  | "tool_result_error"
  | "exit_code"
  | "session_mode";
export type OperatorName =
  | "equals"
  | "not_equals"
  | "in"
  | "any_glob"
  | "all_glob"
  | "none_glob"
  | "exists"
  | "starts_with_path";
export type RequirementName =
  | "command_succeeded"
  | "command_not_called"
  | "file_exists"
  | "file_unchanged"
  | "working_tree_clean"
  | "tool_succeeded"
  | "user_approved";

export interface RuleCondition {
  fact: FactName;
  operator: OperatorName;
  value: unknown;
}

export interface RuleConditionGroup {
  all?: RuleCondition[];
  any?: RuleCondition[];
}

export interface RuleRequirement {
  evidence: RequirementName;
  command?: { executable: string; args: string[] };
  path?: string;
  tool_name?: string;
  cwd?: "project_root" | "tool_cwd";
  after_last_relevant_change?: boolean;
}

export interface RuleRequirementGroup {
  all?: RuleRequirement[];
  any?: RuleRequirement[];
}

export interface VerifierRule {
  schema_version: 1;
  id: string;
  revision: number;
  scope: { kind: "project" | "global" };
  metadata: {
    title: string;
    description: string;
    source_incidents: string[];
    owner: string;
    created_at: string;
  };
  state: RuleState;
  severity: "info" | "warning" | "error" | "critical";
  phase: RulePhase;
  when: RuleConditionGroup;
  require: RuleRequirementGroup;
  on_violation: {
    action: RuleAction;
    reason_code: string;
    message: string;
    remediation: string[];
  };
  promotion: {
    mode: "manual" | "automatic";
    minimum_shadow_matches: number;
    minimum_distinct_sessions: number;
    maximum_dispute_rate: number;
    minimum_distinct_incidents: number;
  };
  safety: {
    side_effect: "none" | "read_only" | "write";
    may_execute_command: boolean;
    timeout_ms: number;
  };
}

export interface CompiledRule {
  readonly rule: Readonly<VerifierRule>;
  readonly contentHash: string;
}

export interface VerificationContext {
  projectRoot: string;
  phase: RulePhase;
  timestamp: string;
  baseline: WorkspaceSnapshot;
  current: WorkspaceSnapshot;
  toolCall?: CanonicalToolCall;
  ledger: EvidenceLedger;
  sessionMode: "standard" | "strict";
  workingTreeDirty: boolean;
  toolResultError?: boolean;
  exitCode?: number | null;
}

export type RuleDecision =
  | { kind: "not_applicable" }
  | { kind: "pass"; evidenceRefs: string[] }
  | { kind: "warn"; reasonCode: string; evidenceRefs: string[]; shadow?: boolean }
  | { kind: "block"; reasonCode: string; evidenceRefs: string[] }
  | { kind: "evaluation_error"; errorCode: string };

export interface EvaluatedRule {
  ruleId: string;
  revision: number;
  state: RuleState;
  decision: RuleDecision;
  message?: string;
  remediation?: string[];
}

export interface VerificationResult {
  blocked: boolean;
  evaluations: EvaluatedRule[];
  violations: EvaluatedRule[];
  warnings: EvaluatedRule[];
  shadowObservations: EvaluatedRule[];
}
