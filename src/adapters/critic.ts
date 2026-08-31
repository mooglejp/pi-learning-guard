import type { Incident } from "../incidents/model.js";

export interface CriticInput {
  incident: Incident;
  evidenceExcerpts: string[];
  repositoryMetadata: {
    commands: string[];
    paths: string[];
  };
  allowedTemplates: string[];
  reflectionSchema: unknown;
  prompt: string;
}

export interface CriticAdapter {
  readonly provider: string;
  readonly model: string;
  generate(input: CriticInput, signal?: AbortSignal): Promise<string | unknown>;
}

export class DisabledCriticAdapter implements CriticAdapter {
  readonly provider = "disabled";
  readonly model = "disabled";

  async generate(_input: CriticInput): Promise<never> {
    throw new Error("Critic is disabled; configure a trusted CriticAdapter or import a reflection JSON document");
  }
}

export class FunctionCriticAdapter implements CriticAdapter {
  constructor(
    readonly provider: string,
    readonly model: string,
    private readonly implementation: CriticAdapter["generate"],
  ) {}

  generate(input: CriticInput, signal?: AbortSignal): Promise<string | unknown> {
    return this.implementation(input, signal);
  }
}
