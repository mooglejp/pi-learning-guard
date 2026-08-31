import type { VerifierRule } from "../verifier/types.js";

export interface PromotionStatistics {
  shadowMatches: number;
  distinctSessions: number;
  disputes: number;
  feedbackCount: number;
  distinctIncidents: number;
  evaluationErrors: number;
  replayPassed: boolean;
  humanApproved: boolean;
  previousDisputes: number;
  singleIncidentApproved?: boolean;
}

export interface PromotionContext {
  completionMode: "standard" | "strict";
}

export interface PromotionReadiness {
  ready: boolean;
  reasons: string[];
  disputeRate: number;
}

export function evaluatePromotionReadiness(
  rule: VerifierRule,
  statistics: PromotionStatistics,
  context: PromotionContext,
): PromotionReadiness {
  const reasons: string[] = [];
  const disputeRate = statistics.feedbackCount === 0 ? 0 : statistics.disputes / statistics.feedbackCount;
  if (rule.state !== "shadow") reasons.push("Rule is not in shadow state");
  if (statistics.shadowMatches < rule.promotion.minimum_shadow_matches) reasons.push("Insufficient shadow matches");
  if (statistics.distinctSessions < rule.promotion.minimum_distinct_sessions) reasons.push("Insufficient distinct sessions");
  if (
    statistics.distinctIncidents < rule.promotion.minimum_distinct_incidents &&
    !(statistics.distinctIncidents === 1 && statistics.singleIncidentApproved)
  ) reasons.push("Insufficient distinct incidents");
  if (disputeRate > rule.promotion.maximum_dispute_rate) reasons.push("Dispute rate exceeds policy");
  if (statistics.evaluationErrors !== 0) reasons.push("Evaluation errors must be zero");
  if (!statistics.replayPassed) reasons.push("Replay tests have not passed");

  if (rule.promotion.mode === "manual") {
    if (!statistics.humanApproved) reasons.push("Human approval is required");
  } else {
    validateAutomaticPromotion(rule, statistics, context, reasons);
  }
  return { ready: reasons.length === 0, reasons, disputeRate };
}

function validateAutomaticPromotion(
  rule: VerifierRule,
  statistics: PromotionStatistics,
  context: PromotionContext,
  reasons: string[],
): void {
  if (rule.scope.kind === "global") reasons.push("Global rules cannot auto-promote");
  if (rule.severity === "critical") reasons.push("Critical rules cannot auto-promote");
  if (rule.safety.may_execute_command || rule.safety.side_effect !== "none") {
    reasons.push("Automatic promotion requires a side-effect-free rule");
  }
  if (statistics.previousDisputes > 0) reasons.push("A previously disputed rule cannot auto-promote");
  const allowedAction = rule.on_violation.action === "warn" ||
    (rule.on_violation.action === "block" && rule.phase === "completion" && context.completionMode === "strict");
  if (!allowedAction) reasons.push("Rule action is not eligible for automatic promotion");
}
