import type { RuleState } from "../verifier/types.js";

const TRANSITIONS: Readonly<Record<RuleState, ReadonlySet<RuleState>>> = {
  candidate: new Set(["shadow", "rejected"]),
  shadow: new Set(["active", "rejected"]),
  active: new Set(["suspended", "retired"]),
  rejected: new Set(),
  suspended: new Set(["shadow", "active", "retired"]),
  retired: new Set(),
};

export function canTransition(from: RuleState, to: RuleState): boolean {
  return TRANSITIONS[from].has(to);
}

export function assertTransition(from: RuleState, to: RuleState): void {
  if (!canTransition(from, to)) throw new Error(`Forbidden rule transition: ${from} -> ${to}`);
}
