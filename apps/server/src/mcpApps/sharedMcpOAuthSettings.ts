import { ProjectId } from "@t3tools/contracts";
import type {
  McpHttpTransport,
  McpServerConfig,
  McpServerProjectOverride,
  ServerSettings,
  SharedMcpOAuthTarget,
} from "@t3tools/contracts";

export function sharedMcpDefinition(settings: ServerSettings, target: SharedMcpOAuthTarget) {
  const own =
    target.projectId === undefined
      ? undefined
      : settings.projectSettingsOverrides[target.projectId]?.mcpServers?.[target.name];
  const server = own?.transport === undefined ? settings.mcpServers[target.name] : own;
  if (server?.transport?.type !== "http") return undefined;
  return {
    target: own?.transport === undefined ? { name: target.name } : target,
    transport: server.transport,
    enabled: own?.enabled ?? server.enabled,
  };
}

function sameTransport(left: McpHttpTransport, right: McpHttpTransport) {
  return left.url === right.url && JSON.stringify(left.headers) === JSON.stringify(right.headers);
}

export function preserveSharedMcpReferences(
  current: ServerSettings,
  next: ServerSettings,
  attachment?: SharedMcpOAuthTarget & { readonly connectionId: string },
): ServerSettings {
  const servers = <T extends McpServerConfig | McpServerProjectOverride>(
    before: Readonly<Record<string, T>>,
    after: Readonly<Record<string, T>>,
    projectId?: string,
  ) =>
    Object.fromEntries(
      Object.entries(after).map(([name, entry]) => {
        const transport = entry.transport;
        if (transport?.type !== "http" || transport.oauth === undefined) return [name, entry];
        const previous = before[name]?.transport;
        const attached =
          attachment?.name === name &&
          attachment.projectId === projectId &&
          attachment.connectionId === transport.oauth.connectionId;
        const echoed =
          previous?.type === "http" &&
          previous.oauth?.connectionId === transport.oauth.connectionId &&
          sameTransport(previous, transport);
        if (attached || echoed) return [name, entry];
        const { oauth: _oauth, ...plain } = transport;
        return [name, { ...entry, transport: plain }];
      }),
    ) as Record<string, T>;
  return {
    ...next,
    mcpServers: servers(current.mcpServers, next.mcpServers),
    projectSettingsOverrides: Object.fromEntries(
      Object.entries(next.projectSettingsOverrides).map(([id, entry]) => [
        id,
        {
          ...entry,
          ...(entry.mcpServers === undefined
            ? {}
            : {
                mcpServers: servers(
                  current.projectSettingsOverrides[ProjectId.make(id)]?.mcpServers ?? {},
                  entry.mcpServers,
                  id,
                ),
              }),
        },
      ]),
    ),
  };
}

export function attachSharedMcpReference(
  settings: ServerSettings,
  target: SharedMcpOAuthTarget,
  connectionId: string,
): ServerSettings | undefined {
  const definition = sharedMcpDefinition(settings, target);
  if (
    definition === undefined ||
    !definition.enabled ||
    definition.transport.url.includes("${") ||
    definition.transport.headers.some((header) => header.name.toLowerCase() === "authorization")
  )
    return undefined;
  const server = { enabled: true, transport: { ...definition.transport, oauth: { connectionId } } };
  if (target.projectId === undefined)
    return { ...settings, mcpServers: { ...settings.mcpServers, [target.name]: server } };
  return {
    ...settings,
    projectSettingsOverrides: {
      ...settings.projectSettingsOverrides,
      [target.projectId]: {
        ...settings.projectSettingsOverrides[target.projectId],
        mcpServers: {
          ...settings.projectSettingsOverrides[target.projectId]?.mcpServers,
          [target.name]: server,
        },
      },
    },
  };
}
