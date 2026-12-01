import { EnvironmentId, McpServerName, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  sharedMcpOAuthTarget,
  sharedMcpSignInControls,
  sharedMcpSignInEntries,
  sharedMcpSignInGroups,
  type SharedMcpSignInEntry,
} from "./sharedMcpOAuth.logic";

const http = (url: string, headers: ReadonlyArray<{ name: string; value: string }> = []) => ({
  enabled: true,
  transport: {
    type: "http" as const,
    url,
    headers: headers.map((header) => ({ ...header, sensitive: false })),
  },
});

const settings = {
  mcpServers: {
    [McpServerName.make("linear")]: http("https://mcp.example.test/linear"),
    [McpServerName.make("local")]: {
      enabled: true,
      transport: { type: "stdio" as const, command: "local-mcp", args: [], env: [] },
    },
    [McpServerName.make("github")]: http("https://mcp.example.test/github", [
      { name: "Authorization", value: "Bearer ${TOKEN}" },
    ]),
    [McpServerName.make("docs")]: http("https://mcp.example.test/${HOST}"),
  },
  projectSettingsOverrides: {},
};

describe("shared MCP sign-in targets", () => {
  it("lists global HTTP servers and skips ones shared sign-in cannot attach to", () => {
    expect(sharedMcpSignInEntries(settings).map((entry) => [entry.name, entry.blocked])).toEqual([
      ["docs", "variable-url"],
      ["github", "authorization-header"],
      ["linear", null],
    ]);
    expect(sharedMcpOAuthTarget(sharedMcpSignInEntries(settings)[2]!).projectId).toBeUndefined();
  });

  it("targets a project's own HTTP server, and an inherited one without a project", () => {
    const projectId = ProjectId.make("project-a");
    const entries = sharedMcpSignInEntries(
      {
        ...settings,
        projectSettingsOverrides: {
          [projectId]: {
            mcpServers: {
              linear: { enabled: false },
              tracker: http("https://mcp.example.test/tracker"),
              github: {
                enabled: true,
                transport: { type: "stdio" as const, command: "gh", args: [], env: [] },
              },
            },
          },
        },
      },
      projectId,
    );
    expect(entries.map(summarize)).toEqual([
      { name: "docs", projectId: undefined, enabled: true, blocked: "variable-url" },
      { name: "linear", projectId: undefined, enabled: false, blocked: null },
      { name: "tracker", projectId, enabled: true, blocked: null },
    ]);
    const tracker = entries.find((entry) => entry.name === "tracker")!;
    expect(sharedMcpOAuthTarget(tracker)).toEqual({ name: "tracker", projectId });
    const linear = entries.find((entry) => entry.name === "linear")!;
    expect(sharedMcpOAuthTarget(linear)).toEqual({ name: "linear" });
  });

  it("groups each selected environment by its project", () => {
    const projectId = ProjectId.make("project-a");
    const environmentId = EnvironmentId.make("env-a");
    const groups = sharedMcpSignInGroups(
      [
        {
          environmentId,
          label: "Env A",
          settings: {
            mcpServers: { tracker: http("https://mcp.example.test/global") },
            projectSettingsOverrides: {
              [projectId]: { mcpServers: { tracker: http("https://mcp.example.test/project") } },
            },
          },
        },
      ],
      [{ environmentId, projectId }],
    );
    expect(groups).toEqual([
      {
        environmentId,
        label: "Env A",
        entries: [
          {
            name: "tracker",
            url: "https://mcp.example.test/project",
            enabled: true,
            projectId,
            blocked: null,
          },
        ],
      },
    ]);
  });
});

describe("shared MCP sign-in actions", () => {
  it.each([
    ["unmanaged", { signIn: true, cancel: false, disconnect: false }],
    ["signed_out", { signIn: true, cancel: false, disconnect: false }],
    ["pending", { signIn: true, cancel: true, disconnect: false }],
    ["connected", { signIn: false, cancel: false, disconnect: true }],
    ["reauth_required", { signIn: true, cancel: false, disconnect: true }],
  ] as const)("offers the actions for %s", (state, actions) => {
    expect(sharedMcpSignInControls({ state, enabled: true, allowed: true })).toMatchObject(actions);
  });

  it("names why the actions are off", () => {
    expect(
      sharedMcpSignInControls({ state: "signed_out", enabled: true, allowed: false }).reason,
    ).toBe("permission");
    expect(
      sharedMcpSignInControls({ state: "signed_out", enabled: false, allowed: true }).reason,
    ).toBe("off");
    expect(sharedMcpSignInControls({ state: null, enabled: true, allowed: true })).toMatchObject({
      signIn: true,
      cancel: false,
      disconnect: false,
      reason: null,
    });
  });
});

function summarize(entry: SharedMcpSignInEntry) {
  return {
    name: entry.name,
    projectId: entry.projectId,
    enabled: entry.enabled,
    blocked: entry.blocked,
  };
}
