import { isDeepStrictEqual } from "node:util";

import { minimatch } from "minimatch";

import type { OperatorName } from "./types.js";

const GLOB_OPTIONS = {
  dot: true,
  nocase: process.platform === "win32",
  windowsPathsNoEscape: true,
  nonegate: true,
  nocomment: true,
} as const;

export function evaluateOperator(operator: OperatorName, fact: unknown, expected: unknown): boolean {
  switch (operator) {
    case "equals":
      return isDeepStrictEqual(fact, expected);
    case "not_equals":
      return !isDeepStrictEqual(fact, expected);
    case "in":
      return Array.isArray(expected) && expected.some((value) => isDeepStrictEqual(fact, value));
    case "exists":
      if (fact instanceof Set) return typeof expected === "string" && fact.has(expected);
      return fact !== undefined && fact !== null;
    case "starts_with_path":
      return asStrings(fact).some((path) => path === expected || path.startsWith(`${String(expected).replace(/\/$/u, "")}/`));
    case "any_glob":
      return matchMatrix(fact, expected).some(Boolean);
    case "all_glob": {
      const values = asStrings(fact);
      const patterns = asStrings(expected);
      return values.length > 0 && patterns.every((pattern) => values.some((value) => minimatch(value, pattern, GLOB_OPTIONS)));
    }
    case "none_glob":
      return !matchMatrix(fact, expected).some(Boolean);
  }
}

function matchMatrix(fact: unknown, expected: unknown): boolean[] {
  const values = asStrings(fact);
  const patterns = asStrings(expected);
  return values.flatMap((value) => patterns.map((pattern) => minimatch(value, pattern, GLOB_OPTIONS)));
}

function asStrings(value: unknown): string[] {
  if (value instanceof Set) return [...value].filter((item): item is string => typeof item === "string");
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return typeof value === "string" ? [value] : [];
}
