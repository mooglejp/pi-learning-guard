import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { EvidenceLedger } from "../../src/ledger/store.js";
import { evaluateRules } from "../../src/verifier/engine.js";
import type { CompiledRule, VerificationContext, VerifierRule } from "../../src/verifier/types.js";

test("100 in-memory active rules evaluate within the 20ms p95 budget", () => {
  const rules = Array.from({ length: 100 }, (_, index) => compiledRule(index));
  const context: VerificationContext = {
    projectRoot: "/project",
    phase: "pre_tool",
    timestamp: "2026-08-31T00:00:00Z",
    baseline: { capturedAt: "before", files: new Map() },
    current: { capturedAt: "after", files: new Map() },
    toolCall: {
      id: "call-1",
      toolName: "read",
      input: { path: "README.md" },
      cwd: "/project",
      targetPaths: ["README.md"],
    },
    ledger: new EvidenceLedger("performance-session"),
    sessionMode: "standard",
    workingTreeDirty: false,
  };
  for (let index = 0; index < 20; index += 1) evaluateRules(rules, context);
  const durations = Array.from({ length: 100 }, () => {
    const start = performance.now();
    evaluateRules(rules, context);
    return performance.now() - start;
  }).sort((left, right) => left - right);
  const p95 = durations[Math.floor(durations.length * 0.95)]!;
  assert.ok(p95 < 20, `expected p95 <20ms, received ${p95.toFixed(3)}ms`);
});

function compiledRule(index: number): CompiledRule {
  const rule: VerifierRule = {
    schema_version: 1,
    id: `performance-${index}`,
    revision: 1,
    scope: { kind: "project" },
    metadata: {
      title: "Performance rule",
      description: "Performance rule",
      source_incidents: [],
      owner: "test",
      created_at: "2026-08-31T00:00:00Z",
    },
    state: "active",
    severity: "warning",
    phase: "pre_tool",
    when: { all: [{ fact: "tool_name", operator: "equals", value: `never-${index}` }] },
    require: { all: [{ evidence: "working_tree_clean" }] },
    on_violation: { action: "warn", reason_code: "PERFORMANCE", message: "test", remediation: ["test"] },
    promotion: {
      mode: "manual",
      minimum_shadow_matches: 0,
      minimum_distinct_sessions: 0,
      maximum_dispute_rate: 0,
      minimum_distinct_incidents: 0,
    },
    safety: { side_effect: "none", may_execute_command: false, timeout_ms: 0 },
  };
  return { rule, contentHash: `sha256:${index.toString(16).padStart(64, "0")}` };
}
