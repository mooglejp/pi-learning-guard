import { homedir } from "node:os";

export interface RedactionResult {
  value: string;
  applied: boolean;
  patterns: string[];
}

const BUILT_INS: Array<{ name: string; expression: RegExp }> = [
  { name: "bearer_token", expression: /\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu },
  {
    name: "secret_assignment",
    expression: /\b(api[_-]?key|token|password|secret)\b\s*[:=]\s*([^\s,;]+)/giu,
  },
  { name: "private_key", expression: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu },
];

export function redactText(
  input: string,
  options: { homePath?: string; redactHome?: boolean; secretPatterns?: readonly string[] } = {},
): RedactionResult {
  let value = input.replace(/\r\n?/g, "\n");
  const patterns: string[] = [];
  for (const builtIn of BUILT_INS) {
    const next = value.replace(builtIn.expression, (_match, label: string | undefined) =>
      builtIn.name === "secret_assignment" ? `${label ?? "secret"}=[REDACTED]` : "[REDACTED]"
    );
    if (next !== value) patterns.push(builtIn.name);
    value = next;
  }
  for (const source of options.secretPatterns ?? []) {
    const expression = safeRegExp(source);
    const next = value.replace(expression, "[REDACTED]");
    if (next !== value) patterns.push(`configured:${source}`);
    value = next;
  }
  if (options.redactHome !== false) {
    const home = options.homePath ?? homedir();
    if (home && value.includes(home)) {
      value = value.split(home).join("<HOME>");
      patterns.push("absolute_home_path");
    }
  }
  return { value, applied: patterns.length > 0, patterns: [...new Set(patterns)] };
}

function safeRegExp(source: string): RegExp {
  let flags = "gu";
  let pattern = source;
  if (pattern.startsWith("(?i)")) {
    pattern = pattern.slice(4);
    flags = "giu";
  }
  if (pattern.length > 500) throw new Error("Redaction pattern exceeds 500 characters");
  return new RegExp(pattern, flags);
}
