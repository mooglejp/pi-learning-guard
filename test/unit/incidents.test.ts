import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG } from "../../src/config/defaults.js";
import { IncidentDetector } from "../../src/incidents/detector.js";
import { redactText } from "../../src/incidents/redact.js";
import { IncidentStore } from "../../src/incidents/store.js";
import { learningPaths } from "../../src/storage/paths.js";
import { maintainStorage } from "../../src/storage/retention.js";

const schemaDirectory = resolve("schemas");

test("redaction removes secrets, private keys, CRLF, and absolute home paths", () => {
  const result = redactText(
    "token=super-secret\r\nAuthorization: Bearer abc.def\n/home/alice/project\n" +
      "-----BEGIN PRIVATE KEY-----\nmaterial\n-----END PRIVATE KEY-----",
    { homePath: "/home/alice", secretPatterns: ["(?i)api[_-]?key", "(?i)token"] },
  );
  assert.equal(result.applied, true);
  assert.doesNotMatch(result.value, /super-secret|abc\.def|material|\/home\/alice/iu);
  assert.doesNotMatch(result.value, /\r/u);
  assert.match(result.value, /<HOME>/u);
});

test("detector emits a separate repeated failure at the configured threshold", () => {
  const detector = new IncidentDetector(2);
  const input = {
    toolName: "bash",
    executable: "npm",
    argvShape: ["test"],
    reasonCode: "EXIT_1",
    evidenceRefs: ["ledger://session/tool-result-1"],
  };
  assert.deepEqual(detector.toolFailure(input).map(({ trigger }) => trigger.kind), ["tool_failure"]);
  assert.deepEqual(detector.toolFailure(input).map(({ trigger }) => trigger.kind), [
    "tool_failure",
    "repeated_failure",
  ]);
  assert.deepEqual(detector.toolFailure(input).map(({ trigger }) => trigger.kind), ["tool_failure"]);
});

test("incident store validates, appends without dedupe deletion, and relates incidents", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-incidents-"));
  try {
    const paths = learningPaths(directory);
    const config = structuredClone(DEFAULT_CONFIG);
    const store = new IncidentStore(paths, schemaDirectory, config, () => new Date("2026-08-31T12:00:00.000Z"));
    const detector = new IncidentDetector();
    const context = {
      projectRoot: `${homedir()}/project`,
      sessionId: "session-1",
      turnIndex: 1,
      cwd: ".",
    };
    const draft = detector.manual(
      "API token=secret-value was printed",
      `Never persist credentials from ${homedir()}/project`,
    );
    const first = await store.create(draft, context);
    const second = await store.create(draft, context);
    assert.notEqual(first.id, second.id);
    assert.equal(first.dedupe_fingerprint, second.dedupe_fingerprint);
    assert.doesNotMatch(JSON.stringify(first), new RegExp(`secret-value|${escapeRegExp(homedir())}`, "iu"));
    assert.equal((await store.list()).length, 2);

    const automaticRelations = await readFile(join(paths.incidents, "relations.jsonl"), "utf8");
    assert.match(automaticRelations, /automatic-dedupe/u);
    await maintainStorage(paths, { maxJsonlBytes: 1, now: new Date("2026-08-31T12:01:00Z") });
    assert.equal((await store.list()).length, 2, "rotated incident records remain readable");

    await store.relate(first.id, second.id, "tester");
    const relations = await readFile(join(paths.incidents, "relations.jsonl"), "utf8");
    assert.match(relations, new RegExp(first.id, "u"));
    assert.match(relations, new RegExp(second.id, "u"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

test("ambiguous natural-language correction remains non-promotable", () => {
  const detector = new IncidentDetector();
  const draft = detector.possibleCorrection("違う、先にテストしてください");
  assert.equal(draft?.status, "possible_correction");
  assert.equal(draft?.trigger.confidence, 0.5);
});
