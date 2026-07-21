/**
 * Request/response contract for POST /adapters/install, shared between server
 * and ui so both sides stay in sync (see AGENTS.md "Keep contracts synchronized").
 *
 * Two-phase install: most packages have a single root entry point and install
 * in one call. A "facade" package (one npm package, multiple runtimes, each
 * only reachable via its own named subpath export, no root export) can't be
 * installed sight-unseen -- the first call with no `subpaths` returns the
 * available runtime options instead of installing anything; the caller
 * resubmits with the runtimes the user actually chose.
 */
export interface AdapterInstallRequest {
  packageName: string;
  isLocalPath?: boolean;
  version?: string;
  /** Which runtime subpath(s) to install from a multi-runtime facade package.
   * Bare names, e.g. ["claude-code", "cursor"]. */
  subpaths?: string[];
  /** Single-runtime convenience form, `./`-prefixed (e.g. "./cursor") --
   * equivalent to `subpaths: ["cursor"]`. This is the shape
   * @phantomagent/plugin-paperclip's own facade picker already sends (it has
   * its own runtime-selection UI and always knows exactly which one it
   * wants), so both forms are accepted rather than requiring every caller to
   * match a single convention. Either form (or both) skips the discovery
   * step -- only a request with neither gets the "which one?" response. */
  exportPath?: string;
}

/** One selectable runtime discovered inside a multi-runtime facade package. */
export interface AdapterRuntimeOption {
  /** The subpath used to resolve this runtime's entry point, e.g. "claude-code". */
  subpath: string;
  /** Raw adapter type string this subpath's module reports, e.g. "claude_code_phantom_agent". */
  type: string;
}

/** Returned instead of installing anything when the package exposes multiple
 * runtimes and the request didn't say which one(s) to install. */
export interface AdapterInstallDiscoveryResponse {
  requiresRuntimeSelection: true;
  availableRuntimes: AdapterRuntimeOption[];
}

/** Per-runtime outcome when installing one or more subpaths from a facade package. */
export interface AdapterInstallOutcome {
  subpath: string;
  success: boolean;
  type?: string;
  error?: string;
}

export interface AdapterInstallResult {
  requiresRuntimeSelection?: false;
  type: string;
  packageName: string;
  version?: string;
  installedAt: string;
  requiresRestart?: boolean;
  /** Present when the request installed one or more explicit subpaths from a
   * facade package -- one entry per requested subpath, success or failure. */
  results?: AdapterInstallOutcome[];
}

export type AdapterInstallResponse =
  | AdapterInstallDiscoveryResponse
  | AdapterInstallResult;
