import { readFile } from "node:fs/promises";
import { join } from "node:path";

import Ajv2020Module, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";

const SCHEMA_NAMES = ["incident", "reflection", "rule", "config", "observation", "transition"] as const;
export type SchemaName = (typeof SCHEMA_NAMES)[number];

export interface SchemaRegistry {
  validate(name: SchemaName, value: unknown): { valid: boolean; errors: ErrorObject[] };
  assert<T>(name: SchemaName, value: unknown): T;
}

const registryCache = new Map<string, Promise<SchemaRegistry>>();

export async function createSchemaRegistry(schemaDirectory: string): Promise<SchemaRegistry> {
  const cached = registryCache.get(schemaDirectory);
  if (cached) return cached;
  const loading = loadSchemaRegistry(schemaDirectory);
  registryCache.set(schemaDirectory, loading);
  try {
    return await loading;
  } catch (error) {
    registryCache.delete(schemaDirectory);
    throw error;
  }
}

async function loadSchemaRegistry(schemaDirectory: string): Promise<SchemaRegistry> {
  const Ajv2020 = Ajv2020Module.default;
  const addFormats = addFormatsModule.default;
  const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
  addFormats(ajv);
  const validators = new Map<SchemaName, ValidateFunction>();
  for (const name of SCHEMA_NAMES) {
    const source = await readFile(join(schemaDirectory, `${name}.schema.json`), "utf8");
    validators.set(name, ajv.compile(JSON.parse(source)));
  }
  const validate = (name: SchemaName, value: unknown): { valid: boolean; errors: ErrorObject[] } => {
    const validator = validators.get(name)!;
    const valid = validator(value);
    return { valid, errors: [...(validator.errors ?? [])] };
  };
  return {
    validate,
    assert<T>(name: SchemaName, value: unknown): T {
      const result = validate(name, value);
      if (!result.valid) {
        const detail = result.errors
          .map((error) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`)
          .join("; ");
        throw new Error(`${name} schema validation failed: ${detail}`);
      }
      return value as T;
    },
  };
}
