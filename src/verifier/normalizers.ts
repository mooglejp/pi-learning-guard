import { resolve } from "node:path";

import type { CanonicalCommand, CanonicalToolCall, CanonicalToolResult } from "../ledger/model.js";
import { normalizeProjectPath } from "../ledger/reconcile.js";

export interface RawToolCall {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

export async function normalizeToolCall(
  event: RawToolCall,
  projectRoot: string,
  cwd = projectRoot,
): Promise<CanonicalToolCall> {
  const canonicalCwd = resolve(cwd);
  const targetPaths: string[] = [];
  if (["read", "write", "edit"].includes(event.toolName) && typeof event.input.path === "string") {
    targetPaths.push(await normalizeProjectPath(projectRoot, event.input.path));
  }
  const command =
    (event.toolName === "bash" || event.toolName === "powershell") &&
    typeof event.input.command === "string"
      ? normalizeCommand(event.input.command, canonicalCwd)
      : undefined;
  return {
    id: event.toolCallId,
    toolName: event.toolName,
    input: structuredClone(event.input),
    cwd: canonicalCwd,
    ...(command ? { command } : {}),
    targetPaths,
  };
}

export function normalizeToolResult(
  toolCallId: string,
  result: { isError?: boolean; exitCode?: unknown; content?: unknown },
): CanonicalToolResult {
  const exitCode = typeof result.exitCode === "number" && Number.isInteger(result.exitCode)
    ? result.exitCode
    : inferExitCode(result.content);
  return { toolCallId, isError: result.isError === true || (exitCode !== null && exitCode !== 0), exitCode };
}

export function normalizeCommand(source: string, cwd: string): CanonicalCommand | undefined {
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  let started = false;

  for (const character of source.trim()) {
    if (escaped) {
      token += character;
      escaped = false;
      started = true;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = undefined;
      else token += character;
      started = true;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      started = true;
    } else if (/\s/u.test(character)) {
      if (started) {
        tokens.push(token);
        token = "";
        started = false;
      }
    } else if (";&|<>`\n\r".includes(character) || character === "$" || character === "(") {
      return undefined;
    } else {
      token += character;
      started = true;
    }
  }
  if (escaped || quote) return undefined;
  if (started) tokens.push(token);
  const executable = tokens.shift();
  return executable ? { executable, args: tokens, cwd } : undefined;
}

function inferExitCode(content: unknown): number | null {
  if (typeof content !== "string") return null;
  const match = /(?:exit code|exit_code|status)[:= ]+(-?\d+)/iu.exec(content);
  return match?.[1] === undefined ? null : Number(match[1]);
}
