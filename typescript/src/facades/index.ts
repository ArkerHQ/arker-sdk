import { compute } from "computesdk";

import { createArkerComputeProvider, type ArkerComputeProviderConfig } from "../compat/arker-provider.js";
import { createFacadeHandler } from "./handler.js";
import { listenFacade } from "./server.js";
import type { FacadeAuthorization, FacadeOptions, FacadeServer } from "./types.js";

export { PROVIDER_CAPABILITIES } from "./capabilities.js";
export type {
  CapabilityRoute,
  FacadeOperation,
  FacadeProtocol,
  ProviderCapability,
  ProviderCapabilitySchema,
  ProviderFacade,
  ProviderRoute,
  ProviderRouteForOperation,
} from "./capabilities.js";
export { createFacadeHandler } from "./handler.js";
export { listenFacade } from "./server.js";
export type {
  AuthorizationContext,
  FacadeAuthorization,
  FacadeOptions,
  FacadeServer,
  ListenFacadeOptions,
  SandboxManager,
} from "./types.js";

export function createArkerFacadeHandler(options: {
  provider: FacadeOptions["provider"];
  arker?: ArkerComputeProviderConfig;
  authorization?: FacadeAuthorization;
}): ReturnType<typeof createFacadeHandler> {
  return createFacadeHandler(arkerFacadeOptions(options));
}

export function listenArkerFacade(options: {
  provider: FacadeOptions["provider"];
  arker?: ArkerComputeProviderConfig;
  authorization?: FacadeAuthorization;
  hostname?: string;
  port?: number;
}): Promise<FacadeServer> {
  return listenFacade({ ...arkerFacadeOptions(options), hostname: options.hostname, port: options.port });
}

function arkerFacadeOptions(options: {
  provider: FacadeOptions["provider"];
  arker?: ArkerComputeProviderConfig;
  authorization?: FacadeAuthorization;
}): FacadeOptions {
  const sdk = compute({ provider: createArkerComputeProvider(options.arker) });
  return {
    provider: options.provider,
    manager: sdk.sandbox,
    authorization: options.authorization,
  };
}
