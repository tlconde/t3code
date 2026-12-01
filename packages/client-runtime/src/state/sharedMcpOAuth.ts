import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";

/**
 * Shared HTTP MCP sign-in. The target is a server name, plus a project when the
 * server is that project's own entry. These sit outside any thread queue.
 */
export function createSharedMcpOAuthAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    status: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shared-mcp-oauth:status",
      tag: WS_METHODS.sharedMcpOAuthStatus,
    }),
    start: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shared-mcp-oauth:start",
      tag: WS_METHODS.sharedMcpOAuthStart,
    }),
    complete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shared-mcp-oauth:complete",
      tag: WS_METHODS.sharedMcpOAuthComplete,
    }),
    cancel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shared-mcp-oauth:cancel",
      tag: WS_METHODS.sharedMcpOAuthCancel,
    }),
    disconnect: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shared-mcp-oauth:disconnect",
      tag: WS_METHODS.sharedMcpOAuthDisconnect,
    }),
  };
}
