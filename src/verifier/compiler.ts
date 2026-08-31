import { readFile } from "node:fs/promises";

import { parseDocument } from "yaml";

import { createSchemaRegistry } from "../schemas/validator.js";
import { contentHash } from "../storage/canonical-json.js";
import type {
  CompiledRule,
  FactName,
  OperatorName,
  RuleCondition,
  RuleRequirement,
  VerifierRule,
} from "./types.js";

const OPERATORS_BY_FACT: Record<FactName, ReadonlySet<OperatorName>> = {
  changed_files: new Set(["any_glob", "all_glob", "none_glob", "exists", "starts_with_path"]),
  tool_name: new Set(["equals", "not_equals", "in"]),
  command: new Set(["equals", "not_equals"]),
  working_tree_dirty: new Set(["equals", "not_equals"]),
  file_exists: new Set(["exists"]),
  tool_result_error: new Set(["equals", "not_equals"]),
  exit_code: new Set(["equals", "not_equals", "in"]),
  session_mode: new Set(["equals", "not_equals", "in"]),
};

export interface CompileRuleOptions {
  allowGlobal?: boolean;
}

export async function compileRuleYaml(
  source: string,
  schemaDirectory: string,
  options: CompileRuleOptions = {},
): Promise<CompiledRule> {
  rejectYamlFeatures(source);
  const document = parseDocument(source, { merge: false, uniqueKeys: true });
  if (document.errors.length > 0) throw new Error(document.errors.map(String).join("; "));
  const value = document.toJS({ maxAliasCount: 0 }) as unknown;
  const schemas = await createSchemaRegistry(schemaDirectory);
  const rule = schemas.assert<VerifierRule>("rule", value);
  validatePolicy(rule, options);
  return deepFreeze({ rule, contentHash: contentHash(rule) });
}

export async function compileRuleFile(
  path: string,
  schemaDirectory: string,
  options?: CompileRuleOptions,
): Promise<CompiledRule> {
  return compileRuleYaml(await readFile(path, "utf8"), schemaDirectory, options);
}

function validatePolicy(rule: VerifierRule, options: CompileRuleOptions): void {
  if (rule.scope.kind === "global" && !options.allowGlobal) {
    throw new Error("Global rules require explicit allowGlobal policy");
  }
  if (rule.safety.may_execute_command || rule.safety.side_effect !== "none" || rule.safety.timeout_ms !== 0) {
    throw new Error("v1 rules must be side-effect free and may not execute commands");
  }
  for (const condition of rule.when.all ?? rule.when.any ?? []) validateCondition(condition);
  for (const requirement of rule.require.all ?? rule.require.any ?? []) validateRequirement(requirement);
  validateConflicts(rule);
  if (rule.on_violation.action === "observe" && rule.state !== "shadow") {
    throw new Error("Observe action is restricted to shadow rules");
  }
}

function validateConflicts(rule: VerifierRule): void {
  if (rule.require.all) {
    const succeeded = new Set(
      rule.require.all.filter(({ evidence }) => evidence === "command_succeeded").map(commandRequirementKey),
    );
    const forbidden = new Set(
      rule.require.all.filter(({ evidence }) => evidence === "command_not_called").map(commandRequirementKey),
    );
    for (const key of succeeded) {
      if (forbidden.has(key)) throw new Error(`Conflicting command requirements: ${key}`);
    }
  }
  const requiresClean = (rule.require.all ?? []).some(({ evidence }) => evidence === "working_tree_clean");
  const requiresDirtyToMatch = (rule.when.all ?? []).some(
    ({ fact, operator, value }) => fact === "working_tree_dirty" && operator === "equals" && value === true,
  );
  if (requiresClean && requiresDirtyToMatch) {
    throw new Error("Rule is unsatisfiable: it matches a dirty tree but requires the same tree to be clean");
  }
}

function commandRequirementKey(requirement: RuleRequirement): string {
  return JSON.stringify([requirement.command?.executable, requirement.command?.args, requirement.cwd ?? "project_root"]);
}

function validateCondition(condition: RuleCondition): void {
  if (!OPERATORS_BY_FACT[condition.fact].has(condition.operator)) {
    throw new Error(`Operator ${condition.operator} is not allowed for fact ${condition.fact}`);
  }
  if (["any_glob", "all_glob", "none_glob"].includes(condition.operator)) {
    if (!Array.isArray(condition.value) || condition.value.length === 0) {
      throw new Error(`${condition.operator} requires a non-empty glob array`);
    }
    for (const pattern of condition.value) validateRelativePattern(pattern);
  }
  if (condition.operator === "starts_with_path") validateRelativePattern(condition.value);
  if (condition.fact === "file_exists") validateRelativePattern(condition.value);
}

function validateRequirement(requirement: RuleRequirement): void {
  if (["command_succeeded", "command_not_called"].includes(requirement.evidence)) {
    if (!requirement.command) throw new Error(`${requirement.evidence} requires command`);
    if (!requirement.command.executable || requirement.command.executable.includes("\0")) {
      throw new Error("Command executable is invalid");
    }
  }
  if (["file_exists", "file_unchanged"].includes(requirement.evidence)) {
    validateRelativePattern(requirement.path);
  }
  if (requirement.evidence === "tool_succeeded" && !requirement.tool_name) {
    throw new Error("tool_succeeded requires tool_name");
  }
  if (requirement.evidence === "user_approved" && !requirement.path) {
    throw new Error("user_approved requires path as approval identifier");
  }
}

function validateRelativePattern(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new Error("Path/glob must be a non-empty string without NUL");
  }
  const normalized = value.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:\//u.test(normalized) || normalized.split("/").includes("..")) {
    throw new Error(`Path/glob escapes project root: ${value}`);
  }
}

function rejectYamlFeatures(source: string): void {
  if (/(^|[\s:[{,])[&*!][A-Za-z0-9_-]+/mu.test(source) || /(^|\s)<<\s*:/mu.test(source)) {
    throw new Error("YAML tags, anchors, aliases, and merge keys are forbidden");
  }
  if (/(^|\s)(?:__proto__|constructor|prototype)\s*:/mu.test(source)) {
    throw new Error("Unsafe object keys are forbidden");
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
