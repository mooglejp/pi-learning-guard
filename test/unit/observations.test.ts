import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { ObservationStore } from "../../src/observations/store.js";
import { learningPaths } from "../../src/storage/paths.js";
import type { Observation } from "../../src/observations/model.js";

const schemaDirectory = resolve("schemas");

test("shadow report is rebuilt from raw observations without feedback double-counting", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-observations-"));
  try {
    const paths = learningPaths(directory);
    const store = new ObservationStore(paths, schemaDirectory, () => new Date("2026-08-31T12:30:00Z"));
    await store.record(observation("0198e7c8-0000-7000-8000-000000000001", "session-1", "would_block"));
    await store.record(observation("0198e7c8-0000-7000-8000-000000000002", "session-2", "pass"));
    await store.record(observation("0198e7c8-0000-7000-8000-000000000003", "session-2", "evaluation_error"));
    await store.feedback("0198e7c8-0000-7000-8000-000000000001", "disputed");

    assert.deepEqual(await store.report(), [
      {
        ruleId: "test-rule",
        matched: 3,
        wouldBlock: 1,
        confirmedViolation: 0,
        disputed: 1,
        evaluationError: 1,
        distinctSessions: 2,
        feedbackCount: 1,
        disputeRate: 1,
      },
    ]);
    assert.deepEqual(await store.report(undefined, "test-rule", `sha256:${"b".repeat(64)}`), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function observation(id: string, sessionId: string, decision: Observation["decision"]): Observation {
  return {
    schema_version: 1,
    id,
    timestamp: "2026-08-31T12:00:00Z",
    rule_id: "test-rule",
    rule_revision: 1,
    rule_content_hash: `sha256:${"a".repeat(64)}`,
    rule_state: "shadow",
    session_id: sessionId,
    phase: "completion",
    matched: true,
    decision,
    reason_code: decision === "pass" ? null : "TEST_REASON",
    evidence_refs: [],
    user_feedback: null,
    evaluator_version: "1.0.0",
  };
}
