import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";

test("Pi 0.84.4 loads the extension and registers the contract hooks", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-learning-guard-"));

  try {
    const loader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir,
      additionalExtensionPaths: [resolve("extensions/learner/index.ts")],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });

    await loader.reload();
    const result = loader.getExtensions();

    assert.deepEqual(result.errors, []);
    assert.equal(result.extensions.length, 1);
    const extension = result.extensions[0]!;
    for (const event of ["before_agent_start", "tool_call", "turn_end", "agent_end"]) {
      assert.equal(extension.handlers.has(event), true, `missing ${event} hook`);
    }
    assert.equal(extension.handlers.has("tool_result"), true);
    assert.equal(extension.tools.has("finish_task"), true);
    assert.deepEqual([...extension.commands.keys()].sort(), [
      "approve-requirement",
      "incident",
      "learn",
      "learning-status",
      "promote-rule",
      "reflect",
      "rule",
      "rules",
      "suspend-rule",
    ]);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("real Pi AgentSession emits the four canonical contract events with a local faux model", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-learning-contract-"));
  const agentDir = join(directory, "agent");
  const capturePath = join(directory, "events.jsonl");
  const previousCapture = process.env.PI_LEARNING_CONTRACT_CAPTURE;
  process.env.PI_LEARNING_CONTRACT_CAPTURE = capturePath;
  try {
    await writeFile(join(directory, "fixture.txt"), "fixture\n", "utf8");
    const loader = new DefaultResourceLoader({
      cwd: directory,
      agentDir,
      additionalExtensionPaths: [resolve("test/fixtures/pi-contract-capture.ts")],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();
    const fauxModulePath = resolve(
      "node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/providers/faux.js",
    );
    const faux = await import(pathToFileURL(fauxModulePath).href) as {
      fauxProvider(options?: Record<string, unknown>): {
        provider: unknown;
        getModel(): unknown;
        setResponses(responses: unknown[]): void;
      };
      fauxAssistantMessage(content: unknown, options?: Record<string, unknown>): unknown;
      fauxToolCall(name: string, args: unknown, options?: { id?: string }): unknown;
    };
    const core = faux.fauxProvider();
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
      refreshOnCreate: false,
    });
    modelRuntime.registerNativeProvider(core.provider as never);
    await modelRuntime.setRuntimeApiKey("faux", "local-test-key");
    core.setResponses([
      faux.fauxAssistantMessage(
        faux.fauxToolCall("read", { path: "fixture.txt" }, { id: "contract-tool-call" }),
        { stopReason: "toolUse" },
      ),
      faux.fauxAssistantMessage("done"),
    ]);
    const { session } = await createAgentSession({
      cwd: directory,
      agentDir,
      modelRuntime,
      model: core.getModel() as never,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(),
      tools: ["read"],
    });
    await session.prompt("Read fixture.txt, then finish.");
    session.dispose();

    const events = (await readFile(capturePath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const types = events.map(({ type }) => type);
    for (const required of ["before_agent_start", "tool_call", "turn_end", "agent_end"]) {
      assert.equal(types.includes(required), true, `missing live ${required} event`);
    }
    assert.ok(types.indexOf("before_agent_start") < types.indexOf("tool_call"));
    assert.ok(types.indexOf("tool_call") < types.lastIndexOf("turn_end"));
    assert.ok(types.lastIndexOf("turn_end") < types.indexOf("agent_end"));
    const golden = JSON.parse(await readFile(resolve("test/golden/pi-events.0.84.4.json"), "utf8"));
    assert.deepEqual(normalizeContractEvents(events), golden);
  } finally {
    if (previousCapture === undefined) delete process.env.PI_LEARNING_CONTRACT_CAPTURE;
    else process.env.PI_LEARNING_CONTRACT_CAPTURE = previousCapture;
    await rm(directory, { recursive: true, force: true });
  }
});

function normalizeContractEvents(events: unknown[]): unknown[] {
  return JSON.parse(JSON.stringify(events, (key, value: unknown) => {
    if (key === "timestamp") return 0;
    if (key === "api" && typeof value === "string" && value.startsWith("faux:")) return "faux";
    if (key === "usage" && value && typeof value === "object") return zeroNumbers(value);
    return value;
  })) as unknown[];
}

function zeroNumbers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(zeroNumbers);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, zeroNumbers(child)]));
  }
  return typeof value === "number" ? 0 : value;
}
