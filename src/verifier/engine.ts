import { getFact } from "./facts.js";
import { evaluateOperator } from "./operators.js";
import { evaluateRequirement } from "./requirements.js";
import type {
  CompiledRule,
  EvaluatedRule,
  RuleConditionGroup,
  RuleDecision,
  RuleRequirementGroup,
  VerificationContext,
  VerificationResult,
} from "./types.js";

export const EVALUATOR_VERSION = "1.0.0";

export function evaluateRule(compiled: CompiledRule, context: VerificationContext): EvaluatedRule {
  const { rule } = compiled;
  const base = { ruleId: rule.id, revision: rule.revision, state: rule.state };
  if (rule.phase !== context.phase || !["shadow", "active"].includes(rule.state)) {
    return { ...base, decision: { kind: "not_applicable" } };
  }
  try {
    if (!evaluateConditions(rule.when, context)) {
      return { ...base, decision: { kind: "not_applicable" } };
    }
    const requirement = evaluateRequirements(rule.require, context);
    if (requirement.passed) {
      return { ...base, decision: { kind: "pass", evidenceRefs: requirement.evidenceRefs } };
    }
    const details = { message: rule.on_violation.message, remediation: [...rule.on_violation.remediation] };
    if (rule.state === "shadow") {
      return {
        ...base,
        ...details,
        decision: { kind: "warn", reasonCode: rule.on_violation.reason_code, evidenceRefs: [], shadow: true },
      };
    }
    const decision = activeViolationDecision(rule.on_violation.action, rule.on_violation.reason_code);
    return { ...base, ...details, decision };
  } catch (error) {
    if (rule.state === "active") {
      return {
        ...base,
        message: `Active verifier evaluation failed: ${String(error)}`,
        remediation: ["Suspend or repair the rule before continuing."],
        decision: { kind: "block", reasonCode: "EVALUATION_ERROR_FAIL_CLOSED", evidenceRefs: [] },
      };
    }
    return { ...base, decision: { kind: "evaluation_error", errorCode: "RULE_EVALUATION_FAILED" } };
  }
}

export function evaluateRules(
  rules: readonly CompiledRule[],
  context: VerificationContext,
  maxEvaluations = 200,
  timeoutMs = Number.POSITIVE_INFINITY,
): VerificationResult {
  const applicable = rules.filter(({ rule }) => rule.phase === context.phase);
  if (applicable.length > maxEvaluations) throw new Error(`Rule evaluation limit exceeded: ${applicable.length}`);
  const startedAt = performance.now();
  const evaluations: EvaluatedRule[] = [];
  for (const compiled of applicable) {
    if (performance.now() - startedAt >= timeoutMs) {
      evaluations.push(timeoutEvaluation(compiled));
      continue;
    }
    const evaluated = evaluateRule(compiled, context);
    evaluations.push(performance.now() - startedAt > timeoutMs ? timeoutEvaluation(compiled) : evaluated);
  }
  const violations = evaluations.filter(({ decision }) => decision.kind === "block");
  const warnings = evaluations.filter(({ decision }) => decision.kind === "warn" && !decision.shadow);
  const shadowObservations = evaluations.filter(
    ({ decision }) => (decision.kind === "warn" && decision.shadow === true) || decision.kind === "evaluation_error",
  );
  return { blocked: violations.length > 0, evaluations, violations, warnings, shadowObservations };
}

function timeoutEvaluation(compiled: CompiledRule): EvaluatedRule {
  const base = {
    ruleId: compiled.rule.id,
    revision: compiled.rule.revision,
    state: compiled.rule.state,
  };
  return compiled.rule.state === "active"
    ? {
        ...base,
        message: "Active verifier evaluation exceeded the configured event budget.",
        remediation: ["Suspend rules or raise the reviewed evaluation timeout."],
        decision: { kind: "block", reasonCode: "EVALUATION_TIMEOUT_FAIL_CLOSED", evidenceRefs: [] },
      }
    : { ...base, decision: { kind: "evaluation_error", errorCode: "RULE_EVALUATION_TIMEOUT" } };
}

function evaluateConditions(group: RuleConditionGroup, context: VerificationContext): boolean {
  const conditions = group.all ?? group.any ?? [];
  const values = conditions.map((condition) =>
    evaluateOperator(condition.operator, getFact(condition.fact, context), condition.value)
  );
  return group.all ? values.every(Boolean) : values.some(Boolean);
}

function evaluateRequirements(
  group: RuleRequirementGroup,
  context: VerificationContext,
): { passed: boolean; evidenceRefs: string[] } {
  const requirements = group.all ?? group.any ?? [];
  const values = requirements.map((requirement) => evaluateRequirement(requirement, context));
  return {
    passed: group.all ? values.every(({ passed }) => passed) : values.some(({ passed }) => passed),
    evidenceRefs: [...new Set(values.flatMap(({ evidenceRefs }) => evidenceRefs))],
  };
}

function activeViolationDecision(action: string, reasonCode: string): RuleDecision {
  if (action === "warn" || action === "observe") {
    return { kind: "warn", reasonCode, evidenceRefs: [] };
  }
  return { kind: "block", reasonCode, evidenceRefs: [] };
}
