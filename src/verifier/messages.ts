import type { EvaluatedRule } from "./types.js";

export function formatViolationMessage(violations: readonly EvaluatedRule[]): string {
  return violations
    .map((violation) => {
      const reason = violation.decision.kind === "block" ? violation.decision.reasonCode : "VIOLATION";
      const remediation = violation.remediation?.map((item) => `- ${item}`).join("\n") ?? "- Inspect the rule.";
      return [
        `Blocked by learned verifier: ${violation.ruleId}@${violation.revision}`,
        "",
        violation.message ?? reason,
        `Reason: ${reason}`,
        "Remediation:",
        remediation,
        `Inspect: pi-learn rule explain ${violation.ruleId}`,
        `Temporary action: /suspend-rule ${violation.ruleId}`,
      ].join("\n");
    })
    .join("\n\n");
}
