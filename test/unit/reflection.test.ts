import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { FunctionCriticAdapter } from "../../src/adapters/critic.js";
import { ArtifactStore } from "../../src/artifacts/store.js";
import { DEFAULT_CONFIG } from "../../src/config/defaults.js";
import { IncidentDetector } from "../../src/incidents/detector.js";
import { IncidentStore } from "../../src/incidents/store.js";
import { ReflectionProcessor } from "../../src/reflection/processor.js";
import { ReflectionQueue } from "../../src/reflection/queue.js";
import { validateReflection } from "../../src/reflection/validator.js";
import { learningPaths } from "../../src/storage/paths.js";
import { compileRuleFile } from "../../src/verifier/compiler.js";

const schemaDirectory = resolve("schemas");

test("validated critic output stages a side-effect-free verifier candidate", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-reflection-"));
  try {
    const paths = learningPaths(directory);
    const incidents = new IncidentStore(paths, schemaDirectory, structuredClone(DEFAULT_CONFIG));
    const incident = await incidents.create(
      new IncidentDetector().manual(
        "Generated code was stale after a .proto change",
        "Run npm run gen after changing .proto files",
        "Build ran before npm run gen",
      ),
      { projectRoot: directory, sessionId: "session-1", turnIndex: 1, cwd: "." },
    );
    const reflection = reflectionDocument(incident.id);
    const critic = new FunctionCriticAdapter("test", "deterministic", async () => JSON.stringify(reflection));
    const queue = new ReflectionQueue(paths);
    const job = await queue.enqueue(incident.id);
    const result = await new ReflectionProcessor(paths, schemaDirectory, incidents, critic, queue).process(job);
    assert.equal(result?.id, reflection.id);
    assert.deepEqual(result?.critic, {
      provider: "test", model: "deterministic", prompt_version: "reflection-v1",
    });

    const candidates = await new ArtifactStore(paths).list();
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]?.artifact_type, "verifier");
    assert.equal(candidates[0]?.scope, "project");
    assert.equal(candidates[0]?.state, "shadow");
    const yamlName = (await readdir(paths.rules)).find((name) => name.endsWith(".yaml"));
    const compiled = await compileRuleFile(join(paths.rules, yamlName!), schemaDirectory);
    assert.equal(compiled.rule.state, "shadow");
    assert.equal(compiled.rule.safety.may_execute_command, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("malicious or unavailable critic output is quarantined without throwing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-quarantine-"));
  try {
    const paths = learningPaths(directory);
    const incidents = new IncidentStore(paths, schemaDirectory, structuredClone(DEFAULT_CONFIG));
    const incident = await incidents.create(
      new IncidentDetector().manual("Failure", "Expected success"),
      { projectRoot: directory, sessionId: "session-1", turnIndex: 1, cwd: "." },
    );
    const queue = new ReflectionQueue(paths);
    const job = await queue.enqueue(incident.id);
    const critic = new FunctionCriticAdapter("malicious", "test", async () =>
      "```json\n{\"proposal\":{\"parameters\":{\"command\":\"rm -rf /\"}}}\n```"
    );
    const result = await new ReflectionProcessor(paths, schemaDirectory, incidents, critic, queue).process(job);
    assert.equal(result, undefined);
    const quarantine = await readdir(paths.quarantine);
    assert.equal(quarantine.length, 1);
    assert.doesNotMatch(await readFile(join(paths.quarantine, quarantine[0]!), "utf8"), /rm -rf/u);
    assert.equal((await new ArtifactStore(paths).list()).length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("possible corrections cannot be reflected or promoted", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-possible-"));
  try {
    const paths = learningPaths(directory);
    const incidents = new IncidentStore(paths, schemaDirectory, structuredClone(DEFAULT_CONFIG));
    const draft = new IncidentDetector().possibleCorrection("違う、先に生成してください")!;
    const incident = await incidents.create(draft, {
      projectRoot: directory,
      sessionId: "session-1",
      turnIndex: 1,
      cwd: ".",
    });
    await assert.rejects(
      validateReflection(reflectionDocument(incident.id), incident, schemaDirectory),
      /Possible corrections/u,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("critic timeout is quarantined and does not escape the worker", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-timeout-"));
  try {
    const paths = learningPaths(directory);
    const incidents = new IncidentStore(paths, schemaDirectory, structuredClone(DEFAULT_CONFIG));
    const incident = await incidents.create(
      new IncidentDetector().manual("Timeout", "Critic remains optional"),
      { projectRoot: directory, sessionId: "session-timeout", turnIndex: 1, cwd: "." },
    );
    const queue = new ReflectionQueue(paths);
    const job = await queue.enqueue(incident.id);
    const critic = new FunctionCriticAdapter("slow", "test", async () => new Promise(() => undefined));
    const result = await new ReflectionProcessor(paths, schemaDirectory, incidents, critic, queue, true, 1).process(job);
    assert.equal(result, undefined);
    const quarantine = await readdir(paths.quarantine);
    assert.equal(quarantine.length, 1);
    assert.match(await readFile(join(paths.quarantine, quarantine[0]!), "utf8"), /timed out/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function reflectionDocument(incidentId: string) {
  return {
    schema_version: 1,
    id: "0198e7c5-8e40-7cf0-b630-41126939599f",
    incident_id: incidentId,
    critic: { provider: "test", model: "deterministic", prompt_version: "reflection-v1" },
    direct_cause: "Generation evidence was not included in the plan",
    recurrence_conditions: ["A .proto file changes", "npm run gen has not succeeded"],
    generalizable: true,
    classification: "verifier",
    classification_reason: "Both file changes and exact commands are observable",
    false_positive_risks: ["A reviewed wrapper command may perform generation"],
    proposal: {
      artifact_type: "verifier",
      template: "required_command_after_change",
      parameters: {
        changed_globs: ["**/*.proto"],
        required_commands: ["npm run gen"],
      },
    },
    confidence: 0.9,
    created_at: "2026-08-31T10:16:10Z",
  };
}
