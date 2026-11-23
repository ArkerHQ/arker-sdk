export type ProviderFacade = "e2b" | "modal" | "daytona" | "blaxel";
export type FacadeOperation = "create" | "list" | "inspect" | "destroy" | "run" | "pty";
export type FacadeProtocol = "json" | "ndjson" | "connect" | "grpc" | "websocket";

export interface CapabilityRoute {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly operation: FacadeOperation;
  readonly protocol: FacadeProtocol;
  readonly support: "implemented" | "unsupported";
  readonly sandboxIdHeader?: string;
}

export interface ProviderCapability {
  readonly provider: ProviderFacade;
  readonly routes: readonly CapabilityRoute[];
}

export const PROVIDER_CAPABILITIES = {
  e2b: {
    provider: "e2b",
    routes: [
      { method: "POST", path: "/sandboxes", operation: "create", protocol: "json", support: "unsupported" },
      { method: "GET", path: "/v2/sandboxes", operation: "list", protocol: "json", support: "unsupported" },
      { method: "GET", path: "/sandboxes/:sandboxId", operation: "inspect", protocol: "json", support: "unsupported" },
      { method: "DELETE", path: "/sandboxes/:sandboxId", operation: "destroy", protocol: "json", support: "implemented" },
      { method: "POST", path: "/process.Process/Start", operation: "run", protocol: "connect", support: "unsupported", sandboxIdHeader: "e2b-sandbox-id" },
      { method: "GET", path: "/pty", operation: "pty", protocol: "websocket", support: "unsupported", sandboxIdHeader: "e2b-sandbox-id" },
    ],
  },
  modal: {
    provider: "modal",
    routes: [
      { method: "POST", path: "/modal.client.ModalClient/SandboxCreate", operation: "create", protocol: "grpc", support: "unsupported" },
      { method: "POST", path: "/modal.client.ModalClient/SandboxList", operation: "list", protocol: "grpc", support: "unsupported" },
      { method: "POST", path: "/modal.client.ModalClient/SandboxTerminate", operation: "destroy", protocol: "grpc", support: "unsupported" },
      { method: "POST", path: "/modal.client.ModalClient/ContainerExec", operation: "run", protocol: "grpc", support: "unsupported" },
      { method: "GET", path: "/pty", operation: "pty", protocol: "websocket", support: "unsupported" },
    ],
  },
  daytona: {
    provider: "daytona",
    routes: [
      { method: "POST", path: "/sandbox", operation: "create", protocol: "json", support: "unsupported" },
      { method: "GET", path: "/sandbox", operation: "list", protocol: "json", support: "unsupported" },
      { method: "GET", path: "/sandbox/:sandboxId", operation: "inspect", protocol: "json", support: "unsupported" },
      { method: "DELETE", path: "/sandbox/:sandboxId", operation: "destroy", protocol: "json", support: "unsupported" },
      { method: "POST", path: "/toolbox/:sandboxId/process/execute", operation: "run", protocol: "json", support: "implemented" },
      { method: "GET", path: "/toolbox/:sandboxId/process/pty/create-connect", operation: "pty", protocol: "websocket", support: "unsupported" },
    ],
  },
  blaxel: {
    provider: "blaxel",
    routes: [
      { method: "POST", path: "/sandboxes", operation: "create", protocol: "json", support: "unsupported" },
      { method: "GET", path: "/sandboxes", operation: "list", protocol: "json", support: "unsupported" },
      { method: "GET", path: "/sandboxes/:sandboxId", operation: "inspect", protocol: "json", support: "unsupported" },
      { method: "DELETE", path: "/sandboxes/:sandboxId", operation: "destroy", protocol: "json", support: "unsupported" },
      { method: "POST", path: "/blaxel/:sandboxId/process", operation: "run", protocol: "ndjson", support: "unsupported" },
      { method: "GET", path: "/blaxel/:sandboxId/pty", operation: "pty", protocol: "websocket", support: "unsupported" },
    ],
  },
} as const satisfies Record<ProviderFacade, ProviderCapability>;

export type ProviderCapabilitySchema = typeof PROVIDER_CAPABILITIES;
export type ProviderRoute<P extends ProviderFacade> = ProviderCapabilitySchema[P]["routes"][number];
export type ProviderRouteForOperation<
  P extends ProviderFacade,
  O extends FacadeOperation,
> = Extract<ProviderRoute<P>, { operation: O }>;
