import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  registerPiEventAdapter,
  toJsonValue,
  type CanonicalPiEvent,
} from "../../src/adapters/pi-events.js";

type Handler = (event: never, context: never) => Promise<unknown> | unknown;

test("canonicalizes the four required Pi lifecycle events", async () => {
  const handlers = new Map<string, Handler>();
  const pi = {
    on(name: string, handler: Handler) {
      handlers.set(name, handler);
    },
  } as unknown as ExtensionAPI;
  const actual: CanonicalPiEvent[] = [];

  registerPiEventAdapter(pi, {
    emit: (event) => {
      actual.push(event);
    },
  });

  await handlers.get("before_agent_start")?.(
    { prompt: "check this", images: [], systemPrompt: "system" } as never,
    {} as never,
  );
  await handlers.get("tool_call")?.(
    { toolCallId: "call-1", toolName: "bash", input: { command: "npm test" } } as never,
    {} as never,
  );
  await handlers.get("turn_end")?.(
    { turnIndex: 0, message: { role: "assistant", content: [] }, toolResults: [] } as never,
    {} as never,
  );
  await handlers.get("agent_end")?.(
    { messages: [{ role: "assistant", content: [] }] } as never,
    {} as never,
  );

  const fixtureUrl = new URL("../../../test/fixtures/pi-events.synthetic.json", import.meta.url);
  const expected = JSON.parse(await readFile(fixtureUrl, "utf8")) as CanonicalPiEvent[];
  assert.deepEqual(actual, expected);
});

test("JSON conversion removes executable and undefined values", () => {
  assert.deepEqual(
    toJsonValue({ safe: true, missing: undefined, execute: () => "no", infinity: Infinity }),
    { safe: true, infinity: null },
  );
});
