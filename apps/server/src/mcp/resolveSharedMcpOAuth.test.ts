import { expect, it } from "@effect/vitest";
import { ProjectId, SharedMcpOAuthError, type ResolvedMcpServer } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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

it.effect(
  "withholds missing or refused shared grants while preserving native connections and skill exclusions",
  () =>
    Effect.gen(function* () {
      for (const resolve of [
        undefined,
        () => Effect.succeedNone,
        () => Effect.fail(new SharedMcpOAuthError({ reason: "reauth_required" })),
      ]) {
        const result = yield* resolveSharedMcpOAuth(
          agentTools([managed(), native], ["private-skill"]),
          null,
          resolve,
        );
        expect(result.servers).toEqual([native]);
        expect(result.disabledSkills).toEqual(["private-skill"]);
      }
    }),
);

it.effect(
  "binds each case-sensitive alias and project context and keeps the full resource URL",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:synthetic");
      const calls: unknown[] = [];
      const result = yield* resolveSharedMcpOAuth(
        agentTools(
          [managed("QA"), managed("qa", "https://mcp.example.test/mcp?workspace=prod")],
          [],
        ),
        projectId,
        (target, id) =>
          Effect.sync(() => {
            calls.push({ target, id });
            return Option.some(`token-${id}`);
          }),
      );
      expect(calls).toEqual([
        { target: { name: "QA", projectId }, id: "connection:QA" },
        { target: { name: "qa", projectId }, id: "connection:qa" },
      ]);
      expect(result.servers.map((s) => s.transport)).toEqual([
        {
          type: "http",
          url: "https://mcp.example.test/mcp?workspace=test",
          headers: [
            { name: "Authorization", value: "Bearer token-connection:QA", sensitive: true },
          ],
        },
        {
          type: "http",
          url: "https://mcp.example.test/mcp?workspace=prod",
          headers: [
            { name: "Authorization", value: "Bearer token-connection:qa", sensitive: true },
          ],
        },
      ]);
    }),
);

it.effect("does not refresh interpolated resources or overwrite explicit authorization", () =>
  Effect.gen(function* () {
    let requests = 0;
    const conflict: ResolvedMcpServer = {
      name: "conflict",
      transport: {
        type: "http",
        url: "https://mcp.example.test/mcp",
        oauth: { connectionId: "connection:conflict" },
        headers: [{ name: "aUtHoRiZaTiOn", value: "explicit", sensitive: true }],
      },
    };
    const result = yield* resolveSharedMcpOAuth(
      agentTools([managed("dynamic", "https://${HOST}/mcp"), conflict], []),
      null,
      () =>
        Effect.sync(() => {
          requests++;
          return Option.some("must-not-be-used");
        }),
    );
    expect(requests).toBe(0);
    expect(result.servers).toEqual([]);
  }),
);

it.effect("rotation changes the internal fingerprint without changing settings", () =>
  Effect.gen(function* () {
    const tools = agentTools([managed()], []);
    const before = JSON.stringify(tools);
    const first = yield* resolveSharedMcpOAuth(tools, null, () => Effect.succeedSome("old"));
    const next = yield* resolveSharedMcpOAuth(tools, null, () => Effect.succeedSome("new"));
    expect(first.fingerprint).not.toEqual(next.fingerprint);
    expect(JSON.stringify(tools)).toBe(before);
  }),
);
