export type ProviderFacade = "e2b" | "daytona";
export type FacadeOperation = "destroy" | "run";
export type FacadeProtocol = "json";

export interface CapabilityRoute {
  readonly method: "POST" | "DELETE";
  readonly path: string;
  readonly operation: FacadeOperation;
  readonly protocol: FacadeProtocol;
}

export interface ProviderCapability {
  readonly provider: ProviderFacade;
  readonly routes: readonly CapabilityRoute[];
}

export const PROVIDER_CAPABILITIES = {
  e2b: {
    provider: "e2b",
    routes: [
      { method: "DELETE", path: "/sandboxes/:sandboxId", operation: "destroy", protocol: "json" },
    ],
  },
  daytona: {
    provider: "daytona",
    routes: [
      { method: "POST", path: "/toolbox/:sandboxId/process/execute", operation: "run", protocol: "json" },
    ],
  },
} as const satisfies Record<ProviderFacade, ProviderCapability>;

export type ProviderCapabilitySchema = typeof PROVIDER_CAPABILITIES;
export type ProviderRoute<P extends ProviderFacade> = ProviderCapabilitySchema[P]["routes"][number];
export type ProviderRouteForOperation<
  P extends ProviderFacade,
  O extends FacadeOperation,
> = Extract<ProviderRoute<P>, { operation: O }>;
