import { expect, it } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/http";
import * as Proxy from "./SharedMcpProxy.ts";
import * as Registry from "./McpSessionRegistry.ts";
import * as Projection from "../orchestration-v2/ProjectionStore.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Settings from "../serverSettings.ts";
import * as OAuth from "../mcpApps/SharedMcpOAuth.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";

const fixture = () => {
  const thread = idleThreadProjection(liveThreadShell(ThreadId.make("synthetic-thread"))).thread;
  const controls = {
    enabled: true,
    connected: true,
    revoked: false,
    projectExists: true,
    resource: "https://synthetic.example/mcp?workspace=test",
    connectionId: "synthetic-connection",
    token: "upstream-A",
    grantId: "consent-one",
    status: 200,
    stateless: false,
    archived: false,
    ownerChanged: false,
    onUpstream: () => {},
    resolve: () => Effect.void,
  };
  const requests: Array<{
    url: string;
    method: string;
    headers: Readonly<Record<string, string>>;
  }> = [];
  const deps = Layer.mergeAll(
    Layer.mock(Registry.McpSessionRegistry)({
      resolve: (token) =>
        Effect.succeed(
          controls.revoked || !["provider-one", "provider-two"].includes(token)
            ? undefined
            : {
                environmentId: EnvironmentId.make("synthetic-environment"),
                requestNamespace: token,
                thread: {
                  threadId: thread.id,
                  providerSessionId: token,
                  providerInstanceId: ProviderInstanceId.make("synthetic-provider"),
                },
                client: undefined,
                capabilities: new Set(),
                issuedAt: 0,
              },
        ),
    }),
    Layer.mock(Projection.ProjectionStoreV2)({
      getThread: () =>
        Effect.succeed({
          ...thread,
          archivedAt: controls.archived ? thread.createdAt : null,
          providerInstanceId: ProviderInstanceId.make(
            controls.ownerChanged ? "different-provider" : "synthetic-provider",
          ),
        }),
    }),
    Layer.mock(Projects.ProjectService)({
      getById: () =>
        Effect.succeed(
          controls.projectExists
            ? Option.some({
                id: thread.projectId,
                title: "Synthetic",
                workspaceRoot: "/synthetic",
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
                deletedAt: null,
              })
            : Option.none(),
        ),
    }),
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: Effect.sync(() => ({
        ...DEFAULT_SERVER_SETTINGS,
        mcpServers: {
          synthetic: {
            enabled: controls.enabled,
            transport: {
              type: "http" as const,
              url: controls.resource,
              oauth: { connectionId: controls.connectionId },
              headers: [{ name: "x-configured", value: "kept", sensitive: false }],
            },
          },
        },
      })),
    }),
    Layer.mock(OAuth.SharedMcpOAuth)({
      resolveGrant: () =>
        controls
          .resolve()
          .pipe(
            Effect.map(() =>
              controls.connected
                ? Option.some({ accessToken: controls.token, grantId: controls.grantId })
                : Option.none(),
            ),
          ),
      isCurrentGrant: (_target, _id, grantId) =>
        Effect.succeed(controls.connected && grantId === controls.grantId),
    }),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push({ url: request.url, method: request.method, headers: request.headers });
          controls.onUpstream();
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              request.method === "DELETE" ? null : '{"jsonrpc":"2.0","id":1,"result":{}}',
              {
                status: request.method === "DELETE" ? 204 : controls.status,
                headers: {
                  "content-type": "application/json",
                  "set-cookie": "must-not-leak",
                  "www-authenticate": "must-not-leak",
                  authorization: "must-not-leak",
                  location: "https://must-not-follow.example",
                  ...(controls.stateless ? {} : { "mcp-session-id": "upstream-private-session" }),
                },
              },
            ),
          );
        }),
      ),
    ),
    NodeCrypto.layer,
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    Proxy.routeLayer.pipe(Layer.provide(Proxy.layer.pipe(Layer.provide(deps)))),
    { disableLogger: false },
  );
  const request = (
    input: {
      method?: string;
      session?: string;
      token?: string;
      headers?: Record<string, string>;
      body?: string;
      connectionId?: string;
    } = {},
  ) =>
    handler(
      new Request(
        `http://local.example/mcp/shared/${input.connectionId ?? "synthetic-connection"}`,
        {
          method: input.method ?? "POST",
          headers: {
            authorization: `Bearer ${input.token ?? "provider-one"}`,
            "content-type": "application/json",
            ...(input.session ? { "mcp-session-id": input.session } : {}),
            ...input.headers,
          },
          ...(["GET", "DELETE"].includes(input.method ?? "POST")
            ? {}
            : { body: input.body ?? '{"jsonrpc":"2.0","id":1,"method":"initialize"}' }),
        },
      ),
    );
  return { controls, requests, request, [Symbol.asyncDispose]: dispose };
};

it("uses current grants for retained provider sessions and never exposes them", async () => {
  await using f = fixture();
  const first = await f.request({
    headers: {
      cookie: "private-cookie",
      "x-forwarded-for": "private-ip",
      "t3-tool-exposure": "deferred",
    },
  });
  expect(first.status).toBe(200);
  const session = first.headers.get("mcp-session-id")!;
  expect(session).not.toBe("upstream-private-session");
  expect(await first.text()).not.toContain("upstream-A");
  for (const header of ["set-cookie", "authorization", "www-authenticate", "location"])
    expect(first.headers.get(header)).toBeNull();
  expect(f.requests[0]?.url).toBe(f.controls.resource);
  expect(f.requests[0]?.headers.authorization).toBe("Bearer upstream-A");
  for (const header of ["cookie", "x-forwarded-for", "t3-tool-exposure"])
    expect(f.requests[0]?.headers[header]).toBeUndefined();
  f.controls.token = "upstream-B";
  const second = await f.request({
    session,
    body: '{"jsonrpc":"2.0","id":2,"method":"tools/list"}',
  });
  expect(second.status).toBe(200);
  await second.text();
  expect(f.requests[1]?.headers.authorization).toBe("Bearer upstream-B");
  expect(f.requests[1]?.headers["mcp-session-id"]).toBe("upstream-private-session");
  expect(f.requests).toHaveLength(2);
});

it("rejects other providers, connections and forged sessions before forwarding", async () => {
  await using f = fixture();
  const first = await f.request();
  const session = first.headers.get("mcp-session-id")!;
  await first.text();
  for (const input of [
    { session, token: "provider-two" },
    { session: "forged" },
    { session, connectionId: "other" },
  ])
    expect((await f.request(input)).status).toBeGreaterThanOrEqual(400);
  expect(f.requests).toHaveLength(1);
});

it.each([
  "disabled",
  "disconnected",
  "revoked",
  "project removed",
  "replaced",
  "archived",
  "owner changed",
  "new consent",
])("rechecks %s on every request", async (state) => {
  await using f = fixture();
  const first = await f.request();
  const session = first.headers.get("mcp-session-id")!;
  await first.text();
  if (state === "disabled") f.controls.enabled = false;
  if (state === "disconnected") f.controls.connected = false;
  if (state === "revoked") f.controls.revoked = true;
  if (state === "project removed") f.controls.projectExists = false;
  if (state === "archived") f.controls.archived = true;
  if (state === "owner changed") f.controls.ownerChanged = true;
  if (state === "new consent") f.controls.grantId = "consent-two";
  if (state === "replaced") f.controls.connectionId = "replacement";
  expect((await f.request({ session })).status).toBeGreaterThanOrEqual(400);
  expect(f.requests).toHaveLength(1);
});

it("rechecks a definition changed while refreshing and never sends its old grant", async () => {
  await using f = fixture();
  f.controls.resolve = () =>
    Effect.sync(() => {
      f.controls.resource = "https://changed.example/mcp";
    });
  expect((await f.request()).status).toBe(403);
  expect(f.requests).toHaveLength(0);
});

it.each([401, 403, 429, 500, 302])("does not replay or redirect an upstream %s", async (status) => {
  await using f = fixture();
  f.controls.status = status;
  const result = await f.request();
  expect(result.status).toBe(status === 302 ? 502 : status);
  expect(await result.text()).toBe("Shared MCP request unavailable.");
  expect(result.headers.get("www-authenticate")).toBeNull();
  expect(f.requests).toHaveLength(1);
});

it("rejects browser and outside-client credentials without touching upstream", async () => {
  await using f = fixture();
  expect((await f.request({ headers: { origin: "https://browser.example" } })).status).toBe(403);
  expect((await f.request({ token: "outside-client" })).status).toBe(401);
  expect(
    (await f.request({ method: "OPTIONS", headers: { origin: "https://browser.example" } })).status,
  ).toBe(403);
  expect(f.requests).toHaveLength(0);
});

it("maps GET and DELETE to only the owning upstream session", async () => {
  await using f = fixture();
  const first = await f.request();
  const session = first.headers.get("mcp-session-id")!;
  await first.text();
  const get = await f.request({ method: "GET", session });
  expect(get.status).toBe(200);
  await get.text();
  expect((await f.request({ method: "DELETE", session })).status).toBe(204);
  expect((await f.request({ method: "GET", session })).status).toBe(404);
  expect(f.requests.map((request) => request.method)).toEqual(["POST", "GET", "DELETE"]);
});

it("binds stateless upstreams to a local session and terminates locally", async () => {
  await using f = fixture();
  f.controls.stateless = true;
  const first = await f.request();
  const session = first.headers.get("mcp-session-id")!;
  await first.text();
  expect((await f.request({ method: "GET", session })).status).toBe(405);
  const next = await f.request({ session, body: '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' });
  expect(next.status).toBe(200);
  await next.text();
  expect(f.requests[1]?.headers["mcp-session-id"]).toBeUndefined();
  expect((await f.request({ method: "DELETE", session })).status).toBe(204);
  expect(f.requests).toHaveLength(2);
});

it.each(["new consent", "disconnect", "replacement", "revocation"])(
  "does not publish initialization after %s",
  async (change) => {
    await using f = fixture();
    f.controls.onUpstream = () => {
      if (change === "new consent") f.controls.grantId = "consent-two";
      if (change === "disconnect") f.controls.connected = false;
      if (change === "replacement") f.controls.connectionId = "new-connection";
      if (change === "revocation") f.controls.revoked = true;
    };
    const response = await f.request();
    expect(response.status).toBe(403);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    expect(f.requests).toHaveLength(1);
  },
);
