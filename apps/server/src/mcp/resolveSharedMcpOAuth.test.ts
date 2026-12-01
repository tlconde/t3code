import { expect, it } from "vite-plus/test";
import type { ResolvedMcpServer } from "@t3tools/contracts";
import { agentTools } from "./resolveAgentTools.ts";
import { resolveSharedMcpOAuth } from "./resolveSharedMcpOAuth.ts";

const managed = (
  name = "qa",
  url = "https://mcp.example.test/mcp?workspace=test",
): ResolvedMcpServer => ({
  name,
  transport: { type: "http", url, headers: [], oauth: { connectionId: `connection:${name}` } },
});
const native: ResolvedMcpServer = {
  name: "native",
  transport: {
    type: "http",
    url: "https://native.example.test/mcp",
    headers: [{ name: "Authorization", value: "Bearer native", sensitive: true }],
  },
};
const self = { command: "/synthetic/node", entrypoint: "/synthetic/t3.mjs" };
const credential = {
  endpoint: "http://127.0.0.1:1234/mcp",
  authorizationHeader: "Bearer provider-capability",
};

it("withholds managed connections without a broker capability and preserves native connections", () => {
  const result = resolveSharedMcpOAuth(
    agentTools([managed(), native], ["private-skill"]),
    undefined,
    self,
  );
  expect(result.servers).toEqual([native]);
  expect(result.disabledSkills).toEqual(["private-skill"]);
});

it("keeps upstream credentials out of native provider configuration", () => {
  const tools = agentTools(
    [managed("QA"), managed("qa", "https://mcp.example.test/mcp?workspace=prod"), native],
    [],
  );
  const before = JSON.stringify(tools);
  const result = resolveSharedMcpOAuth(tools, credential, self);
  expect(
    result.servers.filter((server) => server.name !== "native").map((server) => server.transport),
  ).toEqual(
    ["QA", "qa"].map((name) => ({
      type: "stdio",
      command: self.command,
      args: [self.entrypoint, "acp-mcp-bridge"],
      env: [
        { name: "ELECTRON_RUN_AS_NODE", value: "1", sensitive: false },
        {
          name: "T3_ACP_MCP_ENDPOINT",
          value: `http://127.0.0.1:1234/mcp/shared/connection%3A${name}`,
          sensitive: false,
        },
        {
          name: "T3_ACP_MCP_AUTHORIZATION",
          value: credential.authorizationHeader,
          sensitive: true,
        },
      ],
    })),
  );
  expect(result.servers.find((server) => server.name === "native")).toEqual(native);
  expect(JSON.stringify(result)).not.toContain("mcp.example.test");
  expect(JSON.stringify(tools)).toBe(before);
});

it("refuses dynamic resources and explicit upstream Authorization", () => {
  const conflict: ResolvedMcpServer = {
    name: "conflict",
    transport: {
      type: "http",
      url: "https://mcp.example.test/mcp",
      oauth: { connectionId: "connection:conflict" },
      headers: [{ name: "aUtHoRiZaTiOn", value: "explicit", sensitive: true }],
    },
  };
  expect(
    resolveSharedMcpOAuth(
      agentTools([managed("dynamic", "https://${HOST}/mcp"), conflict], []),
      credential,
      self,
    ).servers,
  ).toEqual([]);
});

it("supports packaged invocation without a script entrypoint", () => {
  const result = resolveSharedMcpOAuth(agentTools([managed()], []), credential, {
    command: "/synthetic/t3",
    entrypoint: undefined,
  });
  expect(result.servers[0]?.transport).toMatchObject({
    command: "/synthetic/t3",
    args: ["acp-mcp-bridge"],
  });
});
