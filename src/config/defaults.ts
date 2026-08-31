export interface LearningGuardConfig {
  schema_version: 1;
  enabled: boolean;
  scope: "project" | "global";
  completion_mode: "standard" | "strict";
  incident_detection: {
    tool_failures: boolean;
    repeated_failure_threshold: number;
    natural_language_corrections: "disabled" | "confirm" | "possible";
  };
  reflection: {
    enabled: boolean;
    mode: "queued";
    critic_profile: string;
    max_evidence_chars: number;
  };
  promotion: {
    default_mode: "manual" | "automatic";
    auto_candidate_to_shadow: boolean;
    auto_suspend_on_dispute: boolean;
  };
  privacy: {
    store_raw_tool_output: boolean;
    redact_absolute_home_paths: boolean;
    secret_patterns: string[];
  };
  limits: {
    max_active_rules: number;
    max_rule_evaluations_per_event: number;
    max_followups_per_agent_run: number;
    max_incidents_per_session: number;
    evaluation_timeout_ms: number;
  };
}

export const DEFAULT_CONFIG: LearningGuardConfig = {
  schema_version: 1,
  enabled: true,
  scope: "project",
  completion_mode: "standard",
  incident_detection: {
    tool_failures: true,
    repeated_failure_threshold: 2,
    natural_language_corrections: "confirm",
  },
  reflection: {
    enabled: true,
    mode: "queued",
    critic_profile: "default",
    max_evidence_chars: 12_000,
  },
  promotion: {
    default_mode: "manual",
    auto_candidate_to_shadow: true,
    auto_suspend_on_dispute: true,
  },
  privacy: {
    store_raw_tool_output: false,
    redact_absolute_home_paths: true,
    secret_patterns: ["(?i)api[_-]?key", "(?i)token"],
  },
  limits: {
    max_active_rules: 100,
    max_rule_evaluations_per_event: 200,
    max_followups_per_agent_run: 2,
    max_incidents_per_session: 50,
    evaluation_timeout_ms: 200,
  },
};
