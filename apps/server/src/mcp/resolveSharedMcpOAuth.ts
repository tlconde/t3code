import type { ResolvedMcpServer } from "@t3tools/contracts";
import type {
  McpProviderSessionConfig,
  McpProviderSessionTools,
} from "@t3tools/provider-core/server/mcpSession";
import { selfInvocationArgs, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import { agentTools } from "./resolveAgentTools.ts";
import { SHARED_MCP_PATH } from "../httpCors.ts";

/** Managed servers receive a thread capability, never an upstream OAuth credential. */
export function resolveSharedMcpOAuth(
  tools: McpProviderSessionTools,
  session: Pick<McpProviderSessionConfig, "endpoint" | "authorizationHeader"> | undefined,
  self: SelfInvocation,
): McpProviderSessionTools {
  const servers: ResolvedMcpServer[] = [];
  for (const server of tools.servers) {
    const transport = server.transport;
    if (transport.type !== "http" || transport.oauth === undefined) {
      servers.push(server);
      continue;
    }
    if (
      session === undefined ||
      transport.url.includes("${") ||
      transport.headers.some(
        (header) => header.name.toLowerCase() === "authorization" || header.value.includes("${"),
      )
    )
      continue;
    const endpoint = new URL(session.endpoint);
    endpoint.pathname = `${SHARED_MCP_PATH}/${encodeURIComponent(transport.oauth.connectionId)}`;
    endpoint.search = "";
    endpoint.hash = "";
    servers.push({
      name: server.name,
      transport: {
        type: "stdio",
        command: self.command,
        args: selfInvocationArgs(self, ["acp-mcp-bridge"]),
        env: [
          { name: "ELECTRON_RUN_AS_NODE", value: "1", sensitive: false },
          { name: "T3_ACP_MCP_ENDPOINT", value: endpoint.href, sensitive: false },
          { name: "T3_ACP_MCP_AUTHORIZATION", value: session.authorizationHeader, sensitive: true },
        ],
      },
    });
  }
  return agentTools(servers, tools.disabledSkills);
}
