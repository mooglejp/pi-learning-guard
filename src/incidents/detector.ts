import { contentHash } from "../storage/canonical-json.js";
import type { IncidentDraft } from "./model.js";

export class IncidentDetector {
  readonly #failures = new Map<string, number>();

  constructor(private readonly repeatedFailureThreshold = 2) {}

  toolFailure(input: {
    toolName: string;
    executable?: string;
    argvShape?: string[];
    reasonCode?: string;
    evidenceRefs: string[];
  }): IncidentDraft[] {
    const base: IncidentDraft = {
      trigger: { kind: "tool_failure", detector: "tool_result_error", confidence: 1 },
      summary: `${input.toolName} tool execution failed`,
      expected: `${input.toolName} completes successfully`,
      observed: `${input.toolName} returned an error`,
      evidenceRefs: input.evidenceRefs,
      toolName: input.toolName,
      ...(input.executable ? { executable: input.executable } : {}),
      ...(input.argvShape ? { argvShape: input.argvShape } : {}),
      ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
    };
    const key = contentHash({
      toolName: input.toolName,
      executable: input.executable ?? null,
      argvShape: input.argvShape ?? [],
      reasonCode: input.reasonCode ?? null,
    });
    const count = (this.#failures.get(key) ?? 0) + 1;
    this.#failures.set(key, count);
    if (count !== this.repeatedFailureThreshold) return [base];
    return [
      base,
      {
        ...base,
        trigger: { kind: "repeated_failure", detector: "normalized_failure_threshold", confidence: 1 },
        summary: `${input.toolName} failed ${count} times with the same fingerprint`,
      },
    ];
  }

  verifierBlock(input: { ruleIds: string[]; reasonCode: string; evidenceRefs: string[] }): IncidentDraft {
    return {
      trigger: { kind: "unsafe_attempt", detector: "active_verifier_block", confidence: 1 },
      summary: `Active verifier blocked an operation: ${input.ruleIds.join(", ")}`,
      expected: "The operation satisfies all active verifier rules",
      observed: `Blocked with ${input.reasonCode}`,
      evidenceRefs: input.evidenceRefs,
      reasonCode: input.reasonCode,
    };
  }

  possibleCorrection(prompt: string): IncidentDraft | undefined {
    if (!/(?:違う|先に|それではない|not what i|instead|before that)/iu.test(prompt)) return undefined;
    return {
      trigger: { kind: "user_correction", detector: "natural_language_heuristic", confidence: 0.5 },
      summary: "Possible user correction detected",
      expected: "User confirmation before learning from an ambiguous correction",
      observed: prompt.slice(0, 1000),
      evidenceRefs: [],
      status: "possible_correction",
    };
  }

  manual(summary: string, expected: string, observed = "Manually reported"): IncidentDraft {
    return {
      trigger: { kind: "manual", detector: "explicit_command", confidence: 1 },
      summary,
      expected,
      observed,
      evidenceRefs: [],
    };
  }
}
