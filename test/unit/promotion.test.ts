import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { evaluatePromotionReadiness, type PromotionStatistics } from "../../src/promotion/policy.js";
import { RuleStore } from "../../src/promotion/store.js";
import { assertTransition, canTransition } from "../../src/promotion/state-machine.js";
import { readJsonlRecover } from "../../src/storage/jsonl.js";
import { learningPaths } from "../../src/storage/paths.js";
import { compileRuleYaml } from "../../src/verifier/compiler.js";

const schemaDirectory = resolve("schemas");

test("state machine allows only specified transitions", () => {
  assert.equal(canTransition("candidate", "shadow"), true);
  assert.equal(canTransition("shadow", "active"), true);
  assert.equal(canTransition("active", "suspended"), true);
  assert.equal(canTransition("suspended", "active"), true);
  assert.equal(canTransition("retired", "active"), false);
  assert.throws(() => assertTransition("candidate", "active"), /Forbidden/u);
  assert.throws(() => assertTransition("active", "shadow"), /Forbidden/u);
});

test("state machine transition matrix is exhaustive", () => {
  const states = ["candidate", "shadow", "active", "rejected", "suspended", "retired"] as const;
  const allowed = new Set([
    "candidate:shadow", "candidate:rejected", "shadow:active", "shadow:rejected",
    "active:suspended", "active:retired", "suspended:shadow", "suspended:active", "suspended:retired",
  ]);
  for (const from of states) {
    for (const to of states) assert.equal(canTransition(from, to), allowed.has(`${from}:${to}`), `${from} -> ${to}`);
  }
});

test("promotion policy reports every unmet boundary", async () => {
  const compiled = await compileRuleYaml(ruleYaml("shadow"), schemaDirectory);
  const stats: PromotionStatistics = {
    shadowMatches: 9,
    distinctSessions: 2,
    disputes: 1,
    feedbackCount: 2,
    distinctIncidents: 1,
    evaluationErrors: 1,
    replayPassed: false,
    humanApproved: false,
    previousDisputes: 1,
  };
  const result = evaluatePromotionReadiness(compiled.rule, stats, { completionMode: "standard" });
  assert.equal(result.ready, false);
  assert.equal(result.disputeRate, 0.5);
  assert.deepEqual(result.reasons, [
    "Insufficient shadow matches",
    "Insufficient distinct sessions",
    "Insufficient distinct incidents",
    "Dispute rate exceeds policy",
    "Evaluation errors must be zero",
    "Replay tests have not passed",
    "Human approval is required",
  ]);
});

test("an active YAML cannot bypass promotion when no trusted snapshot exists", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-untrusted-active-"));
  const paths = learningPaths(directory);
  try {
    await mkdir(paths.rules, { recursive: true });
    await writeFile(join(paths.rules, "ts-typecheck-after-edit.r1.yaml"), ruleYaml("active"), "utf8");
    await assert.rejects(new RuleStore(paths, schemaDirectory).list(), /without a trusted promotion snapshot/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("RuleStore enforces revision CAS, promotion evidence, audit log, and snapshot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-rules-"));
  const paths = learningPaths(directory);
  try {
    await mkdir(paths.rules, { recursive: true });
    await writeFile(join(paths.rules, "ts-typecheck-after-edit.r1.yaml"), ruleYaml("shadow"), "utf8");
    const store = new RuleStore(paths, schemaDirectory, () => new Date("2026-08-31T12:00:00.000Z"));
    const stats: PromotionStatistics = {
      shadowMatches: 10,
      distinctSessions: 3,
      disputes: 0,
      feedbackCount: 10,
      distinctIncidents: 2,
      evaluationErrors: 0,
      replayPassed: true,
      humanApproved: true,
      previousDisputes: 0,
    };

    await assert.rejects(
      store.transition({
        id: "ts-typecheck-after-edit",
        to: "active",
        expectedRevision: 2,
        reason: "wrong revision",
        actor: "tester",
        statistics: stats,
        promotionContext: { completionMode: "standard" },
      }),
      /Revision conflict/u,
    );
    await assert.rejects(
      store.transition({
        id: "ts-typecheck-after-edit",
        to: "active",
        expectedRevision: 1,
        reason: "not enough evidence",
        actor: "tester",
        statistics: { ...stats, shadowMatches: 9 },
        promotionContext: { completionMode: "standard" },
      }),
      /Insufficient shadow matches/u,
    );

    const active = await store.transition({
      id: "ts-typecheck-after-edit",
      to: "active",
      expectedRevision: 1,
      reason: "reviewed evidence",
      actor: "tester",
      statistics: stats,
      promotionContext: { completionMode: "standard" },
      cliVersion: "0.1.0",
    });
    assert.equal(active.rule.state, "active");

    const log = await readJsonlRecover<Record<string, unknown>>(join(paths.transitions, "2026-08.jsonl"));
    assert.equal(log.records.length, 1);
    assert.equal(log.records[0]?.to, "active");
    assert.deepEqual(log.records[0]?.statistics_snapshot, stats);
    assert.deepEqual(log.records[0]?.approval, {
      approved_by: "tester",
      cli_version: "0.1.0",
      statistics_hash: (log.records[0]?.approval as Record<string, unknown>).statistics_hash,
    });
    assert.match(
      String((log.records[0]?.approval as Record<string, unknown>).statistics_hash),
      /^sha256:[0-9a-f]{64}$/u,
    );
    assert.equal((await readdir(paths.snapshots)).length, 1);
    const activePath = join(paths.rules, "ts-typecheck-after-edit.r1.yaml");
    const activeSource = await readFile(activePath, "utf8");
    assert.match(activeSource, /state: active/u);
    await writeFile(activePath, activeSource.replace("Typecheck evidence is missing.", "Tampered message."), "utf8");
    await assert.rejects(store.list(), /integrity check failed/u);
    const fallback = await store.loadLatestTrustedActiveSnapshot();
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0]?.rule.state, "active");
    assert.equal(fallback[0]?.rule.on_violation.message, "Typecheck evidence is missing.");
    const emergency = await store.transition({
      id: "ts-typecheck-after-edit", to: "suspended", expectedRevision: 1,
      reason: "emergency suspension after tamper", actor: "tester",
    });
    assert.equal(emergency.rule.state, "suspended");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("suspended to active requires explicit approval", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-resume-"));
  const paths = learningPaths(directory);
  try {
    await mkdir(paths.rules, { recursive: true });
    await writeFile(join(paths.rules, "ts-typecheck-after-edit.r1.yaml"), ruleYaml("shadow"), "utf8");
    const store = new RuleStore(paths, schemaDirectory);
    await store.transition({
      id: "ts-typecheck-after-edit", to: "active", expectedRevision: 1,
      reason: "fixture promotion", actor: "tester",
      statistics: {
        shadowMatches: 10, distinctSessions: 3, disputes: 0, feedbackCount: 10,
        distinctIncidents: 2, evaluationErrors: 0, replayPassed: true,
        humanApproved: true, previousDisputes: 0,
      },
      promotionContext: { completionMode: "standard" },
    });
    const suspended = await store.transition({
      id: "ts-typecheck-after-edit", to: "suspended", expectedRevision: 1,
      reason: "investigate", actor: "tester",
    });
    assert.equal(suspended.rule.state, "suspended");
    await assert.rejects(store.transition({
      id: "ts-typecheck-after-edit", to: "active", expectedRevision: 1,
      reason: "resolved", actor: "tester",
    }), /explicit approval/u);
    const active = await store.transition({
      id: "ts-typecheck-after-edit", to: "active", expectedRevision: 1,
      reason: "resolved", actor: "tester", explicitlyApproved: true,
    });
    assert.equal(active.rule.state, "active");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("suspended to shadow creates a new revision instead of editing the old rule", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-revision-"));
  const paths = learningPaths(directory);
  try {
    await mkdir(paths.rules, { recursive: true });
    await writeFile(join(paths.rules, "ts-typecheck-after-edit.r1.yaml"), ruleYaml("shadow"), "utf8");
    const store = new RuleStore(paths, schemaDirectory);
    const rejected = await store.transition({
      id: "ts-typecheck-after-edit", to: "rejected", expectedRevision: 1,
      reason: "not used", actor: "tester",
    });
    assert.equal(rejected.rule.state, "rejected");
    // Rejected is terminal, so use a separately authored suspended fixture for the revision behavior.
    await rm(join(paths.rules, "ts-typecheck-after-edit.r1.yaml"));
    await writeFile(
      join(paths.rules, "ts-typecheck-after-edit.r1.yaml"),
      ruleYaml("active").replace("state: active", "state: suspended"),
      "utf8",
    );
    const revised = await store.transition({
      id: "ts-typecheck-after-edit", to: "shadow", expectedRevision: 1,
      reason: "re-evaluate correction", actor: "tester",
    });
    assert.equal(revised.rule.revision, 2);
    assert.equal(revised.rule.state, "shadow");
    assert.deepEqual((await readdir(paths.rules)).sort(), [
      "ts-typecheck-after-edit.r1.yaml", "ts-typecheck-after-edit.r2.yaml",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent promotion serializes and records only one activation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-concurrent-promotion-"));
  const paths = learningPaths(directory);
  try {
    await mkdir(paths.rules, { recursive: true });
    await writeFile(join(paths.rules, "ts-typecheck-after-edit.r1.yaml"), ruleYaml("shadow"), "utf8");
    const stats: PromotionStatistics = {
      shadowMatches: 10, distinctSessions: 3, disputes: 0, feedbackCount: 10,
      distinctIncidents: 2, evaluationErrors: 0, replayPassed: true,
      humanApproved: true, previousDisputes: 0,
    };
    const store = new RuleStore(paths, schemaDirectory);
    const request = {
      id: "ts-typecheck-after-edit", to: "active" as const, expectedRevision: 1,
      reason: "concurrent review", actor: "tester", statistics: stats,
      promotionContext: { completionMode: "standard" as const },
    };
    const settled = await Promise.allSettled([store.transition(request), store.transition(request)]);
    assert.equal(settled.filter(({ status }) => status === "fulfilled").length, 1);
    assert.equal(settled.filter(({ status }) => status === "rejected").length, 1);
    const transitionFile = (await readdir(paths.transitions)).find((name) => name.endsWith(".jsonl"))!;
    const log = await readJsonlRecover<Record<string, unknown>>(join(paths.transitions, transitionFile));
    assert.equal(log.records.filter(({ to }) => to === "active").length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function ruleYaml(state: "shadow" | "active"): string {
  return `schema_version: 1
id: ts-typecheck-after-edit
revision: 1
scope: { kind: project }
metadata:
  title: TypeScript typecheck
  description: Require typecheck after TypeScript edits
  source_incidents: [0198e7c2-4db9-7b6c-a8de-56a1f44ea2b1]
  owner: local-user
  created_at: 2026-08-31T10:20:00Z
state: ${state}
severity: error
phase: completion
when:
  all:
    - { fact: changed_files, operator: any_glob, value: ["**/*.ts"] }
require:
  all:
    - evidence: command_succeeded
      command: { executable: npm, args: [run, typecheck] }
      cwd: project_root
      after_last_relevant_change: true
on_violation:
  action: block
  reason_code: REQUIRED_TYPECHECK_MISSING
  message: Typecheck evidence is missing.
  remediation: [Run npm run typecheck.]
promotion:
  mode: manual
  minimum_shadow_matches: 10
  minimum_distinct_sessions: 3
  maximum_dispute_rate: 0.01
  minimum_distinct_incidents: 2
safety: { side_effect: none, may_execute_command: false, timeout_ms: 0 }
`;
}
