import { diffSnapshots } from "../ledger/reconcile.js";
import type { FactName, VerificationContext } from "./types.js";

export function getFact(name: FactName, context: VerificationContext): unknown {
  switch (name) {
    case "changed_files":
      return diffSnapshots(context.baseline, context.current).map(({ path }) => path);
    case "tool_name":
      return context.toolCall?.toolName;
    case "command":
      return context.toolCall?.command
        ? { executable: context.toolCall.command.executable, args: context.toolCall.command.args }
        : undefined;
    case "working_tree_dirty":
      return context.workingTreeDirty;
    case "file_exists":
      return new Set(context.current.files.keys());
    case "tool_result_error":
      return context.toolResultError;
    case "exit_code":
      return context.exitCode;
    case "session_mode":
      return context.sessionMode;
  }
}
