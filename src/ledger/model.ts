export interface CanonicalCommand {
  executable: string;
  args: string[];
  cwd: string;
}

export interface CanonicalToolCall {
  id: string;
  toolName: string;
  input: Readonly<Record<string, unknown>>;
  cwd: string;
  command?: CanonicalCommand;
  targetPaths: string[];
}

export interface CanonicalToolResult {
  toolCallId: string;
  isError: boolean;
  exitCode: number | null;
}

export interface WorkspaceFile {
  path: string;
  hash: string;
  size: number;
}

export interface WorkspaceSnapshot {
  capturedAt: string;
  files: ReadonlyMap<string, WorkspaceFile>;
}

export type LedgerEvent =
  | {
      kind: "tool_call";
      seq: number;
      timestamp: string;
      ref: string;
      call: CanonicalToolCall;
    }
  | {
      kind: "tool_result";
      seq: number;
      timestamp: string;
      ref: string;
      result: CanonicalToolResult;
      command?: CanonicalCommand;
    }
  | {
      kind: "file_change";
      seq: number;
      timestamp: string;
      ref: string;
      path: string;
      change: "added" | "modified" | "deleted";
    }
  | {
      kind: "user_approval";
      seq: number;
      timestamp: string;
      ref: string;
      approvalId: string;
    };

export interface CommandEvidenceQuery {
  command: CanonicalCommand;
  relevantPaths?: ReadonlySet<string>;
  afterLastRelevantChange?: boolean;
}
