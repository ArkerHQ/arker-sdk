import { isShellEnvironmentName } from "../compat/common.js";
import type { ProviderFacade } from "./capabilities.js";

type JsonObject = Record<string, unknown>;

export class FacadeInputError extends Error {}

function isRecord(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new FacadeInputError("Environment field must be a JSON object");
  const candidate = value;
  if (!Object.values(candidate).every((entry) => typeof entry === "string")) {
    throw new FacadeInputError("Environment values must be strings");
  }
  const invalidName = Object.keys(candidate).find((name) => !isShellEnvironmentName(name));
  if (invalidName !== undefined) {
    throw new FacadeInputError(`Invalid environment variable name: ${invalidName}`);
  }
  return candidate as Record<string, string>;
}

function number(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new FacadeInputError("Numeric fields must be finite non-negative numbers");
  }
  return value;
}

function milliseconds(value: unknown, defaultSeconds: number): number {
  const parsed = number(value);
  const result = (parsed ?? defaultSeconds) * 1_000;
  if (!Number.isSafeInteger(result)) {
    throw new FacadeInputError("Timeout cannot be represented safely in milliseconds");
  }
  return result;
}

export function commandOptions(provider: ProviderFacade, input: unknown): {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeout?: number;
} {
  const body = requestBody(input);
  if (provider === "daytona") {
    assertKeys(body, ["command", "cwd", "envs", "timeout"], "Daytona command");
    return compact({
      command: requiredString(body.command, "command"),
      cwd: optionalString(body.cwd, "cwd"),
      env: stringRecord(body.envs),
      timeout: milliseconds(body.timeout, 10),
    });
  }
  throw new FacadeInputError(`${provider} command translation is not implemented`);
}

export function destroyResponse(provider: ProviderFacade): undefined {
  if (provider === "e2b") return undefined;
  throw new FacadeInputError(`${provider} destroy translation is not implemented`);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw new FacadeInputError(`${field} must be a non-empty string`);
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new FacadeInputError(`${field} must be a string`);
  return value;
}

function requestBody(value: unknown): JsonObject {
  if (!isRecord(value)) throw new FacadeInputError("Request body must be a JSON object");
  return value;
}

function assertKeys(value: JsonObject, allowed: readonly string[], context: string): void {
  const supported = new Set(allowed);
  const unknown = Object.keys(value).filter((key) => !supported.has(key));
  if (unknown.length > 0) throw new FacadeInputError(`${context} fields are unsupported: ${unknown.join(", ")}`);
}

function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}
