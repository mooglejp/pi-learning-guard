import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { ObservationStore } from "../../src/observations/store.js";
import { RuleStore } from "../../src/promotion/store.js";
import { uuidV7 } from "../../src/storage/id.js";
import { projectLearningPaths } from "../../src/storage/paths.js";

const execFileAsync = promisify(execFile);

test("clean CLI lifecycle initializes, promotes from raw evidence, and suspends", async () => {
  const project = await mkdtemp(join(tmpdir(), "pi-learning-e2e-"));
  const cli = resolve("dist/src/cli/main.js");
  const schemas = resolve("schemas");
  try {
    await execFileAsync(process.execPath, [cli, "init", "--scope", "project"], { cwd: project });
    const paths = projectLearningPaths(project);
    await writeFile(join(paths.rules, "e2e-rule.r1.yaml"), ruleYaml(), "utf8");
    const shadow = await new RuleStore(paths, schemas).get("e2e-rule");
    const observations = new ObservationStore(paths, schemas);
    for (let index = 0; index < 3; index += 1) {
      await observations.record({
        schema_version: 1,
        id: uuidV7(Date.parse("2026-08-31T00:00:00Z") + index),
        timestamp: `2026-08-31T00:00:0${index}Z`,
        rule_id: "e2e-rule", rule_revision: 1, rule_content_hash: shadow.contentHash, rule_state: "shadow",
        session_id: `session-${index}`, phase: "completion", matched: true,
        decision: "would_block", reason_code: "E2E", evidence_refs: [],
        user_feedback: null, evaluator_version: "1.0.0",
      });
    }
    const replayDirectory = join(project, "test", "replay");
    await mkdir(replayDirectory, { recursive: true });
    const fixture = {
      schema_version: 1, session_id: "e2e-replay", project_root: project,
      phase: "completion", timestamp: "2026-08-31T00:00:02Z",
      baseline: { captured_at: "2026-08-31T00:00:00Z", files: [] },
      current: { captured_at: "2026-08-31T00:00:01Z", files: [] },
      events: [], session_mode: "standard", working_tree_dirty: false,
    };
    await writeFile(join(replayDirectory, "e2e-rule.positive.json"), JSON.stringify({
      ...fixture,
      current: { captured_at: "2026-08-31T00:00:01Z", files: [
        { path: "src/a.ts", hash: `sha256:${"a".repeat(64)}`, size: 1 },
      ] },
      expected_violation: true,
    }), "utf8");
    await writeFile(join(replayDirectory, "e2e-rule.negative.json"), JSON.stringify({
      ...fixture, expected_violation: false,
    }), "utf8");

    await execFileAsync(process.execPath, [
      cli, "rule", "promote", "e2e-rule", "--expected-revision", "1",
      "--reason", "E2E reviewed evidence", "--yes",
    ], { cwd: project });
    assert.equal((await new RuleStore(paths, schemas).get("e2e-rule")).rule.state, "active");
    await execFileAsync(process.execPath, [
      cli, "rule", "suspend", "e2e-rule", "--expected-revision", "1",
      "--reason", "E2E rollback",
    ], { cwd: project });
    assert.equal((await new RuleStore(paths, schemas).get("e2e-rule")).rule.state, "suspended");
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

function ruleYaml(): string {
  return `schema_version: 1
id: e2e-rule
revision: 1
scope: { kind: project }
metadata:
  title: E2E
  description: E2E
  source_incidents: [0198e7c2-4db9-7b6c-a8de-56a1f44ea2b1, 0198e7c2-4db9-7b6c-a8de-56a1f44ea2b2]
  owner: test
  created_at: 2026-08-31T00:00:00Z
state: shadow
severity: error
phase: completion
when: { all: [{ fact: changed_files, operator: any_glob, value: ["**/*.ts"] }] }
require:
  all:
    - evidence: command_succeeded
      command: { executable: npm, args: [run, typecheck] }
      cwd: project_root
on_violation: { action: block, reason_code: E2E, message: Missing evidence., remediation: [Run typecheck.] }
promotion: { mode: manual, minimum_shadow_matches: 3, minimum_distinct_sessions: 3, maximum_dispute_rate: 0.01, minimum_distinct_incidents: 2 }
safety: { side_effect: none, may_execute_command: false, timeout_ms: 0 }
`;
}
