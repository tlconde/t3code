import { createSharedMcpOAuthAtoms } from "@t3tools/client-runtime/state/shared-mcp-oauth";

import { connectionAtomRuntime } from "../connection/runtime";

export const sharedMcpOAuth = createSharedMcpOAuthAtoms(connectionAtomRuntime);
