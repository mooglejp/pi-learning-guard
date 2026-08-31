import type {
  CanonicalCommand,
  CanonicalToolCall,
  CanonicalToolResult,
  CommandEvidenceQuery,
  LedgerEvent,
  WorkspaceSnapshot,
} from "./model.js";
import { diffSnapshots } from "./reconcile.js";

export class EvidenceLedger {
  readonly #events: LedgerEvent[] = [];
  readonly #calls = new Map<string, CanonicalToolCall>();
  #sequence = 0;

  constructor(
    readonly sessionId: string,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  static fromEvents(sessionId: string, events: readonly LedgerEvent[]): EvidenceLedger {
    const ledger = new EvidenceLedger(sessionId);
    let expectedSequence = 1;
    for (const event of events) {
      if (event.seq !== expectedSequence) throw new Error(`Invalid ledger sequence: expected ${expectedSequence}`);
      if (event.ref !== `ledger://${sessionId}/${event.kind}-${event.seq}`) {
        throw new Error(`Invalid ledger reference: ${event.ref}`);
      }
      ledger.#events.push(structuredClone(event));
      ledger.#sequence = event.seq;
      if (event.kind === "tool_call") {
        if (ledger.#calls.has(event.call.id)) throw new Error(`Duplicate replay tool call id: ${event.call.id}`);
        ledger.#calls.set(event.call.id, structuredClone(event.call));
      } else if (event.kind === "tool_result" && !ledger.#calls.has(event.result.toolCallId)) {
        throw new Error(`Replay tool result has no matching call: ${event.result.toolCallId}`);
      }
      expectedSequence += 1;
    }
    return ledger;
  }

  get events(): readonly LedgerEvent[] {
    return this.#events;
  }

  recordToolCall(call: CanonicalToolCall): LedgerEvent {
    if (this.#calls.has(call.id)) throw new Error(`Duplicate tool call id: ${call.id}`);
    this.#calls.set(call.id, call);
    return this.push({ kind: "tool_call", call });
  }

  recordToolResult(result: CanonicalToolResult): LedgerEvent {
    const call = this.#calls.get(result.toolCallId);
    if (!call) throw new Error(`Tool result has no matching call: ${result.toolCallId}`);
    return this.push({ kind: "tool_result", result, ...(call.command ? { command: call.command } : {}) });
  }

  reconcile(previous: WorkspaceSnapshot, current: WorkspaceSnapshot): LedgerEvent[] {
    return diffSnapshots(previous, current).map((change) =>
      this.push({ kind: "file_change", path: change.path, change: change.change }),
    );
  }

  recordApproval(approvalId: string): LedgerEvent {
    return this.push({ kind: "user_approval", approvalId });
  }

  commandSucceeded(query: CommandEvidenceQuery): { matched: boolean; evidenceRefs: string[] } {
    const lastRelevantChange = query.afterLastRelevantChange
      ? this.#events.reduce(
          (latest, event) =>
            event.kind === "file_change" &&
            (!query.relevantPaths || query.relevantPaths.has(event.path))
              ? Math.max(latest, event.seq)
              : latest,
          0,
        )
      : 0;

    for (let index = this.#events.length - 1; index >= 0; index -= 1) {
      const event = this.#events[index]!;
      if (event.seq <= lastRelevantChange) break;
      if (
        event.kind === "tool_result" &&
        !event.result.isError &&
        event.result.exitCode === 0 &&
        event.command &&
        commandsEqual(event.command, query.command)
      ) {
        return { matched: true, evidenceRefs: [event.ref] };
      }
    }
    return { matched: false, evidenceRefs: [] };
  }

  toolSucceeded(toolName: string): { matched: boolean; evidenceRefs: string[] } {
    for (let index = this.#events.length - 1; index >= 0; index -= 1) {
      const event = this.#events[index]!;
      if (event.kind !== "tool_result" || event.result.isError) continue;
      const call = this.#calls.get(event.result.toolCallId);
      if (call?.toolName === toolName) return { matched: true, evidenceRefs: [event.ref] };
    }
    return { matched: false, evidenceRefs: [] };
  }

  hasApproval(approvalId: string): { matched: boolean; evidenceRefs: string[] } {
    for (let index = this.#events.length - 1; index >= 0; index -= 1) {
      const event = this.#events[index]!;
      if (event.kind === "user_approval" && event.approvalId === approvalId) {
        return { matched: true, evidenceRefs: [event.ref] };
      }
    }
    return { matched: false, evidenceRefs: [] };
  }

  private push(
    event: LedgerEventInput,
  ): LedgerEvent {
    const seq = ++this.#sequence;
    const complete = {
      ...event,
      seq,
      timestamp: this.now(),
      ref: `ledger://${this.sessionId}/${event.kind}-${seq}`,
    } as LedgerEvent;
    this.#events.push(complete);
    return complete;
  }
}

type LedgerEventInput = LedgerEvent extends infer Event
  ? Event extends LedgerEvent
    ? Omit<Event, "seq" | "timestamp" | "ref">
    : never
  : never;

function commandsEqual(left: CanonicalCommand, right: CanonicalCommand): boolean {
  return (
    left.executable === right.executable &&
    left.cwd === right.cwd &&
    left.args.length === right.args.length &&
    left.args.every((argument, index) => argument === right.args[index])
  );
}
