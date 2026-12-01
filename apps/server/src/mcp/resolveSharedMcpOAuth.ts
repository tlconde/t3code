import type {
  ProjectId,
  ResolvedMcpServer,
  SharedMcpOAuthError,
  SharedMcpOAuthTarget,
} from "@t3tools/contracts";
import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { agentTools } from "./resolveAgentTools.ts";

type ResolveCredential = (
  target: SharedMcpOAuthTarget,
  connectionId: string,
) => Effect.Effect<Option.Option<string>, SharedMcpOAuthError>;

/** Only already-selected servers reach this boundary; missing shared consent never falls back to native login. */
export const resolveSharedMcpOAuth = Effect.fn("resolveSharedMcpOAuth")(function* (
  tools: McpProviderSessionTools,
  projectId: ProjectId | null,
  resolve: ResolveCredential | undefined,
) {
  const servers: ResolvedMcpServer[] = [];
  for (const server of tools.servers) {
    const transport = server.transport;
    if (transport.type !== "http" || transport.oauth === undefined) {
      servers.push(server);
      continue;
    }
    if (
      resolve === undefined ||
      transport.url.includes("${") ||
      transport.headers.some((header) => header.name.toLowerCase() === "authorization")
    )
      continue;
    const token = yield* resolve(
      { name: server.name, ...(projectId === null ? {} : { projectId }) },
      transport.oauth.connectionId,
    ).pipe(Effect.orElseSucceed(() => Option.none<string>()));
    if (Option.isNone(token)) continue;
    servers.push({
      name: server.name,
      transport: {
        type: "http",
        url: transport.url,
        headers: [
          ...transport.headers,
          { name: "Authorization", value: `Bearer ${token.value}`, sensitive: true },
        ],
      },
    });
  }
  return agentTools(servers, tools.disabledSkills);
});
