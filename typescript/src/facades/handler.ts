import type { SandboxInterface } from "computesdk";

import {
  PROVIDER_CAPABILITIES,
  type CapabilityRoute,
  type FacadeOperation,
  type ProviderCapability,
} from "./capabilities.js";
import type { AuthorizationContext, FacadeOptions } from "./types.js";
import { FacadeInputError, commandOptions, destroyResponse } from "./wire.js";

interface RouteMatch {
  readonly route: CapabilityRoute;
  readonly sandboxId?: string;
}

const jsonHeaders = { "content-type": "application/json" };
const providerFailureMessage = "The provider operation failed";

export function createFacadeHandler(options: FacadeOptions): (request: Request) => Promise<Response> {
  const capability = PROVIDER_CAPABILITIES[options.provider] as ProviderCapability;

  return async (request) => {
    try {
      const match = matchRoute(capability, request);
      if (!match) return json({ error: "not_found", message: "Unsupported provider route" }, 404);
      if (!await authorize(options, match.route.operation, resolveSandboxId(match, request), request)) {
        return authorizationDenied(options.authorization === undefined);
      }
      if (match.route.support === "unsupported") return unsupportedResponse(options.provider, match.route);

      const queryFields = [...new URL(request.url).searchParams.keys()];
      if (queryFields.length > 0) {
        return json({
          error: "invalid_request",
          message: `Query fields are unsupported: ${[...new Set(queryFields)].join(", ")}`,
        }, 400);
      }
      return await dispatchJson(options, match, request);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof FacadeInputError) {
        return json({ error: "invalid_request", message }, 400);
      }
      return json({ error: "provider_error", message: providerFailureMessage }, providerErrorStatus(error));
    }
  };
}

async function dispatchJson(options: FacadeOptions, match: RouteMatch, request: Request): Promise<Response> {
  const { manager, provider } = options;
  switch (match.route.operation) {
    case "create":
    case "list":
    case "inspect":
      return unsupportedResponse(provider, match.route);
    case "destroy": {
      const sandbox = await findSandbox(options, match, request);
      if (!sandbox) return notFound(resolveSandboxId(match, request));
      await manager.destroy(sandbox.sandboxId);
      const body = destroyResponse(provider);
      return body === undefined ? new Response(null, { status: 204 }) : json(body);
    }
    case "run": {
      const command = commandOptions(provider, await requestJson(request));
      const sandbox = await findSandbox(options, match, request);
      if (!sandbox) return notFound(resolveSandboxId(match, request));
      return runResponse(provider, sandbox, command);
    }
    case "pty":
      return unsupportedResponse(provider, match.route);
  }
}

async function authorize(
  options: FacadeOptions,
  operation: FacadeOperation,
  sandboxId: string | undefined,
  request: Request,
): Promise<boolean> {
  const authorization = options.authorization;
  if (!authorization) return false;
  if ("authorize" in authorization) {
    if (typeof authorization.authorize !== "function") return false;
    const context: AuthorizationContext = {
      provider: options.provider,
      operation,
      sandboxId,
      request: request.clone(),
    };
    return await authorization.authorize(context) === true;
  }
  return "trusted" in authorization && authorization.trusted === true;
}

function authorizationDenied(missing: boolean): Response {
  return json({
    error: missing ? "authorization_required" : "forbidden",
    message: missing
      ? "A facade authorization policy or explicit trusted boundary is required"
      : "The facade authorization policy denied this request",
  }, 403);
}

function unsupportedResponse(provider: string, route: CapabilityRoute): Response {
  const surface = route.protocol === "websocket"
    ? "PTY translation"
    : route.protocol === "grpc" || route.protocol === "connect"
      ? "streaming RPC translation"
      : `${route.operation} translation`;
  return json({ error: "not_implemented", message: `${provider} ${surface} is not implemented` }, 501);
}

function providerErrorStatus(error: unknown): number {
  if (error !== null && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" && status >= 400 && status <= 599) return status;
  }
  return 502;
}

async function runResponse(
  provider: "e2b" | "modal" | "daytona" | "blaxel",
  sandbox: SandboxInterface,
  command: ReturnType<typeof commandOptions>,
): Promise<Response> {
  if (provider !== "daytona") throw new FacadeInputError(`${provider} command translation is not implemented`);
  const result = await sandbox.runCommand(command.command, {
    ...(command.cwd ? { cwd: command.cwd } : {}),
    ...(command.env ? { env: command.env } : {}),
    ...(command.timeout !== undefined ? { timeout: command.timeout } : {}),
  });
  return json({ exitCode: result.exitCode, result: result.stdout });
}

async function findSandbox(
  options: FacadeOptions,
  match: RouteMatch,
  request: Request,
): Promise<SandboxInterface | null> {
  const requestedId = resolveSandboxId(match, request);
  if (!requestedId) return null;
  const sandbox = await options.manager.getById(requestedId);
  if (!sandbox) return null;
  if (sandbox.sandboxId !== requestedId) {
    throw new Error("ComputeSDK returned a sandbox with a different identity");
  }
  return sandbox;
}

function resolveSandboxId(match: RouteMatch, request: Request): string | undefined {
  if (match.sandboxId) return match.sandboxId;
  const header = match.route.sandboxIdHeader;
  return header ? request.headers.get(header) ?? undefined : undefined;
}

function matchRoute(capability: ProviderCapability, request: Request): RouteMatch | undefined {
  const pathname = new URL(request.url).pathname;
  for (const route of capability.routes) {
    if (request.method !== route.method) continue;
    const { names, pattern } = routePattern(route.path);
    const matched = new RegExp(`^${pattern}$`).exec(pathname);
    if (!matched) continue;
    const values = Object.fromEntries(names.map((name, index) => [name, decodePathSegment(matched[index + 1]!)]));
    return { route, sandboxId: values.sandboxId };
  }
  return undefined;
}

function decodePathSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new FacadeInputError("Malformed path encoding");
  }
}

function routePattern(path: string): { names: string[]; pattern: string } {
  const names: string[] = [];
  let cursor = 0;
  let pattern = "";
  for (const parameter of path.matchAll(/:([^/]+)/g)) {
    const index = parameter.index!;
    pattern += escapeRegExp(path.slice(cursor, index));
    pattern += "([^/]+)";
    names.push(parameter[1]!);
    cursor = index + parameter[0].length;
  }
  return { names, pattern: pattern + escapeRegExp(path.slice(cursor)) };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function requestJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length === 0) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new FacadeInputError("Request body must contain valid JSON");
  }
}

function notFound(sandboxId?: string): Response {
  return json({ error: "not_found", message: `Sandbox ${sandboxId ?? "(missing id)"} not found` }, 404);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: jsonHeaders });
}
