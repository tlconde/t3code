import { expect, it } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  type ApplicationStoredEvent,
  type ServerSettings,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as Deferred from "effect/Deferred";
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/http";
import * as Proxy from "./SharedMcpProxy.ts";
import * as Lifecycle from "./SharedMcpProxyLifecycle.ts";
import * as Events from "../persistence/OrchestrationEventStore.ts";
import * as Registry from "./McpSessionRegistry.ts";
import * as Projection from "../orchestration-v2/ProjectionStore.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Settings from "../serverSettings.ts";
import * as OAuth from "../mcpApps/SharedMcpOAuth.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";

const fixture = (watch = false) => {
  let settingsChanges!: PubSub.PubSub<ServerSettings>;
  let oauthChanges!: PubSub.PubSub<string>;
  let registryChanges!: PubSub.PubSub<ReadonlyArray<string>>;
  let applicationChanges!: PubSub.PubSub<ApplicationStoredEvent>;
  const stopWatcher = Deferred.makeUnsafe<void, "SyntheticWatcherFailure">();
  const applicationSubscribed = Promise.withResolvers<void>();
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
    stream: undefined as ReadableStream<Uint8Array> | undefined,
    settingsReads: 0,
    archived: false,
    ownerChanged: false,
    onUpstream: () => {},
    resolve: () => Effect.void,
    headers: (): Effect.Effect<void> => Effect.void,
  };
  const requests: Array<{
    url: string;
    method: string;
    headers: Readonly<Record<string, string>>;
  }> = [];
  const deps = Layer.unwrap(
    Effect.gen(function* () {
      settingsChanges = yield* PubSub.unbounded<ServerSettings>();
      oauthChanges = yield* PubSub.unbounded<string>();
      registryChanges = yield* PubSub.unbounded<ReadonlyArray<string>>();
      applicationChanges = yield* PubSub.unbounded<ApplicationStoredEvent>();
      yield* Effect.addFinalizer(() =>
        Effect.all([
          PubSub.shutdown(settingsChanges),
          PubSub.shutdown(oauthChanges),
          PubSub.shutdown(registryChanges),
          PubSub.shutdown(applicationChanges),
        ]),
      );
      return Layer.mergeAll(
        Layer.mock(Registry.McpSessionRegistry)({
          subscribeChanges: PubSub.subscribe(registryChanges).pipe(
            Effect.map(Stream.fromSubscription),
          ),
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
          subscribeChanges: PubSub.subscribe(settingsChanges).pipe(
            Effect.map((subscription) =>
              Stream.fromSubscription(subscription).pipe(
                Stream.interruptWhen(Deferred.await(stopWatcher).pipe(Effect.orDie)),
              ),
            ),
          ),
          getSettings: Effect.sync(() => {
            controls.settingsReads++;
            return {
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
            };
          }),
        }),
        Layer.mock(OAuth.SharedMcpOAuth)({
          subscribeChanges: PubSub.subscribe(oauthChanges).pipe(
            Effect.map(Stream.fromSubscription),
          ),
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
        Layer.mock(Events.OrchestrationEventStore)({
          latestApplicationSequence: Effect.succeed(0),
          streamProjectedApplicationEvents: (input) =>
            Stream.unwrap(
              PubSub.subscribe(applicationChanges).pipe(
                Effect.tap(() => Effect.sync(() => applicationSubscribed.resolve())),
                Effect.map((subscription) =>
                  Stream.fromSubscription(subscription).pipe(
                    Stream.filter(input.filter ?? (() => true)),
                    Stream.map(input.project),
                  ),
                ),
              ),
            ),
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
                  request.method === "DELETE"
                    ? null
                    : (controls.stream ?? '{"jsonrpc":"2.0","id":1,"result":{}}'),
                  {
                    status: request.method === "DELETE" ? 204 : controls.status,
                    headers: {
                      "content-type": "application/json",
                      "set-cookie": "must-not-leak",
                      "www-authenticate": "must-not-leak",
                      authorization: "must-not-leak",
                      location: "https://must-not-follow.example",
                      ...(controls.stateless
                        ? {}
                        : { "mcp-session-id": "upstream-private-session" }),
                    },
                  },
                ),
              );
            }).pipe(Effect.tap(() => controls.headers())),
          ),
        ),
        NodeCrypto.layer,
      );
    }),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    Layer.merge(Proxy.routeLayer, watch ? Lifecycle.layer : Layer.empty).pipe(
      Layer.provide(Proxy.layer),
      Layer.provide(deps),
    ),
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
  const notify = async (
    kind: "settings" | "oauth" | "registry" | "thread" | "project",
    threadType:
      | "thread.archived"
      | "thread.deleted"
      | "thread.provider-switched"
      | "thread.visited" = "thread.archived",
  ) => {
    if (kind === "settings")
      return PubSub.publishUnsafe(settingsChanges, {
        ...DEFAULT_SERVER_SETTINGS,
        mcpServers: {
          synthetic: {
            enabled: controls.enabled,
            transport: {
              type: "http",
              url: controls.resource,
              oauth: { connectionId: controls.connectionId },
              headers: [],
            },
          },
        },
      });
    if (kind === "oauth") return PubSub.publishUnsafe(oauthChanges, "synthetic-connection");
    if (kind === "registry") return PubSub.publishUnsafe(registryChanges, ["provider-one"]);
    await applicationSubscribed.promise;
    return PubSub.publishUnsafe(
      applicationChanges,
      kind === "thread"
        ? {
            sequence: 1,
            commandId: null,
            event: {
              id: EventId.make("synthetic-event"),
              threadId: thread.id,
              type: threadType,
              occurredAt: thread.createdAt,
              payload: thread,
            },
          }
        : {
            sequence: 1,
            eventId: EventId.make("synthetic-event"),
            aggregateKind: "project",
            aggregateId: thread.projectId,
            type: "project.deleted",
            occurredAt: "2026-01-01T00:00:00Z",
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: { projectId: thread.projectId, deletedAt: "2026-01-01T00:00:00Z" },
          },
    );
  };
  return {
    controls,
    requests,
    request,
    notify,
    stopWatcher: () => Deferred.doneUnsafe(stopWatcher, Effect.void),
    failWatcher: () =>
      Deferred.doneUnsafe(stopWatcher, Effect.fail("SyntheticWatcherFailure" as const)),
    [Symbol.asyncDispose]: dispose,
  };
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

const invalidations = [
  "disconnected",
  "disabled",
  "deleted",
  "replaced",
  "new consent",
  "revoked",
  "archived",
  "owner changed",
  "project removed",
] as const;
const invalidate = (
  controls: ReturnType<typeof fixture>["controls"],
  state: (typeof invalidations)[number],
) => {
  if (state === "disconnected") controls.connected = false;
  if (state === "disabled") controls.enabled = false;
  if (state === "deleted" || state === "replaced") controls.connectionId = "replacement";
  if (state === "new consent") controls.grantId = "new-consent";
  if (state === "revoked") controls.revoked = true;
  if (state === "archived") controls.archived = true;
  if (state === "owner changed") controls.ownerChanged = true;
  if (state === "project removed") controls.projectExists = false;
};

it.each(invalidations)("gates each already-open stream chunk after %s", async (state) => {
  await using f = fixture();
  const first = await f.request();
  const session = first.headers.get("mcp-session-id")!;
  await first.text();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  f.controls.stream = new ReadableStream({
    start(value) {
      controller = value;
    },
  });
  const held = await f.request({ method: "GET", session });
  const body = held.text();
  invalidate(f.controls, state);
  controller.enqueue(new TextEncoder().encode('data: {"method":"elicitation/create"}\n\n'));
  controller.close();
  expect(await body).not.toContain("elicitation/create");
  expect(f.requests).toHaveLength(2);
});

it.each(invalidations)(
  "cancels idle upstream streams on %s without another request or chunk",
  async (state) => {
    await using f = fixture(true);
    const first = await f.request();
    const session = first.headers.get("mcp-session-id")!;
    await first.text();
    const cancelled = Promise.withResolvers<void>();
    f.controls.stream = new ReadableStream({
      cancel() {
        cancelled.resolve();
      },
    });
    const held = await f.request({ method: "GET", session });
    const body = held.text();
    invalidate(f.controls, state);
    await f.notify(
      state === "revoked"
        ? "registry"
        : state === "disconnected" || state === "new consent"
          ? "oauth"
          : state === "archived" || state === "owner changed"
            ? "thread"
            : state === "project removed"
              ? "project"
              : "settings",
    );
    expect(await body).toBe("");
    await cancelled.promise;
    expect(f.requests).toHaveLength(2);
  },
);

it("closes active streams and refuses new requests when one watcher stops", async () => {
  await using f = fixture(true);
  const first = await f.request();
  const session = first.headers.get("mcp-session-id")!;
  await first.text();
  f.controls.stream = new ReadableStream();
  const body = (await f.request({ method: "GET", session })).text();
  await f.stopWatcher();
  expect(await body).toBe("");
  expect((await f.request({ session })).status).toBe(503);
});

it("keeps a stream through same-grant refresh and unrelated notifications", async () => {
  await using f = fixture(true);
  const first = await f.request();
  const session = first.headers.get("mcp-session-id")!;
  await first.text();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  f.controls.stream = new ReadableStream({
    start(value) {
      controller = value;
    },
  });
  const body = (await f.request({ method: "GET", session })).text();
  f.controls.token = "refreshed-B";
  await f.notify("oauth");
  await f.notify("settings");
  controller.enqueue(new TextEncoder().encode('data: {"method":"elicitation/create"}\n\n'));
  controller.close();
  expect(await body).toContain("elicitation/create");
  expect(f.requests).toHaveLength(2);
});

it.each(["settings", "thread", "project"] as const)(
  "keeps the committed %s revocation edge when newer state is restored",
  async (kind) => {
    await using f = fixture(true);
    const first = await f.request();
    const session = first.headers.get("mcp-session-id")!;
    await first.text();
    f.controls.stream = new ReadableStream();
    const body = (await f.request({ method: "GET", session })).text();
    if (kind === "settings") f.controls.enabled = false;
    if (kind === "thread") f.controls.archived = true;
    if (kind === "project") f.controls.projectExists = false;
    const notification = f.notify(kind);
    f.controls.enabled = true;
    f.controls.archived = false;
    f.controls.projectExists = true;
    await notification;
    expect(await body).toBe("");
    expect((await f.request({ session })).status).toBe(404);
  },
);

it.each(["thread.deleted", "thread.provider-switched"] as const)(
  "keeps %s even if the latest projection becomes usable again",
  async (type) => {
    await using f = fixture(true);
    const first = await f.request();
    const session = first.headers.get("mcp-session-id")!;
    await first.text();
    f.controls.stream = new ReadableStream();
    const body = (await f.request({ method: "GET", session })).text();
    await f.notify("thread", type);
    expect(await body).toBe("");
    expect((await f.request({ session })).status).toBe(404);
  },
);

it("closes streams and refuses entry after a watcher fails", async () => {
  await using f = fixture(true);
  const first = await f.request();
  const session = first.headers.get("mcp-session-id")!;
  await first.text();
  f.controls.stream = new ReadableStream();
  const body = (await f.request({ method: "GET", session })).text();
  await f.failWatcher();
  expect(await body).toBe("");
  expect((await f.request({ session })).status).toBe(503);
});

it("does not revalidate all sessions for routine thread events", async () => {
  await using f = fixture(true);
  const first = await f.request();
  await first.text();
  const before = f.controls.settingsReads;
  await f.notify("thread", "thread.visited");
  const session = first.headers.get("mcp-session-id")!;
  f.controls.stream = new ReadableStream();
  const body = (await f.request({ method: "GET", session })).text();
  await f.notify("thread", "thread.deleted");
  await body;
  expect(f.controls.settingsReads - before).toBe(2);
});

it("also fences new server requests on an already-open POST response stream", async () => {
  await using f = fixture(true);
  const first = await f.request();
  const session = first.headers.get("mcp-session-id")!;
  await first.text();
  const cancelled = Promise.withResolvers<void>();
  f.controls.stream = new ReadableStream({
    cancel() {
      cancelled.resolve();
    },
  });
  const body = (
    await f.request({ session, body: '{"jsonrpc":"2.0","id":2,"method":"tools/call"}' })
  ).text();
  f.controls.connected = false;
  await f.notify("oauth");
  expect(await body).toBe("");
  await cancelled.promise;
  expect(f.requests).toHaveLength(2);
});

it.each(["initialize", "tools/call"])(
  "interrupts an in-flight %s header wait on revocation without replay",
  async (method) => {
    await using f = fixture(true);
    let session: string | undefined;
    if (method === "tools/call") {
      const first = await f.request();
      session = first.headers.get("mcp-session-id")!;
      await first.text();
    }
    const started = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    f.controls.onUpstream = () => started.resolve();
    f.controls.headers = () =>
      Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => cancelled.resolve())));
    const request = f.request({
      ...(session === undefined ? {} : { session }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method }),
    });
    await started.promise;
    f.controls.revoked = true;
    await f.notify("registry");
    expect((await request).status).toBe(502);
    await cancelled.promise;
    expect(f.requests).toHaveLength(method === "initialize" ? 1 : 2);
  },
);
