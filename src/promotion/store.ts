import { lstat, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { stringify } from "yaml";

import { appendJsonl } from "../storage/jsonl.js";
import { atomicWriteFile } from "../storage/atomic-file.js";
import { contentHash } from "../storage/canonical-json.js";
import { uuidV7 } from "../storage/id.js";
import { withFileLock } from "../storage/lock.js";
import type { LearningPaths } from "../storage/paths.js";
import { compileRuleFile, compileRuleYaml } from "../verifier/compiler.js";
import type { CompiledRule, RuleState, VerifierRule } from "../verifier/types.js";
import { evaluatePromotionReadiness, type PromotionContext, type PromotionStatistics } from "./policy.js";
import { assertTransition } from "./state-machine.js";

export interface RuleTransitionRequest {
  id: string;
  to: RuleState;
  expectedRevision: number;
  reason: string;
  actor: string;
  statistics?: PromotionStatistics;
  promotionContext?: PromotionContext;
  cliVersion?: string;
  explicitlyApproved?: boolean;
}

export class RuleStore {
  constructor(
    private readonly paths: LearningPaths,
    private readonly schemaDirectory: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async list(): Promise<CompiledRule[]> {
    return this.loadAll(true);
  }

  private async loadAll(verifyIntegrity: boolean): Promise<CompiledRule[]> {
    const names = await readdir(this.paths.rules).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const rules = await Promise.all(
      names.filter((name) => name.endsWith(".yaml") || name.endsWith(".yml"))
        .sort()
        .map(async (name) => {
          const path = join(this.paths.rules, name);
          await assertTrustedRuleFile(path);
          const compiled = await compileRuleFile(path, this.schemaDirectory, { allowGlobal: true });
          const expected = `${compiled.rule.id}.r${compiled.rule.revision}.yaml`;
          if (name !== expected) throw new Error(`Rule filename must be ${expected}, received ${name}`);
          return compiled;
        }),
    );
    assertUniqueRules(rules);
    if (verifyIntegrity) await this.verifyActiveIntegrity(rules);
    return rules;
  }

  async get(id: string): Promise<CompiledRule> {
    const matches = (await this.list()).filter(({ rule }) => rule.id === id);
    if (matches.length === 0) throw new Error(`Rule not found: ${id}`);
    return matches.sort((left, right) => right.rule.revision - left.rule.revision)[0]!;
  }

  private async getRevision(id: string, revision: number): Promise<CompiledRule> {
    const rules = await this.list();
    const exact = rules.find(({ rule }) => rule.id === id && rule.revision === revision);
    if (exact) return exact;
    const current = rules.filter(({ rule }) => rule.id === id)
      .sort((left, right) => right.rule.revision - left.rule.revision)[0];
    if (!current) throw new Error(`Rule not found: ${id}`);
    throw new Error(`Revision conflict for ${id}: expected ${revision}, current ${current.rule.revision}`);
  }

  async loadLatestTrustedActiveSnapshot(): Promise<CompiledRule[]> {
    const names = await readdir(this.paths.snapshots).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const snapshots = await Promise.all(
      names.filter((name) => name.startsWith("active-rules.") && name.endsWith(".json"))
        .map(async (name) => ({ name, modified: (await stat(join(this.paths.snapshots, name))).mtimeMs })),
    );
    snapshots.sort((left, right) => right.modified - left.modified);
    const failures: string[] = [];
    for (const { name } of snapshots) {
      try {
        const snapshot = JSON.parse(await readFile(join(this.paths.snapshots, name), "utf8")) as ActiveSnapshot;
        if (snapshot.schema_version !== 1 || snapshot.content_hash !== contentHash(snapshot.rules)) {
          throw new Error("snapshot hash mismatch");
        }
        if (name !== `active-rules.${snapshot.content_hash.slice("sha256:".length)}.json`) {
          throw new Error("snapshot filename hash mismatch");
        }
        const compiled = await Promise.all(snapshot.rules.map(async (entry) => {
          const rule = await compileRuleYaml(
            stringify(entry.rule, { aliasDuplicateObjects: false, lineWidth: 0 }),
            this.schemaDirectory,
            { allowGlobal: true },
          );
          if (rule.rule.state !== "active" || rule.contentHash !== entry.content_hash) {
            throw new Error(`invalid active entry ${rule.rule.id}@${rule.rule.revision}`);
          }
          return rule;
        }));
        assertUniqueRules(compiled);
        return compiled;
      } catch (error) {
        failures.push(`${name}: ${String(error)}`);
      }
    }
    if (failures.length > 0) throw new Error(`No valid active snapshot: ${failures.join("; ")}`);
    return [];
  }

  async transition(request: RuleTransitionRequest): Promise<CompiledRule> {
    return withFileLock(join(this.paths.locks, "rule-transition.lock"), async () => {
      let current: CompiledRule;
      try {
        current = await this.getRevision(request.id, request.expectedRevision);
      } catch (error) {
        if (request.to !== "suspended") throw error;
        const trusted = (await this.loadLatestTrustedActiveSnapshot())
          .filter(({ rule }) => rule.id === request.id && rule.revision === request.expectedRevision)
          .sort((left, right) => right.rule.revision - left.rule.revision)[0];
        if (!trusted) throw error;
        current = trusted;
      }
      assertTransition(current.rule.state, request.to);
      if (request.to === "active" && current.rule.state === "shadow") {
        this.assertPromotionReady(current.rule, request);
      }
      if (request.to === "active" && current.rule.state === "suspended" && !request.explicitlyApproved) {
        throw new Error("Resuming a suspended rule to active requires explicit approval");
      }

      const next = structuredClone(current.rule) as VerifierRule;
      next.state = request.to;
      if (current.rule.state === "suspended" && request.to === "shadow") {
        next.revision = current.rule.revision + 1;
      }
      const path = join(this.paths.rules, `${next.id}.r${next.revision}.yaml`);
      await mkdir(this.paths.rules, { recursive: true });
      await atomicWriteFile(path, stringify(next, { aliasDuplicateObjects: false, lineWidth: 0 }));
      const compiled = await compileRuleFile(path, this.schemaDirectory, { allowGlobal: true });
      await this.appendTransition(current.rule.state, compiled, request);
      if (request.to === "active") {
        await this.retireSupersededActive(compiled, request);
      }
      if (request.to === "active" || current.rule.state === "active") {
        await this.writeActiveSnapshot(await this.loadAll(false));
      }
      return compiled;
    });
  }

  private assertPromotionReady(rule: VerifierRule, request: RuleTransitionRequest): void {
    if (!request.statistics || !request.promotionContext) throw new Error("Promotion evidence is required");
    const readiness = evaluatePromotionReadiness(rule, request.statistics, request.promotionContext);
    if (!readiness.ready) throw new Error(`Promotion policy not satisfied: ${readiness.reasons.join("; ")}`);
  }

  private async appendTransition(
    from: RuleState,
    compiled: CompiledRule,
    request: RuleTransitionRequest,
  ): Promise<void> {
    const timestamp = this.now();
    const record = {
      schema_version: 1,
      id: uuidV7(timestamp.getTime()),
      timestamp: timestamp.toISOString(),
      rule_id: compiled.rule.id,
      revision: compiled.rule.revision,
      from,
      to: compiled.rule.state,
      reason: request.reason,
      actor: request.actor,
      content_hash: compiled.contentHash,
      ...(request.to === "active" && request.statistics
        ? { statistics_snapshot: request.statistics }
        : {}),
      ...(request.to === "active" && request.statistics?.humanApproved
        ? {
            approval: {
              approved_by: request.actor,
              cli_version: request.cliVersion ?? "unknown",
              statistics_hash: contentHash(request.statistics),
            },
          }
        : request.to === "active" && request.statistics
          ? {
              automation: {
                controller: request.actor,
                cli_version: request.cliVersion ?? "unknown",
                statistics_hash: contentHash(request.statistics),
              },
            }
        : {}),
    };
    const month = timestamp.toISOString().slice(0, 7);
    await appendJsonl(join(this.paths.transitions, `${month}.jsonl`), record);
  }

  private async writeActiveSnapshot(rules: CompiledRule[]): Promise<void> {
    const active = rules
      .filter(({ rule }) => rule.state === "active")
      .map(({ rule, contentHash: hash }) => ({ rule, content_hash: hash }));
    const hash = contentHash(active);
    await atomicWriteFile(
      join(this.paths.snapshots, `active-rules.${hash.slice("sha256:".length)}.json`),
      `${JSON.stringify({ schema_version: 1, created_at: this.now().toISOString(), content_hash: hash, rules: active }, null, 2)}\n`,
    );
  }

  private async retireSupersededActive(
    promoted: CompiledRule,
    request: RuleTransitionRequest,
  ): Promise<void> {
    const superseded = (await this.loadAll(false)).filter(
      ({ rule }) =>
        rule.id === promoted.rule.id &&
        rule.revision !== promoted.rule.revision &&
        rule.state === "active",
    );
    for (const previous of superseded) {
      const retired = structuredClone(previous.rule) as VerifierRule;
      retired.state = "retired";
      const path = join(this.paths.rules, `${retired.id}.r${retired.revision}.yaml`);
      await atomicWriteFile(path, stringify(retired, { aliasDuplicateObjects: false, lineWidth: 0 }));
      const compiled = await compileRuleFile(path, this.schemaDirectory, { allowGlobal: true });
      await this.appendTransition("active", compiled, {
        ...request,
        to: "retired",
        expectedRevision: retired.revision,
        reason: `Superseded by ${promoted.rule.id}@${promoted.rule.revision}`,
      });
    }
  }

  private async verifyActiveIntegrity(rules: CompiledRule[]): Promise<void> {
    const names = await readdir(this.paths.snapshots).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const snapshots = await Promise.all(
      names.filter((name) => name.startsWith("active-rules.") && name.endsWith(".json"))
        .map(async (name) => ({ name, modified: (await stat(join(this.paths.snapshots, name))).mtimeMs })),
    );
    if (snapshots.length === 0) {
      if (rules.some(({ rule }) => rule.state === "active")) {
        throw new Error("Active rules exist without a trusted promotion snapshot");
      }
      return;
    }
    snapshots.sort((left, right) => right.modified - left.modified);
    const snapshot = JSON.parse(
      await readFile(join(this.paths.snapshots, snapshots[0]!.name), "utf8"),
    ) as ActiveSnapshot;
    if (snapshot.content_hash !== contentHash(snapshot.rules)) throw new Error("Active snapshot hash mismatch");
    if (snapshots[0]!.name !== `active-rules.${snapshot.content_hash.slice("sha256:".length)}.json`) {
      throw new Error("Active snapshot filename hash mismatch");
    }
    for (const active of rules.filter(({ rule }) => rule.state === "active")) {
      const trusted = snapshot.rules.find(
        ({ rule }) => rule.id === active.rule.id && rule.revision === active.rule.revision,
      );
      if (!trusted || trusted.content_hash !== active.contentHash) {
        throw new Error(`Active rule integrity check failed: ${active.rule.id}@${active.rule.revision}`);
      }
    }
  }
}

async function assertTrustedRuleFile(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`Rule source must be a regular file: ${path}`);
  if (process.platform !== "win32") {
    if ((metadata.mode & 0o022) !== 0) throw new Error(`Rule source is group/world writable: ${path}`);
    const uid = process.getuid?.();
    if (uid !== undefined && metadata.uid !== uid) throw new Error(`Rule source owner is not the current user: ${path}`);
  }
}

interface ActiveSnapshot {
  schema_version: 1;
  created_at: string;
  content_hash: string;
  rules: Array<{ rule: VerifierRule; content_hash: string }>;
}

function assertUniqueRules(rules: readonly CompiledRule[]): void {
  const seen = new Set<string>();
  for (const { rule } of rules) {
    const key = `${rule.scope.kind}:${rule.id}:${rule.revision}`;
    if (seen.has(key)) throw new Error(`Duplicate rule identity: ${key}`);
    seen.add(key);
  }
}
