import type {
  EnvironmentId,
  McpHttpTransport,
  McpServerName,
  ProjectId,
  ServerSettings,
  SharedMcpOAuthStatus,
  SharedMcpOAuthTarget,
} from "@t3tools/contracts";

export type SharedMcpSignInBlock = "authorization-header" | "variable-url";

export interface SharedMcpSignInEntry {
  readonly name: McpServerName;
  readonly url: string;
  readonly enabled: boolean;
  /** Set when this HTTP server is defined by the project, not inherited. */
  readonly projectId?: ProjectId;
  /** Shared sign-in cannot attach to this server. */
  readonly blocked: SharedMcpSignInBlock | null;
}

export function sharedMcpOAuthTarget(entry: SharedMcpSignInEntry): SharedMcpOAuthTarget {
  return entry.projectId === undefined
    ? { name: entry.name }
    : { name: entry.name, projectId: entry.projectId };
}

function signInBlock(transport: McpHttpTransport): SharedMcpSignInBlock | null {
  if (transport.url.includes("${")) return "variable-url";
  if (transport.headers.some((header) => header.name.toLowerCase() === "authorization")) {
    return "authorization-header";
  }
  return null;
}

/**
 * HTTP servers a person can sign in to.
 * A project transport replaces the environment server of the same name.
 * A project switch only changes whether the inherited server is on.
 */
export function sharedMcpSignInEntries(
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">,
  projectId?: ProjectId,
): readonly SharedMcpSignInEntry[] {
  const overrides =
    projectId === undefined ? undefined : settings.projectSettingsOverrides[projectId]?.mcpServers;
  const entries: SharedMcpSignInEntry[] = [];
  if (projectId !== undefined && overrides !== undefined) {
    for (const [name, entry] of Object.entries(overrides)) {
      if (entry.transport?.type !== "http") continue;
      entries.push({
        name: name as McpServerName,
        url: entry.transport.url,
        enabled: entry.enabled,
        projectId,
        blocked: signInBlock(entry.transport),
      });
    }
  }
  for (const [name, entry] of Object.entries(settings.mcpServers)) {
    if (entry.transport.type !== "http") continue;
    const own = overrides?.[name];
    if (own?.transport !== undefined) continue;
    entries.push({
      name: name as McpServerName,
      url: entry.transport.url,
      enabled: own?.enabled ?? entry.enabled,
      blocked: signInBlock(entry.transport),
    });
  }
  return entries.sort((left, right) => left.name.localeCompare(right.name));
}

export interface SharedMcpEnvironmentSettings {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides"> | null;
}

export interface SharedMcpSignInGroup {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly entries: readonly SharedMcpSignInEntry[];
}

/** One group per selected environment, using that selection's project when it has one. */
export function sharedMcpSignInGroups(
  environments: readonly SharedMcpEnvironmentSettings[],
  selections: readonly {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId | null;
  }[],
): readonly SharedMcpSignInGroup[] {
  const byId = new Map(environments.map((environment) => [environment.environmentId, environment]));
  return selections.flatMap((selection) => {
    const environment = byId.get(selection.environmentId);
    if (environment?.settings == null) return [];
    return [
      {
        environmentId: environment.environmentId,
        label: environment.label,
        entries: sharedMcpSignInEntries(
          environment.settings,
          selection.projectId === null ? undefined : selection.projectId,
        ),
      },
    ];
  });
}

export interface SharedMcpSignInControls {
  readonly signIn: boolean;
  readonly cancel: boolean;
  readonly disconnect: boolean;
  readonly reason: "permission" | "off" | null;
}

export function sharedMcpSignInControls(input: {
  readonly state: SharedMcpOAuthStatus["state"] | null;
  readonly enabled: boolean;
  readonly allowed: boolean;
}): SharedMcpSignInControls {
  const pending = input.state === "pending";
  const connected = input.state === "connected";
  const reauth = input.state === "reauth_required";
  return {
    signIn: !connected,
    cancel: pending,
    disconnect: connected || reauth,
    reason: !input.allowed ? "permission" : !input.enabled ? "off" : null,
  };
}
