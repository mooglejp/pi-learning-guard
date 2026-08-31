import { resolve } from "node:path";

import type { CanonicalCommand } from "../ledger/model.js";
import { diffSnapshots } from "../ledger/reconcile.js";
import type { RuleRequirement, VerificationContext } from "./types.js";

export interface RequirementResult {
  passed: boolean;
  evidenceRefs: string[];
}

export function evaluateRequirement(
  requirement: RuleRequirement,
  context: VerificationContext,
): RequirementResult {
  switch (requirement.evidence) {
    case "command_succeeded": {
      const command = canonicalCommand(requirement, context);
      const relevantPaths = new Set(diffSnapshots(context.baseline, context.current).map(({ path }) => path));
      const result = context.ledger.commandSucceeded({
        command,
        relevantPaths,
        afterLastRelevantChange: requirement.after_last_relevant_change === true,
      });
      return { passed: result.matched, evidenceRefs: result.evidenceRefs };
    }
    case "command_not_called": {
      const command = canonicalCommand(requirement, context);
      const called = context.ledger.events.some(
        (event) => event.kind === "tool_call" && event.call.command && commandsEqual(event.call.command, command),
      );
      return { passed: !called, evidenceRefs: [] };
    }
    case "file_exists":
      return { passed: context.current.files.has(requirement.path!), evidenceRefs: [] };
    case "file_unchanged": {
      const before = context.baseline.files.get(requirement.path!);
      const after = context.current.files.get(requirement.path!);
      return { passed: before?.hash === after?.hash, evidenceRefs: [] };
    }
    case "working_tree_clean":
      return { passed: !context.workingTreeDirty, evidenceRefs: [] };
    case "tool_succeeded":
      {
        const result = context.ledger.toolSucceeded(requirement.tool_name!);
        return { passed: result.matched, evidenceRefs: result.evidenceRefs };
      }
    case "user_approved":
      if (context.sessionMode !== "strict") return { passed: false, evidenceRefs: [] };
      {
        const result = context.ledger.hasApproval(requirement.path!);
        return { passed: result.matched, evidenceRefs: result.evidenceRefs };
      }
  }
}

function canonicalCommand(requirement: RuleRequirement, context: VerificationContext): CanonicalCommand {
  if (!requirement.command) throw new Error(`${requirement.evidence} has no command`);
  const cwd = requirement.cwd === "tool_cwd" && context.toolCall
    ? context.toolCall.cwd
    : resolve(context.projectRoot);
  return { ...requirement.command, args: [...requirement.command.args], cwd };
}

function commandsEqual(left: CanonicalCommand, right: CanonicalCommand): boolean {
  return left.executable === right.executable && left.cwd === right.cwd &&
    left.args.length === right.args.length && left.args.every((value, index) => value === right.args[index]);
}
