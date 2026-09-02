import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { toJsonValue } from "./pi-events.js";

export interface RuntimeToolCall {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  cwd: string;
}

export interface RuntimeToolResult {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  isError: boolean;
  exitCode: number | null;
  text: string;
  cwd: string;
}

export interface LearningGuardRuntimePort {
  beforeAgentStart(event: { prompt: string; cwd: string; sessionId: string }): Promise<string | undefined>;
  toolCall(event: RuntimeToolCall): Promise<{ block: boolean; reason?: string }>;
  toolResult(event: RuntimeToolResult): Promise<void>;
  turnEnd(event: { turnIndex: number; cwd: string }): Promise<void>;
  agentEnd(event: { cwd: string }): Promise<{ message?: string; triggerTurn: boolean }>;
  finishTask(summary: string, cwd: string): Promise<{ accepted: boolean; message: string }>;
  command(name: string, args: string, cwd: string, approved?: boolean): Promise<string>;
}

interface ReviewCandidate {
  id: string;
  type: "knowledge" | "skill" | "verifier";
  state: "candidate" | "shadow";
  created_at: string;
  incident_count: number;
}

export function registerPiRuntimeAdapter(pi: ExtensionAPI, runtime: LearningGuardRuntimePort): void {
  pi.on("before_agent_start", async (event, ctx) => {
    const content = await runtime.beforeAgentStart({
      prompt: event.prompt,
      cwd: ctx.cwd,
      sessionId: ctx.sessionManager.getSessionId(),
    });
    return content
      ? { message: { customType: "pi-learning-guard", content, display: true } }
      : undefined;
  });

  pi.on("tool_call", async (event, ctx) => {
    const result = await runtime.toolCall({
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      input: toRecord(event.input),
      cwd: ctx.cwd,
    });
    return result.block ? { block: true, reason: result.reason ?? "Blocked by learning guard" } : undefined;
  });

  pi.on("tool_result", async (event, ctx) => {
    const details = toRecord(event.details);
    const text = event.content
      .filter((item): item is Extract<(typeof event.content)[number], { type: "text" }> => item.type === "text")
      .map((item) => item.text)
      .join("\n");
    const detailExitCode = details.exitCode;
    await runtime.toolResult({
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      input: toRecord(event.input),
      isError: event.isError,
      exitCode: typeof detailExitCode === "number" ? detailExitCode : event.isError ? 1 : 0,
      text,
      cwd: ctx.cwd,
    });
  });

  pi.on("turn_end", async (event, ctx) => {
    await runtime.turnEnd({ turnIndex: event.turnIndex, cwd: ctx.cwd });
  });

  pi.on("agent_end", async (_event, ctx) => {
    const result = await runtime.agentEnd({ cwd: ctx.cwd });
    if (result.message) {
      pi.sendMessage(
        { customType: "pi-learning-guard", content: result.message, display: true },
        result.triggerTurn ? { triggerTurn: true, deliverAs: "followUp" } : undefined,
      );
    }
  });

  pi.registerTool({
    name: "finish_task",
    label: "Finish Task",
    description: "Validate all active completion rules and finish only when they pass.",
    promptSnippet: "Validate learned completion rules before finishing",
    parameters: Type.Object({
      summary: Type.String({ description: "Concise description of the completed work" }),
    }),
    executionMode: "sequential",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await runtime.finishTask(params.summary, ctx.cwd);
      return {
        content: [{ type: "text", text: result.message }],
        details: { accepted: result.accepted },
        terminate: result.accepted,
        ...(!result.accepted ? { isError: true } : {}),
      };
    },
  });

  pi.registerCommand("learn", {
    description: "Review learning status, improvements, or pause the guard",
    handler: async (args, ctx) => {
      try {
        const action = args.trim().split(/\s+/u)[0] || "status";
        if (action !== "review") {
          ctx.ui.notify(await runtime.command("learn", args, ctx.cwd), "info");
          return;
        }
        if (!ctx.hasUI) throw new Error("/learn review requires interactive UI");
        const candidates = JSON.parse(await runtime.command("learn", "review", ctx.cwd)) as ReviewCandidate[];
        if (candidates.length === 0) {
          ctx.ui.notify("No improvements need review.", "info");
          return;
        }
        const labels = candidates.map((candidate) =>
          `${candidate.type} · ${candidate.state} · ${candidate.id} · ${candidate.incident_count} incident(s)`
        );
        const selected = await ctx.ui.select("Choose an improvement to review", labels);
        if (!selected) return;
        const candidate = candidates[labels.indexOf(selected)];
        if (!candidate) return;
        const preview = await runtime.command("learn", `show ${candidate.id}`, ctx.cwd);
        const adoptLabel = candidate.type === "verifier" && candidate.state === "candidate"
          ? "Start shadow evaluation"
          : candidate.type === "verifier"
            ? "Activate verifier"
            : "Apply improvement";
        const decision = await ctx.ui.select(
          `${candidate.type} improvement\n${preview.slice(0, 4_000)}`,
          [adoptLabel, "Reject", "Cancel"],
        );
        if (!decision || decision === "Cancel") return;
        if (decision === "Reject") {
          if (!await ctx.ui.confirm("Reject this improvement?", candidate.id)) return;
          ctx.ui.notify(await runtime.command("learn", `reject ${candidate.id}`, ctx.cwd), "info");
          return;
        }
        if (!await ctx.ui.confirm(`${adoptLabel}?`, preview.slice(0, 4_000))) return;
        if (
          candidate.type === "verifier" &&
          candidate.state === "shadow" &&
          !await ctx.ui.confirm(
            "Confirm enforcement impact",
            "This verifier may block Pi operations after activation.",
          )
        ) return;
        ctx.ui.notify(await runtime.command("learn", `adopt ${candidate.id}`, ctx.cwd, true), "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  for (const command of [
    "approve-requirement", "incident", "reflect", "rules", "rule",
    "promote-rule", "suspend-rule", "learning-status",
  ] as const) {
    pi.registerCommand(command, {
      description: `Pi learning guard: ${command}`,
      handler: async (args, ctx) => {
        try {
          let approved: boolean | undefined;
          if (command === "promote-rule") {
            if (!ctx.hasUI) throw new Error("Promotion requires interactive UI");
            const preview = await runtime.command("rule", args.trim(), ctx.cwd);
            approved = await ctx.ui.confirm("Promote learned verifier?", preview);
            if (!approved) return;
            approved = await ctx.ui.confirm(
              "Confirm enforcement impact",
              "The rule may block Pi operations. Confirm the second promotion approval.",
            );
            if (!approved) return;
          } else if (command === "approve-requirement") {
            if (!ctx.hasUI) throw new Error("Requirement approval requires interactive UI");
            approved = await ctx.ui.confirm(
              "Approve strict completion requirement?",
              `Approval identifier: ${args.trim()}`,
            );
            if (!approved) return;
          }
          const message = await runtime.command(command, args, ctx.cwd, approved);
          ctx.ui.notify(message, "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        }
      },
    });
  }
}

function toRecord(value: unknown): Record<string, unknown> {
  const json = toJsonValue(value);
  return json && typeof json === "object" && !Array.isArray(json)
    ? { ...json }
    : {};
}
