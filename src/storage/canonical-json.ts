import { createHash } from "node:crypto";

export function canonicalize(value: unknown): string {
  return JSON.stringify(normalize(value));
}

export function contentHash(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalize(value), "utf8").digest("hex")}`;
}

function normalize(value: unknown, ancestors = new Set<object>()): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return value.replace(/\r\n?/g, "\n");
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Canonical JSON rejects non-finite numbers");
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    rejectCycle(value, ancestors);
    const next = new Set(ancestors).add(value);
    return value.map((item) => normalize(item, next));
  }
  if (typeof value === "object") {
    rejectCycle(value, ancestors);
    const next = new Set(ancestors).add(value);
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        throw new TypeError(`Canonical JSON rejects unsafe key: ${key}`);
      }
      const child = (value as Record<string, unknown>)[key];
      if (child === undefined || typeof child === "function" || typeof child === "symbol") {
        throw new TypeError(`Canonical JSON rejects unsupported value at key: ${key}`);
      }
      result[key] = normalize(child, next);
    }
    return result;
  }
  throw new TypeError(`Canonical JSON rejects ${typeof value}`);
}

function rejectCycle(value: object, ancestors: ReadonlySet<object>): void {
  if (ancestors.has(value)) throw new TypeError("Canonical JSON rejects cyclic values");
}
