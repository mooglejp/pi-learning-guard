import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { compileRuleYaml } from "../../src/verifier/compiler.js";
import { runPromotionReplay, type ReplayFixture } from "../../src/verifier/replay.js";

test("promotion replay executes one violation and one passing fixture", async () => {
  const project = await mkdtemp(join(tmpdir(), "pi-learning-replay-"));
  try {
    const compiled = await compileRuleYaml(ruleYaml(), resolve("schemas"));
    const directory = join(project, "test", "replay");
    await mkdir(directory, { recursive: true });
    const base: ReplayFixture = {
      schema_version: 1,
      session_id: "replay",
      project_root: project,
      phase: "completion",
      timestamp: "2026-08-31T00:00:02Z",
      baseline: { captured_at: "2026-08-31T00:00:00Z", files: [] },
      current: { captured_at: "2026-08-31T00:00:01Z", files: [] },
      events: [], session_mode: "standard", working_tree_dirty: false,
    };
    await writeFile(join(directory, "replay-rule.positive.json"), JSON.stringify({
      ...base,
      current: {
        captured_at: "2026-08-31T00:00:01Z",
        files: [{ path: "src/a.ts", hash: `sha256:${"a".repeat(64)}`, size: 1 }],
      },
      expected_violation: true,
    }), "utf8");
    await writeFile(join(directory, "replay-rule.negative.json"), JSON.stringify({
      ...base, expected_violation: false,
    }), "utf8");
    const result = await runPromotionReplay(compiled, project);
    assert.equal(result.passed, true);
    assert.deepEqual(result.results.map(({ actualViolation }) => actualViolation), [true, false]);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

function ruleYaml(): string {
  return `schema_version: 1
id: replay-rule
revision: 1
scope: { kind: project }
metadata:
  title: Replay
  description: Replay
  source_incidents: [0198e7c2-4db9-7b6c-a8de-56a1f44ea2b1, 0198e7c2-4db9-7b6c-a8de-56a1f44ea2b2]
  owner: test
  created_at: 2026-08-31T00:00:00Z
state: shadow
severity: error
phase: completion
when:
  all: [{ fact: changed_files, operator: any_glob, value: ["**/*.ts"] }]
require:
  all:
    - evidence: command_succeeded
      command: { executable: npm, args: [run, typecheck] }
      cwd: project_root
on_violation:
  action: block
  reason_code: REPLAY
  message: Replay violation.
  remediation: [Clean the tree.]
promotion: { mode: manual, minimum_shadow_matches: 1, minimum_distinct_sessions: 1, maximum_dispute_rate: 0.01, minimum_distinct_incidents: 2 }
safety: { side_effect: none, may_execute_command: false, timeout_ms: 0 }
`;
}
