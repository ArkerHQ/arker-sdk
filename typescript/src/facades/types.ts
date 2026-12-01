import type { SandboxInterface } from "computesdk";

import type { FacadeOperation, ProviderFacade } from "./capabilities.js";

export interface SandboxManager {
  getById(sandboxId: string): Promise<SandboxInterface | null>;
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
  /** Require a trusted network boundary or authorize every request. */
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
