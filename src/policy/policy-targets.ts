import { policyRelevantContent } from "./shell-policy-core";
import type { SomaPolicyAction, SomaPolicyBatchTarget } from "./types";

export type SomaToolPolicyAction = SomaPolicyAction | "read";

export interface SomaPolicyTargetConfig {
  somaHome: string;
  policyMarkers: readonly string[];
  inboundSecurity?: {
    untrustedRoots?: readonly string[];
  };
}

export interface SomaToolPolicyExtractionOptions {
  maxTargets?: number;
}

export interface SomaToolPolicyTargetInput {
  action: SomaToolPolicyAction;
  destinations: readonly string[];
  sourcePath?: string;
  content?: string;
}

export interface SomaToolPolicyExtraction {
  action: SomaToolPolicyAction;
  targets: SomaPolicyBatchTarget[];
  blockReason?: string;
}

export interface SomaPolicyToolInvocation {
  toolName: string;
  rawToolInput: unknown;
  toolInput: Record<string, unknown>;
  cwd: string;
  filePath: string;
  sourcePath?: string;
  command: string;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function toolText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

export function extractWritePolicyTargets(config: SomaPolicyTargetConfig, context: SomaPolicyToolInvocation): SomaPolicyBatchTarget[] {
  return [{ filePath: context.filePath, sourcePath: context.sourcePath, content: policyRelevantContent(config, toolText(context.toolInput.content)) }];
}

export function extractEditPolicyTargets(config: SomaPolicyTargetConfig, context: SomaPolicyToolInvocation): SomaPolicyBatchTarget[] {
  const content = stringValue(context.toolInput.new_string) ?? stringValue(context.toolInput.newString) ?? "";
  return [{ filePath: context.filePath, sourcePath: context.sourcePath, content: policyRelevantContent(config, content) }];
}

export function extractMultiEditPolicyTargets(config: SomaPolicyTargetConfig, context: SomaPolicyToolInvocation): SomaPolicyBatchTarget[] {
  const edits = Array.isArray(context.toolInput.edits) ? context.toolInput.edits : [];
  return edits.map((edit) => {
    const entry = edit && typeof edit === "object" ? edit as Record<string, unknown> : {};
    return {
      filePath: context.filePath,
      sourcePath: context.sourcePath,
      content: policyRelevantContent(config, stringValue(entry.new_string) ?? stringValue(entry.newString) ?? ""),
    };
  });
}

export function somaPolicyActionForToolAction(action: SomaToolPolicyAction): SomaPolicyAction {
  return action === "read" ? "modify" : action;
}

export function extractToolCallPolicyTargets(input: SomaToolPolicyTargetInput, options: SomaToolPolicyExtractionOptions = {}): SomaToolPolicyExtraction {
  const destinations = Array.from(new Set(input.destinations));
  const maxTargets = options.maxTargets ?? Number.POSITIVE_INFINITY;
  if (destinations.length > maxTargets) {
    return {
      action: input.action,
      targets: [],
      blockReason: `Soma policy blocked tool_call with ${destinations.length} destinations; maximum is ${maxTargets}.`,
    };
  }

  if (destinations.length === 0) {
    return {
      action: input.action,
      targets: [],
      blockReason: input.action === "read" ? undefined : "Soma policy blocked mutating tool_call without a parseable destination.",
    };
  }

  return {
    action: input.action,
    targets: destinations.map((destination) => ({
      filePath: destination,
      sourcePath: input.sourcePath,
      content: input.content,
    })),
  };
}
