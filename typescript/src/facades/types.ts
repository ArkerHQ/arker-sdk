import type { CreateSandboxOptions, SandboxInterface } from "computesdk";

import type { FacadeOperation, ProviderFacade } from "./capabilities.js";

export interface SandboxManager {
  create(options?: CreateSandboxOptions): Promise<SandboxInterface>;
  getById(sandboxId: string): Promise<SandboxInterface | null>;
  list(): Promise<SandboxInterface[]>;
  destroy(sandboxId: string): Promise<void>;
}

export interface AuthorizationContext {
  readonly provider: ProviderFacade;
  readonly operation: FacadeOperation;
  readonly sandboxId?: string;
  readonly request: Request;
}

export type FacadeAuthorization =
  | { readonly trusted: true }
  | { readonly authorize: (context: AuthorizationContext) => boolean | Promise<boolean> };

export interface FacadeOptions {
  readonly provider: ProviderFacade;
  readonly manager: SandboxManager;
  /**
   * ComputeSDK's Arker volume and inventory lookups use the API key's whole
   * organization. A facade must therefore declare a trusted boundary or make
   * an authorization decision for every request; provider credentials alone
   * are not tenant isolation.
   */
  readonly authorization?: FacadeAuthorization;
}

export interface ListenFacadeOptions extends FacadeOptions {
  readonly hostname?: string;
  readonly port?: number;
}

export interface FacadeServer {
  readonly url: string;
  close(): Promise<void>;
}
