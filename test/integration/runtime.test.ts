import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";

import { stringify } from "yaml";

import { FunctionCriticAdapter, type CriticInput } from "../../src/adapters/critic.js";
import { DEFAULT_CONFIG } from "../../src/config/defaults.js";
import { LearningGuardRuntime } from "../../src/runtime/learner.js";
import { learningPaths } from "../../src/storage/paths.js";
import { contentHash } from "../../src/storage/canonical-json.js";
import { RuleStore } from "../../src/promotion/store.js";

const extensionUrl = pathToFileURL(join(process.cwd(), "extensions/learner/index.ts")).href;
const execFileAsync = promisify(execFile);

test("first use initializes storage and incidents queue reflection automatically", async () => {
  await withProject(async (project) => {
    const runtime = createRuntime(project);
    await runtime.beforeAgentStart({ prompt: "work", cwd: project });
    assert.match(await readFile(join(project, ".pi/learning/config.yaml"), "utf8"), /scope: project/u);

    const recorded = await runtime.command("incident", "Wrong command | Use the project command", project);
    assert.match(recorded, /Incident recorded/u);
    const pending = JSON.parse(await runtime.command("reflect", "", project)) as unknown[];
    assert.equal(pending.length, 1);
    assert.match(await runtime.command("learn", "status", project), /1 reflection\(s\) queued/u);
  });
});

test("consented critic processes one redacted incident into a review candidate", async () => {
  await withProject(async (project) => {
    const runtime = createRuntime(project);
    await runtime.beforeAgentStart({ prompt: "work", cwd: project, sessionId: "private-session" });
    const recorded = await runtime.command(
      "incident",
      "The generated client was stale | Regenerate the client before building",
      project,
    );
    const incidentId = recorded.split(": ")[1]!;
    await runtime.configureCritic(project, { provider: "faux", model: "critic-model" });
    let received: CriticInput | undefined;
    const critic = new FunctionCriticAdapter("faux", "critic-model", async (input) => {
      received = input;
      return JSON.stringify({
        schema_version: 1,
        id: "0198e7c5-8e40-7cf0-b630-41126939599f",
        incident_id: incidentId,
        critic: { provider: "untrusted", model: "untrusted", prompt_version: "untrusted" },
        direct_cause: "The required generation step was missed",
        recurrence_conditions: ["Generated sources are stale"],
        generalizable: true,
        classification: "knowledge",
        classification_reason: "The correction is useful project knowledge",
        false_positive_risks: [],
        proposal: {
          artifact_type: "knowledge",
          template: "knowledge_note",
          parameters: { text: "Regenerate the client before building." },
        },
        confidence: 0.8,
        created_at: "2026-09-02T00:00:00Z",
      });
    });

    assert.deepEqual(await runtime.processNextReflection(project, new FunctionCriticAdapter(
      "other", "model", async () => "not called",
    )), { state: "disabled" });
    const result = await runtime.processNextReflection(project, critic);
    assert.equal(result.state, "created");
    assert.equal(received?.incident.session.id, "[redacted]");
    assert.equal(received?.incident.session.cwd, "[project]");
    assert.equal(received?.incident.scope.project_root_fingerprint, "[redacted]");
    assert.deepEqual(received?.incident.evidence_refs, []);
    const candidates = JSON.parse(await runtime.command("learn", "review", project)) as unknown[];
    assert.equal(candidates.length, 1);
  });
});

test("automatic learning storage does not make a clean worktree appear dirty", async () => {
  await withProject(async (project) => {
    await execFileAsync("git", ["add", "src.ts"], { cwd: project });
    await execFileAsync("git", [
      "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "baseline", "--quiet",
    ], { cwd: project });
    const runtime = createRuntime(project);
    await runtime.beforeAgentStart({ prompt: "work", cwd: project });
    const result = await runtime.toolCall({
      toolCallId: "clean-reset", toolName: "bash", input: { command: "git reset --hard" }, cwd: project,
    });
    assert.equal(result.block, false);
  });
});

test("learn pause disables enforcement for the current Pi session", async () => {
  await withProject(async (project) => {
    const runtime = createRuntime(project);
    await runtime.beforeAgentStart({ prompt: "change", cwd: project });
    await writeFile(join(project, "src.ts"), "changed", "utf8");
    assert.match(await runtime.command("learn", "pause", project), /paused/u);
    assert.equal((await runtime.toolCall({
      toolCallId: "paused-danger", toolName: "bash", input: { command: "git reset --hard" }, cwd: project,
    })).block, false);
    assert.equal(await runtime.command("learn", "resume", project), "Learning guard resumed.");
    assert.equal((await runtime.toolCall({
      toolCallId: "active-danger", toolName: "bash", input: { command: "git reset --hard" }, cwd: project,
    })).block, true);
  });
});

test("learn review applies an approved knowledge improvement", async () => {
  await withProject(async (project) => {
    const runtime = createRuntime(project);
    await runtime.beforeAgentStart({ prompt: "work", cwd: project });
    const directory = join(project, ".pi/learning/candidates/knowledge");
    await mkdir(directory, { recursive: true });
    const content = "Run the repository typecheck after editing TypeScript.";
    const candidate = {
      schema_version: 1,
      id: "0198e7c5-8e40-7cf0-b630-41126939599e",
      incident_ids: ["0198e7c2-4db9-7b6c-a8de-56a1f44ea2b1"],
      reflection_ids: ["0198e7c4-4db9-7b6c-a8de-56a1f44ea2b1"],
      artifact_type: "knowledge",
      scope: "project",
      state: "candidate",
      created_at: "2026-08-31T00:00:00Z",
      created_by: "critic",
      content_hash: contentHash(content),
      content,
    };
    await writeFile(join(directory, `${candidate.id}.json`), JSON.stringify(candidate), "utf8");

    const review = JSON.parse(await runtime.command("learn", "review", project)) as Array<{ id: string }>;
    assert.deepEqual(review.map(({ id }) => id), [candidate.id]);
    await assert.rejects(runtime.command("learn", `adopt ${candidate.id}`, project), /requires confirmation/u);
    assert.match(await runtime.command("learn", `adopt ${candidate.id}`, project, true), /Applied knowledge/u);
    assert.match(await readFile(join(project, "AGENTS.md"), "utf8"), /repository typecheck/u);
    const applied = JSON.parse(await runtime.command("learn", `show ${candidate.id}`, project)) as { state: string };
    assert.equal(applied.state, "active");
  });
});

test("built-in guard blocks destructive git commands in a dirty workspace", async () => {
  await withProject(async (project) => {
    const runtime = createRuntime(project);
    await runtime.beforeAgentStart({ prompt: "change", cwd: project });
    const result = await runtime.toolCall({
      toolCallId: "danger-1",
      toolName: "bash",
      input: { command: "git reset --hard" },
      cwd: project,
    });
    assert.equal(result.block, true);
    assert.match(result.reason!, /Built-in safety guard/u);
    const compound = await runtime.toolCall({
      toolCallId: "danger-2",
      toolName: "bash",
      input: { command: "cd . && git clean -fd" },
      cwd: project,
    });
    assert.equal(compound.block, true);
  });
});

test("standard completion schedules one corrective follow-up per violation fingerprint", async () => {
  await withProject(async (project) => {
    await installRule(project, "active");
    const runtime = createRuntime(project);
    await runtime.beforeAgentStart({ prompt: "change", cwd: project });
    await writeFile(join(project, "src.ts"), "changed", "utf8");
    const first = await runtime.agentEnd({ cwd: project });
    assert.equal(first.triggerTurn, true);
    assert.match(first.message!, /REQUIRED_TYPECHECK_MISSING/u);
    const second = await runtime.agentEnd({ cwd: project });
    assert.equal(second.triggerTurn, false);
    assert.match(second.message!, /limit reached/u);
  });
});

test("shadow completion records a report without blocking", async () => {
  await withProject(async (project) => {
    await installRule(project, "shadow");
    const runtime = createRuntime(project);
    await runtime.beforeAgentStart({ prompt: "change", cwd: project });
    await writeFile(join(project, "src.ts"), "changed", "utf8");
    const result = await runtime.agentEnd({ cwd: project });
    assert.equal(result.triggerTurn, false);
    assert.match(result.message!, /Shadow learning report/u);
  });
});

test("strict finish accepts fresh exact command evidence", async () => {
  await withProject(async (project) => {
    await installRule(project, "active");
    const config = structuredClone(DEFAULT_CONFIG);
    config.completion_mode = "strict";
    await writeFile(join(project, ".pi/learning/config.yaml"), stringify(config), "utf8");
    const runtime = createRuntime(project);
    const context = await runtime.beforeAgentStart({ prompt: "change", cwd: project });
    assert.match(context!, /Strict completion/u);
    await writeFile(join(project, "src.ts"), "changed", "utf8");
    const call = await runtime.toolCall({
      toolCallId: "typecheck-1",
      toolName: "bash",
      input: { command: "npm run typecheck" },
      cwd: project,
    });
    assert.equal(call.block, false);
    await runtime.toolResult({
      toolCallId: "typecheck-1",
      toolName: "bash",
      input: { command: "npm run typecheck" },
      isError: false,
      exitCode: 0,
      text: "ok",
      cwd: project,
    });
    const finish = await runtime.finishTask("done", project);
    assert.deepEqual(finish, { accepted: true, message: "Completion accepted: done" });
    assert.equal((await runtime.agentEnd({ cwd: project })).triggerTurn, false);
  });
});

test("only integrity-valid approved artifacts are injected", async () => {
  await withProject(async (project) => {
    const directory = join(project, ".pi/learning/candidates/knowledge");
    await mkdir(directory, { recursive: true });
    const content = "Use npm for this repository.\n";
    const candidate = {
      schema_version: 1,
      id: "0198e7c5-8e40-7cf0-b630-41126939599f",
      incident_ids: [], reflection_ids: [], artifact_type: "knowledge",
      scope: "project", state: "active", created_at: "2026-08-31T00:00:00Z",
      created_by: "user", content_hash: contentHash(content), content,
    };
    const path = join(directory, `${candidate.id}.json`);
    await writeFile(path, JSON.stringify(candidate), "utf8");
    const context = await createRuntime(project).beforeAgentStart({
      prompt: "work", cwd: project, sessionId: "real-pi-session-id",
    });
    assert.match(context!, /Approved learned knowledge/u);
    assert.match(context!, /Use npm/u);

    await writeFile(path, JSON.stringify({ ...candidate, content: "tampered" }), "utf8");
    const tampered = await createRuntime(project).beforeAgentStart({ prompt: "work", cwd: project });
    assert.doesNotMatch(tampered!, /tampered/u);
    assert.match(tampered!, /integrity check failed/u);
  });
});

test("strict user approval evidence requires explicit interactive confirmation", async () => {
  await withProject(async (project) => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.completion_mode = "strict";
    await mkdir(join(project, ".pi/learning"), { recursive: true });
    await writeFile(join(project, ".pi/learning/config.yaml"), stringify(config), "utf8");
    const runtime = createRuntime(project);
    await runtime.beforeAgentStart({ prompt: "work", cwd: project });
    await assert.rejects(runtime.command("approve-requirement", "release-reviewed", project, false), /not confirmed/u);
    assert.equal(
      await runtime.command("approve-requirement", "release-reviewed", project, true),
      "Approved strict requirement: release-reviewed",
    );
  });
});

test("eligible automatic rules promote only after thresholds and replay pass", async () => {
  await withProject(async (project) => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.completion_mode = "strict";
    config.promotion.default_mode = "automatic";
    await writeFile(join(project, ".pi/learning/config.yaml"), stringify(config), "utf8");
    const automatic = ruleYaml("shadow")
      .replace("mode: manual", "mode: automatic")
      .replace("minimum_shadow_matches: 10", "minimum_shadow_matches: 1")
      .replace("minimum_distinct_sessions: 3", "minimum_distinct_sessions: 1")
      .replace("minimum_distinct_incidents: 2", "minimum_distinct_incidents: 1");
    await writeFile(join(project, ".pi/learning/rules/ts-typecheck-after-edit.r1.yaml"), automatic, "utf8");
    const replayDirectory = join(project, "test/replay");
    await mkdir(replayDirectory, { recursive: true });
    const fixture = {
      schema_version: 1, session_id: "automatic-replay", project_root: project,
      phase: "completion", timestamp: "2026-08-31T00:00:02Z",
      baseline: { captured_at: "2026-08-31T00:00:00Z", files: [] },
      current: { captured_at: "2026-08-31T00:00:01Z", files: [] },
      events: [], session_mode: "strict", working_tree_dirty: false,
    };
    await writeFile(join(replayDirectory, "ts-typecheck-after-edit.positive.json"), JSON.stringify({
      ...fixture,
      current: { captured_at: "2026-08-31T00:00:01Z", files: [
        { path: "src/changed.ts", hash: `sha256:${"a".repeat(64)}`, size: 1 },
      ] }, expected_violation: true,
    }), "utf8");
    await writeFile(join(replayDirectory, "ts-typecheck-after-edit.negative.json"), JSON.stringify({
      ...fixture, expected_violation: false,
    }), "utf8");
    const runtime = createRuntime(project);
    await runtime.beforeAgentStart({ prompt: "change", cwd: project });
    await writeFile(join(project, "src.ts"), "changed", "utf8");
    await runtime.agentEnd({ cwd: project });
    const active = JSON.parse(await runtime.command("rules", "active", project)) as Array<Record<string, unknown>>;
    assert.equal(active[0]?.id, "ts-typecheck-after-edit");
    assert.equal(active[0]?.revision, 1);
    assert.equal(active[0]?.state, "active");
  });
});

async function withProject(action: (project: string) => Promise<void>): Promise<void> {
  const project = await mkdtemp(join(tmpdir(), "pi-learning-runtime-"));
  try {
    await execFileAsync("git", ["init", "--quiet"], { cwd: project });
    await mkdir(join(project, ".pi/learning/rules"), { recursive: true });
    await writeFile(join(project, "src.ts"), "baseline", "utf8");
    await action(project);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
}

function createRuntime(project: string): LearningGuardRuntime {
  return new LearningGuardRuntime(extensionUrl, {
    globalPaths: learningPaths(join(project, ".pi", "global-learning")),
  });
}

async function installRule(project: string, state: "shadow" | "active"): Promise<void> {
  await writeFile(join(project, ".pi/learning/rules/ts-typecheck-after-edit.r1.yaml"), ruleYaml("shadow"), "utf8");
  if (state === "active") {
    await new RuleStore(learningPaths(join(project, ".pi/learning")), join(process.cwd(), "schemas")).transition({
      id: "ts-typecheck-after-edit", to: "active", expectedRevision: 1,
      reason: "integration fixture promotion", actor: "test",
      statistics: {
        shadowMatches: 10, distinctSessions: 3, disputes: 0, feedbackCount: 10,
        distinctIncidents: 2, evaluationErrors: 0, replayPassed: true,
        humanApproved: true, previousDisputes: 0,
      },
      promotionContext: { completionMode: "standard" },
    });
  }
}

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
