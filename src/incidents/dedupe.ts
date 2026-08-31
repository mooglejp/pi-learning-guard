import { contentHash } from "../storage/canonical-json.js";
import type { IncidentDraft } from "./model.js";

export function incidentFingerprint(projectFingerprint: string, draft: IncidentDraft): string {
  return contentHash({
    project: projectFingerprint,
    trigger: draft.trigger.kind,
    tool_name: draft.toolName ?? null,
    executable: draft.executable ?? null,
    argv_shape: draft.argvShape ?? [],
    reason_code: draft.reasonCode ?? null,
    extensions: [...(draft.relevantExtensions ?? [])].sort(),
    expected: normalizeSummary(draft.expected),
    observed: normalizeSummary(draft.observed),
  });
}

function normalizeSummary(value: string): string {
  return value.toLowerCase().replace(/\s+/gu, " ").trim().slice(0, 1000);
}
