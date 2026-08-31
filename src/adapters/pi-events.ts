import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const CONTRACT_SCHEMA_VERSION = 1 as const;

export type CanonicalPiEvent =
  | {
      schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
      type: "before_agent_start";
      prompt: string;
      imageCount: number;
      systemPromptPresent: boolean;
    }
  | {
      schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
      type: "tool_call";
      toolCallId: string;
      toolName: string;
      input: JsonValue;
    }
  | {
      schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
      type: "turn_end";
      turnIndex: number;
      assistantMessage: JsonValue;
      toolResults: JsonValue[];
    }
  | {
      schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
      type: "agent_end";
      messages: JsonValue[];
    };

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface PiEventSink {
  emit(event: CanonicalPiEvent): void | Promise<void>;
}

/**
 * The only module that knows Pi's event payloads. Core code consumes the
 * canonical events above, keeping Pi version changes at this boundary.
 */
export function registerPiEventAdapter(pi: ExtensionAPI, sink: PiEventSink): void {
  pi.on("before_agent_start", async (event) => {
    await sink.emit({
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      type: "before_agent_start",
      prompt: event.prompt,
      imageCount: event.images?.length ?? 0,
      systemPromptPresent: event.systemPrompt.length > 0,
    });
  });

  pi.on("tool_call", async (event) => {
    await sink.emit({
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      type: "tool_call",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      input: toJsonValue(event.input),
    });
  });

  pi.on("turn_end", async (event) => {
    await sink.emit({
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      type: "turn_end",
      turnIndex: event.turnIndex,
      assistantMessage: toJsonValue(event.message),
      toolResults: event.toolResults.map(toJsonValue),
    });
  });

  pi.on("agent_end", async (event) => {
    await sink.emit({
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      type: "agent_end",
      messages: event.messages.map(toJsonValue),
    });
  });
}

export function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map(toJsonValue);
  }
  if (typeof value === "object") {
    const output: Record<string, JsonValue> = {};
    for (const [key, child] of Object.entries(value)) {
      if (child !== undefined && typeof child !== "function" && typeof child !== "symbol") {
        output[key] = toJsonValue(child);
      }
    }
    return output;
  }
  return null;
}
