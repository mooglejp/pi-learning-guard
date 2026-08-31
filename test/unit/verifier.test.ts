import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

import { EvidenceLedger } from "../../src/ledger/store.js";
import type { WorkspaceSnapshot } from "../../src/ledger/model.js";
import { compileRuleYaml } from "../../src/verifier/compiler.js";
import { evaluateRule, evaluateRules } from "../../src/verifier/engine.js";
import { formatViolationMessage } from "../../src/verifier/messages.js";
import { evaluateReplayFixture, type ReplayFixture } from "../../src/verifier/replay.js";
import type { CompiledRule, VerificationContext } from "../../src/verifier/types.js";

const schemaDirectory = resolve("schemas");
const projectRoot = resolve("/project");

test("compiler hardens YAML, validates semantics, hashes, and freezes rules", async () => {
  const compiled = await compileRuleYaml(ruleYaml("shadow"), schemaDirectory);
  assert.match(compiled.contentHash, /^sha256:[0-9a-f]{64}$/u);
  assert.equal(Object.isFrozen(compiled), true);
  assert.equal(Object.isFrozen(compiled.rule.when), true);

  await assert.rejects(
    compileRuleYaml(`${ruleYaml("shadow")}\nextra: true\n`, schemaDirectory),
    /additional properties/u,
  );
  await assert.rejects(
    compileRuleYaml(ruleYaml("shadow").replace('"**/*.ts"', '"../**/*.ts"'), schemaDirectory),
    /escapes project root/u,
  );
  await assert.rejects(
    compileRuleYaml("value: &anchor 1\ncopy: *anchor\n", schemaDirectory),
    /anchors/u,
  );
  await assert.rejects(
    compileRuleYaml(
      ruleYaml("shadow").replace(
        "      after_last_relevant_change: true",
        "      after_last_relevant_change: true\n    - evidence: command_not_called\n      command: { executable: npm, args: [run, typecheck] }\n      cwd: project_root",
      ),
      schemaDirectory,
    ),
    /Conflicting command requirements/u,
  );
});

test("shadow violations never block while active violations do", async () => {
  const shadow = await compileRuleYaml(ruleYaml("shadow"), schemaDirectory);
  const active = await compileRuleYaml(ruleYaml("active"), schemaDirectory);
  const context = makeContext();

  const shadowResult = evaluateRules([shadow], context);
  assert.equal(shadowResult.blocked, false);
  assert.equal(shadowResult.shadowObservations[0]?.decision.kind, "warn");

  const activeResult = evaluateRules([active], context);
  assert.equal(activeResult.blocked, true);
  assert.equal(activeResult.violations[0]?.decision.kind, "block");
  assert.match(formatViolationMessage(activeResult.violations), /ts-typecheck-after-edit@1/u);
});

test("fresh exact command evidence passes and later changes invalidate it", async () => {
  const active = await compileRuleYaml(ruleYaml("active"), schemaDirectory);
  const context = makeContext();
  const command = { executable: "npm", args: ["run", "typecheck"], cwd: projectRoot };
  context.ledger.recordToolCall({
    id: "typecheck-1",
    toolName: "bash",
    input: { command: "npm run typecheck" },
    cwd: projectRoot,
    command,
    targetPaths: [],
  });
  context.ledger.recordToolResult({ toolCallId: "typecheck-1", isError: false, exitCode: 0 });
  assert.equal(evaluateRule(active, context).decision.kind, "pass");

  context.ledger.reconcile(emptySnapshot(), changedSnapshot("b"));
  assert.equal(evaluateRule(active, context).decision.kind, "block");
});

test("active evaluation errors fail closed and evaluation is deterministic", async () => {
  const active = await compileRuleYaml(ruleYaml("active"), schemaDirectory);
  const corrupt = structuredClone(active) as unknown as {
    rule: { require: { all: Array<Record<string, unknown>> } };
  };
  delete corrupt.rule.require.all[0]!.command;
  const context = makeContext();
  const first = evaluateRule(corrupt as unknown as CompiledRule, context);
  const second = evaluateRule(corrupt as unknown as CompiledRule, context);
  assert.deepEqual(first, second);
  assert.deepEqual(first.decision, {
    kind: "block",
    reasonCode: "EVALUATION_ERROR_FAIL_CLOSED",
    evidenceRefs: [],
  });
});

test("event evaluation timeout fails closed for active and only records shadow errors", async () => {
  const active = await compileRuleYaml(ruleYaml("active"), schemaDirectory);
  const shadow = await compileRuleYaml(ruleYaml("shadow").replace("ts-typecheck-after-edit", "ts-typecheck-shadow"), schemaDirectory);
  const result = evaluateRules([active, shadow], makeContext(), 200, 0);
  assert.equal(result.blocked, true);
  assert.equal(result.evaluations[0]?.decision.kind, "block");
  assert.deepEqual(result.evaluations[1]?.decision, {
    kind: "evaluation_error",
    errorCode: "RULE_EVALUATION_TIMEOUT",
  });
});

test("replay fixtures assert behavior instead of merely checking file existence", async () => {
  const shadow = await compileRuleYaml(ruleYaml("shadow"), schemaDirectory);
  const fixture: ReplayFixture = {
    schema_version: 1,
    session_id: "replay-session",
    project_root: projectRoot,
    phase: "completion",
    timestamp: "2026-08-31T00:00:02.000Z",
    baseline: { captured_at: "2026-08-31T00:00:00.000Z", files: [] },
    current: {
      captured_at: "2026-08-31T00:00:01.000Z",
      files: [{ path: "src/index.ts", hash: `sha256:${"a".repeat(64)}`, size: 1 }],
    },
    events: [],
    session_mode: "standard",
    working_tree_dirty: true,
    expected_violation: true,
  };
  assert.equal(evaluateReplayFixture(shadow, fixture, "positive.json").passed, true);
  assert.equal(evaluateReplayFixture(shadow, { ...fixture, expected_violation: false }, "negative.json").passed, false);
});

function makeContext(): VerificationContext {
  return {
    projectRoot,
    phase: "completion",
    timestamp: "2026-08-31T00:00:00.000Z",
    baseline: emptySnapshot(),
    current: changedSnapshot("a"),
    ledger: new EvidenceLedger("verifier-session", () => "2026-08-31T00:00:00.000Z"),
    sessionMode: "standard",
    workingTreeDirty: true,
  };
}

function emptySnapshot(): WorkspaceSnapshot {
  return { capturedAt: "2026-08-31T00:00:00.000Z", files: new Map() };
}

function changedSnapshot(hash: string): WorkspaceSnapshot {
  return {
    capturedAt: "2026-08-31T00:00:01.000Z",
    files: new Map([
      ["src/index.ts", { path: "src/index.ts", hash: `sha256:${hash.repeat(64)}`, size: 1 }],
    ]),
  };
}

function ruleYaml(state: "shadow" | "active"): string {
  return `schema_version: 1
id: ts-typecheck-after-edit
revision: 1
scope:
  kind: project
metadata:
  title: TypeScript typecheck
  description: Require typecheck after TypeScript edits
  source_incidents:
    - 0198e7c2-4db9-7b6c-a8de-56a1f44ea2b1
  owner: local-user
  created_at: 2026-08-31T10:20:00Z
state: ${state}
severity: error
phase: completion
when:
  all:
    - fact: changed_files
      operator: any_glob
      value: ["**/*.ts"]
require:
  all:
    - evidence: command_succeeded
      command:
        executable: npm
        args: ["run", "typecheck"]
      cwd: project_root
      after_last_relevant_change: true
on_violation:
  action: block
  reason_code: REQUIRED_TYPECHECK_MISSING
  message: Typecheck evidence is missing.
  remediation:
    - Run npm run typecheck.
promotion:
  mode: manual
  minimum_shadow_matches: 10
  minimum_distinct_sessions: 3
  maximum_dispute_rate: 0.01
  minimum_distinct_incidents: 2
safety:
  side_effect: none
  may_execute_command: false
  timeout_ms: 0
`;
}
