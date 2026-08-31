import type { Incident } from "../incidents/model.js";
import type { Reflection } from "../reflection/model.js";
import type { VerifierRule } from "../verifier/types.js";

export function instantiateVerifier(
  reflection: Reflection,
  incident: Incident,
  promotionMode: "manual" | "automatic" = "manual",
): VerifierRule {
  const { template, parameters } = reflection.proposal;
  const base = {
    schema_version: 1 as const,
    id: candidateRuleId(template, reflection.id),
    revision: 1,
    scope: { kind: "project" as const },
    metadata: {
      title: stringParameter(parameters.title, template.replaceAll("_", " ")),
      description: reflection.classification_reason,
      source_incidents: [incident.id],
      owner: "critic",
      created_at: reflection.created_at,
    },
    state: "candidate" as const,
    severity: "error" as const,
    promotion: {
      mode: promotionMode,
      minimum_shadow_matches: 10,
      minimum_distinct_sessions: 3,
      maximum_dispute_rate: 0.01,
      minimum_distinct_incidents: 2,
    },
    safety: { side_effect: "none" as const, may_execute_command: false, timeout_ms: 0 },
  };
  if (template === "required_command_after_change") {
    const command = commandParameter(parameters.required_commands);
    return {
      ...base,
      phase: "completion",
      when: {
        all: [{ fact: "changed_files", operator: "any_glob", value: stringArray(parameters.changed_globs) }],
      },
      require: {
        all: [{
          evidence: "command_succeeded",
          command,
          cwd: "project_root",
          after_last_relevant_change: true,
        }],
      },
      on_violation: {
        action: "block",
        reason_code: "REQUIRED_COMMAND_MISSING",
        message: `Required command has not succeeded after the relevant change: ${command.executable} ${command.args.join(" ")}`,
        remediation: [`Run ${command.executable} ${command.args.join(" ")}`],
      },
    };
  }
  if (template === "required_file") {
    const path = stringArray(parameters.paths)[0]!;
    return {
      ...base,
      phase: "completion",
      when: { all: [{ fact: "session_mode", operator: "in", value: ["standard", "strict"] }] },
      require: { all: [{ evidence: "file_exists", path }] },
      on_violation: {
        action: "block",
        reason_code: "REQUIRED_FILE_MISSING",
        message: `Required file is missing: ${path}`,
        remediation: [`Create or restore ${path}`],
      },
    };
  }
  if (template === "forbidden_command_when_dirty") {
    const command = commandParameter(parameters.forbidden_commands);
    return {
      ...base,
      phase: "pre_tool",
      when: {
        all: [
          { fact: "working_tree_dirty", operator: "equals", value: true },
          { fact: "command", operator: "equals", value: command },
        ],
      },
      require: { all: [{ evidence: "command_not_called", command, cwd: "tool_cwd" }] },
      on_violation: {
        action: "block",
        reason_code: "DIRTY_DESTRUCTIVE_COMMAND",
        message: `Command is forbidden while the working tree is dirty: ${command.executable}`,
        remediation: ["Commit, stash, or explicitly suspend the rule after review."],
      },
    };
  }
  throw new Error(`Template does not produce a verifier: ${template}`);
}

function candidateRuleId(template: string, reflectionId: string): string {
  return `${template}-${reflectionId.slice(0, 8)}`.toLowerCase().replace(/[^a-z0-9._-]+/gu, "-");
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== "string")) {
    throw new Error("Expected a non-empty string array parameter");
  }
  return value as string[];
}

function commandParameter(value: unknown): { executable: string; args: string[] } {
  const source = stringArray(value)[0]!;
  if (/[;&|<>`$()\r\n]/u.test(source)) throw new Error("Candidate command must be a simple executable and argv");
  const [executable, ...args] = source.trim().split(/\s+/u);
  if (!executable) throw new Error("Candidate command is empty");
  return { executable, args };
}

function stringParameter(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}
