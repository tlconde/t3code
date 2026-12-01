import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  McpServerName,
  ProjectId,
  ThreadId,
  SharedMcpOAuthError,
  type SharedMcpOAuthTarget,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Config from "../config.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import * as Settings from "../serverSettings.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as Protocol from "./SharedMcpOAuthProtocol.ts";
import * as Shared from "./SharedMcpOAuth.ts";
import { HttpClient, HttpClientResponse, HttpServerRequest } from "effect/http";
import * as Proxy from "../mcp/SharedMcpProxy.ts";
import * as Registry from "../mcp/McpSessionRegistry.ts";
import * as Projection from "../orchestration-v2/ProjectionStore.ts";
import * as Projects from "../project/ProjectService.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";

const target = { name: McpServerName.make("hq") };
const resource = "https://mcp.example.test/mcp?intent=one";
const transport = { type: "http" as const, url: resource, headers: [] };
const config = Config.layerTest(process.cwd(), { prefix: "shared-oauth-test-" });
const base = Layer.mergeAll(
  Settings.layerTest({ mcpServers: { hq: { enabled: true, transport } } }),
  config,
  Secrets.layer.pipe(Layer.provide(config)),
  Layer.succeed(Environment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("synthetic")),
  }),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const fixture = Effect.gen(function* () {
  const attempts: Array<{ state: string; redirectUri: string }> = [];
  let exchanges = 0;
  let issuerRequired = false;
  let exchangeWait: Effect.Effect<void> = Effect.void;
  const exchangeEntered = yield* Deferred.make<void>();
  let refreshes = 0;
  let refuseRefresh = false;
  let refreshWait: Effect.Effect<void> = Effect.void;
  const refreshEntered = yield* Deferred.make<void>();
  const protocol = Protocol.SharedMcpOAuthProtocol.of({
    begin: ({ resource: uri, redirectUri, state }) =>
      Effect.sync(() => {
        attempts.push({ state, redirectUri });
        return {
          binding: {
            resource: uri,
            issuer: "https://auth.example.test",
            redirectUri,
            metadata: {
              issuer: "https://auth.example.test",
              authorization_endpoint: "https://auth.example.test/authorize",
              token_endpoint: "https://auth.example.test/token",
              response_types_supported: ["code"],
              authorization_response_iss_parameter_supported: issuerRequired,
            },
            client: { client_id: "synthetic-client", redirect_uris: [redirectUri] },
          },
          verifier: "synthetic-verifier",
          authorizationUrl: `https://auth.example.test/authorize?state=${state}`,
        };
      }),
    exchange: () =>
      Effect.gen(function* () {
        exchanges++;
        yield* Deferred.succeed(exchangeEntered, undefined);
        yield* exchangeWait;
        return {
          access_token: "synthetic-access",
          refresh_token: "synthetic-refresh",
          token_type: "Bearer",
          expires_in: 120,
        };
      }),
    refresh: (_binding, token) =>
      Effect.gen(function* () {
        refreshes++;
        assert.equal(token, "synthetic-refresh");
        yield* Deferred.succeed(refreshEntered, undefined);
        yield* refreshWait;
        if (refuseRefresh) return yield* new SharedMcpOAuthError({ reason: "protocol" });
        return {
          access_token: "synthetic-rotated",
          refresh_token: "synthetic-refresh-2",
          token_type: "Bearer",
          expires_in: 120,
        };
      }),
  });
  const create = Layer.build(Shared.layer).pipe(
    Effect.map((context) => Context.get(context, Shared.SharedMcpOAuth)),
    Effect.provideService(Protocol.SharedMcpOAuthProtocol, protocol),
  );
  const service = yield* create;
  const callback = () => {
    const attempt = attempts.at(-1)!;
    return `${attempt.redirectUri}?state=${attempt.state}&code=synthetic-code&iss=${encodeURIComponent("https://auth.example.test")}`;
  };
  const connect = Effect.fnUntraced(function* (at: SharedMcpOAuthTarget = target) {
    const started = yield* service.start(at);
    assert.isNotNull(started.connectionId);
    assert.isNotNull(started.attemptId);
    const input = {
      ...at,
      connectionId: started.connectionId!,
      attemptId: started.attemptId!,
      callbackUrl: callback(),
    };
    yield* service.complete(input);
    return input;
  });
  return {
    service,
    create,
    connect,
    callback,
    attempts,
    requireIssuer: () => {
      issuerRequired = true;
    },
    blockExchange: (wait: Effect.Effect<void>) => {
      exchangeWait = wait;
    },
    exchangeEntered,
    counts: () => ({ exchanges, refreshes }),
    refuseRefresh: () => {
      refuseRefresh = true;
    },
    blockRefresh: (wait: Effect.Effect<void>) => {
      refreshWait = wait;
    },
    refreshEntered,
  };
});

it.effect.each(["refused", "missing", "interrupted"] as const)(
  "terminal refresh %s ends the grant without replaying",
  (ending) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const connected = yield* f.connect();
      const store = yield* Secrets.ServerSecretStore;
      const key = `mcp-oauth-${connected.connectionId}`;
      if (ending === "missing") {
        const envelope = JSON.parse(
          new TextDecoder().decode(Option.getOrThrow(yield* store.get(key))),
        );
        delete envelope.tokens.refresh_token;
        yield* store.set(key, new TextEncoder().encode(JSON.stringify(envelope)));
      }
      yield* TestClock.adjust("100 seconds");
      if (ending === "interrupted") {
        f.blockRefresh(Effect.never);
        const refreshing = yield* f.service
          .resolve(target, connected.connectionId)
          .pipe(Effect.forkChild);
        yield* Deferred.await(f.refreshEntered);
        assert.isTrue(
          yield* f.service.isCurrentGrant(target, connected.connectionId, connected.attemptId),
        );
        yield* Fiber.interrupt(refreshing);
      } else {
        if (ending === "refused") f.refuseRefresh();
        assert.isTrue(Option.isNone(yield* f.service.resolve(target, connected.connectionId)));
      }
      assert.isFalse(
        yield* f.service.isCurrentGrant(target, connected.connectionId, connected.attemptId),
      );
      const envelope = JSON.parse(
        new TextDecoder().decode(Option.getOrThrow(yield* store.get(key))),
      );
      assert.equal(envelope.state, "reauth_required");
      assert.notProperty(envelope, "tokens");
      const fresh = yield* f.create;
      assert.isFalse(
        yield* fresh.isCurrentGrant(target, connected.connectionId, connected.attemptId),
      );
      assert.isTrue(Option.isNone(yield* fresh.resolve(target, connected.connectionId)));
      assert.equal(f.counts().refreshes, ending === "missing" ? 0 : 1);
    }).pipe(Effect.provide(base)),
);

it.effect("connection changes are delivered only after the envelope write commits", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const connected = yield* f.connect();
    const store = yield* Secrets.ServerSecretStore;
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const service = yield* f.create.pipe(
      Effect.provideService(Secrets.ServerSecretStore, {
        ...store,
        set: (name, value) =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(store.set(name, value)),
          ),
      }),
    );
    const events: string[] = [];
    const changes = yield* service.subscribeChanges;
    const changed = yield* changes.pipe(
      Stream.take(1),
      Stream.runForEach((id) =>
        Effect.sync(() => {
          events.push(id);
        }),
      ),
      Effect.forkChild,
    );
    const disconnecting = yield* service.disconnect(connected).pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    assert.deepEqual(events, []);
    assert.isTrue(
      yield* service.isCurrentGrant(target, connected.connectionId, connected.attemptId),
    );
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(disconnecting);
    yield* Fiber.join(changed);
    assert.deepEqual(events, [connected.connectionId]);
    assert.isFalse(
      yield* service.isCurrentGrant(target, connected.connectionId, connected.attemptId),
    );
  }).pipe(Effect.provide(base)),
);

it.effect("closing the OAuth owner ends its change subscriptions", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const scope = yield* Scope.make();
    const service = yield* f.create.pipe(Effect.provideService(Scope.Scope, scope));
    const changes = yield* service.subscribeChanges;
    const listener = yield* changes.pipe(Stream.runCollect, Effect.forkChild);
    yield* Scope.close(scope, Exit.void);
    const result = yield* Fiber.join(listener);
    assert.deepEqual(result, []);
  }).pipe(Effect.provide(base)),
);

it.effect.each(["refused", "interrupted", "save_failed"] as const)(
  "refresh %s wakes subscribers and fails closed even when terminal persistence fails",
  (ending) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const connected = yield* f.connect();
      const store = yield* Secrets.ServerSecretStore;
      const service = yield* f.create.pipe(
        Effect.provideService(Secrets.ServerSecretStore, {
          ...store,
          set: (name, value) => {
            const envelope = JSON.parse(new TextDecoder().decode(value));
            return envelope.state === "reauth_required" ||
              (ending === "save_failed" && envelope.tokens?.access_token === "synthetic-rotated")
              ? Effect.fail(
                  new Secrets.SecretStorePersistError({
                    resource: "synthetic-terminal",
                    cause: new Error("Synthetic storage refusal"),
                  }),
                )
              : store.set(name, value);
          },
        }),
      );
      const markerSeen = yield* Deferred.make<void>();
      const events: string[] = [];
      const stream = yield* service.subscribeChanges;
      const watched = yield* stream.pipe(
        Stream.take(2),
        Stream.runForEach((id) =>
          Effect.sync(() => {
            events.push(id);
          }).pipe(Effect.andThen(Deferred.succeed(markerSeen, undefined))),
        ),
        Effect.forkChild,
      );
      const release = yield* Deferred.make<void>();
      f.blockRefresh(Deferred.await(release));
      if (ending === "refused") f.refuseRefresh();
      yield* TestClock.adjust("100 seconds");
      const refreshing = yield* service
        .resolve(target, connected.connectionId)
        .pipe(Effect.forkChild);
      yield* Deferred.await(f.refreshEntered);
      yield* Deferred.await(markerSeen);
      assert.isTrue(
        yield* service.isCurrentGrant(target, connected.connectionId, connected.attemptId),
      );
      if (ending === "interrupted") yield* Fiber.interrupt(refreshing);
      else {
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.await(refreshing);
      }
      yield* Fiber.join(watched);
      assert.deepEqual(events, [connected.connectionId, connected.connectionId]);
      const envelope = JSON.parse(
        new TextDecoder().decode(
          Option.getOrThrow(yield* store.get(`mcp-oauth-${connected.connectionId}`)),
        ),
      );
      assert.equal(envelope.state, "refreshing");
      assert.notProperty(envelope, "tokens");
      assert.isFalse(
        yield* service.isCurrentGrant(target, connected.connectionId, connected.attemptId),
      );
      const fresh = yield* f.create;
      assert.isFalse(
        yield* fresh.isCurrentGrant(target, connected.connectionId, connected.attemptId),
      );
      assert.isTrue(Option.isNone(yield* fresh.resolve(target, connected.connectionId)));
      assert.equal(f.counts().refreshes, 1);
    }).pipe(Effect.provide(base)),
);

it.effect(
  "one consent survives new service instances and never exposes tokens in public status",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      assert.equal((yield* f.service.status(target)).state, "unmanaged");
      const connected = yield* f.connect();
      const reopened = yield* f.create;
      const state = yield* reopened.status(target);
      assert.equal(state.state, "connected");
      assert.notInclude(JSON.stringify(state), "synthetic-access");
      assert.equal(
        Option.getOrNull(yield* reopened.resolve(target, connected.connectionId)),
        "synthetic-access",
      );
      const same = yield* reopened.start(target);
      assert.isNull(same.authorizationUrl);
      assert.deepEqual(f.counts(), { exchanges: 1, refreshes: 0 });
    }).pipe(Effect.provide(base)),
);

it.effect(
  "wrong callbacks do not consume pending consent; identical completion does not exchange twice",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const start = yield* f.service.start(target);
      assert.deepEqual(yield* f.service.start(target), start);
      const input = {
        ...target,
        connectionId: start.connectionId!,
        attemptId: start.attemptId!,
        callbackUrl: f.callback(),
      };
      for (const url of [
        input.callbackUrl + "&code=duplicate",
        input.callbackUrl.replace("synthetic-code", ""),
        input.callbackUrl.replace(
          "iss=https%3A%2F%2Fauth.example.test",
          "iss=https%3A%2F%2Fother.test",
        ),
        input.callbackUrl + "&error=",
      ]) {
        const error = yield* f.service.complete({ ...input, callbackUrl: url }).pipe(Effect.flip);
        assert.equal(error.reason, "invalid_callback");
      }
      yield* Effect.all([f.service.complete(input), f.service.complete(input)], {
        concurrency: "unbounded",
      });
      assert.equal(f.counts().exchanges, 1);
    }).pipe(Effect.provide(base)),
);

it.effect(
  "expired and cancelled attempts cannot complete; pending consent does not survive restart",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const first = yield* f.service.start(target);
      yield* f.service.cancel({
        ...target,
        connectionId: first.connectionId!,
        attemptId: first.attemptId!,
      });
      assert.equal(
        (yield* f.service
          .complete({
            ...target,
            connectionId: first.connectionId!,
            attemptId: first.attemptId!,
            callbackUrl: f.callback(),
          })
          .pipe(Effect.flip)).reason,
        "expired",
      );
      const second = yield* f.service.start(target);
      const fresh = yield* f.create;
      assert.equal(
        (yield* fresh
          .complete({
            ...target,
            connectionId: second.connectionId!,
            attemptId: second.attemptId!,
            callbackUrl: f.callback(),
          })
          .pipe(Effect.flip)).reason,
        "expired",
      );
      yield* TestClock.adjust("11 minutes");
      assert.equal((yield* f.service.status(target)).state, "signed_out");
      assert.equal(
        (yield* f.service
          .complete({
            ...target,
            connectionId: second.connectionId!,
            attemptId: second.attemptId!,
            callbackUrl: f.callback(),
          })
          .pipe(Effect.flip)).reason,
        "expired",
      );
      assert.equal(f.counts().exchanges, 0);
    }).pipe(Effect.provide(base)),
);

it.effect("concurrent chats share one rotating refresh and restart keeps its replacement", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const connected = yield* f.connect();
    yield* TestClock.adjust("100 seconds");
    const done = yield* Deferred.make<void>();
    f.blockRefresh(Deferred.await(done));
    const one = yield* f.service.resolve(target, connected.connectionId).pipe(Effect.forkChild);
    yield* Deferred.await(f.refreshEntered);
    const two = yield* f.service.resolve(target, connected.connectionId).pipe(Effect.forkChild);
    yield* Deferred.succeed(done, undefined);
    for (const fiber of [one, two])
      assert.equal(Option.getOrNull(yield* Fiber.join(fiber)), "synthetic-rotated");
    const fresh = yield* f.create;
    assert.equal(
      Option.getOrNull(yield* fresh.resolve(target, connected.connectionId)),
      "synthetic-rotated",
    );
    assert.equal(f.counts().refreshes, 1);
  }).pipe(Effect.provide(base)),
);

it.effect("a lost rotating response is durable and never replays the old refresh token", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const connected = yield* f.connect();
    f.refuseRefresh();
    yield* TestClock.adjust("100 seconds");
    assert.isTrue(Option.isNone(yield* f.service.resolve(target, connected.connectionId)));
    const fresh = yield* f.create;
    assert.isTrue(Option.isNone(yield* fresh.resolve(target, connected.connectionId)));
    assert.equal((yield* fresh.status(target)).state, "reauth_required");
    assert.equal(f.counts().refreshes, 1);
  }).pipe(Effect.provide(base)),
);

it.effect("delete/recreate and project overrides cannot borrow an old grant", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const settings = yield* Settings.ServerSettingsService;
    const connected = yield* f.connect();
    const captured = (yield* settings.getSettings).mcpServers.hq!;
    yield* settings.updateSettings({ mcpServers: { hq: null } });
    yield* settings.updateSettings({ mcpServers: { hq: captured } });
    assert.equal((yield* f.service.status(target)).state, "unmanaged");
    assert.equal(
      (yield* f.service.resolve(target, connected.connectionId).pipe(Effect.flip)).reason,
      "changed",
    );
    const next = yield* f.connect();
    assert.notEqual(next.connectionId, connected.connectionId);
    const projectId = ProjectId.make("synthetic-project");
    yield* settings.updateProjectMcpServer(projectId, target.name, {
      enabled: true,
      transport: (yield* settings.getSettings).mcpServers.hq!.transport,
    });
    assert.equal((yield* f.service.status({ ...target, projectId })).state, "unmanaged");
    const project = yield* f.connect({ ...target, projectId });
    assert.notEqual(project.connectionId, next.connectionId);
  }).pipe(Effect.provide(base)),
);

it.effect(
  "disconnect keeps managed mode but prevents future credentials and old callback reuse",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const connected = yield* f.connect();
      yield* f.service.disconnect(connected);
      assert.equal((yield* f.service.status(target)).state, "signed_out");
      assert.isTrue(Option.isNone(yield* f.service.resolve(target, connected.connectionId)));
      assert.equal((yield* f.service.complete(connected).pipe(Effect.flip)).reason, "expired");
    }).pipe(Effect.provide(base)),
);

it.effect("settings replacement during exchange cannot attach the late result", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const settings = yield* Settings.ServerSettingsService;
    const started = yield* f.service.start(target);
    const done = yield* Deferred.make<void>();
    f.blockExchange(Deferred.await(done));
    const completing = yield* f.service
      .complete({
        ...target,
        connectionId: started.connectionId!,
        attemptId: started.attemptId!,
        callbackUrl: f.callback(),
      })
      .pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(f.exchangeEntered);
    yield* settings.updateSettings({
      mcpServers: {
        hq: {
          enabled: true,
          transport: { ...transport, url: "https://mcp.example.test/mcp?intent=two" },
        },
      },
    });
    yield* Deferred.succeed(done, undefined);
    assert.equal((yield* Fiber.join(completing)).reason, "changed");
    assert.equal(f.counts().exchanges, 1);
  }).pipe(Effect.provide(base)),
);

it.effect("a crash marker stays unusable and disconnect clears credential material", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const connected = yield* f.connect();
    const secrets = yield* Secrets.ServerSecretStore;
    const key = `mcp-oauth-${connected.connectionId}`;
    const bytes = Option.getOrThrow(yield* secrets.get(key));
    const record = JSON.parse(new TextDecoder().decode(bytes));
    record.state = "refreshing";
    yield* secrets.set(key, new TextEncoder().encode(JSON.stringify(record)));
    const fresh = yield* f.create;
    assert.isTrue(Option.isNone(yield* fresh.resolve(target, connected.connectionId)));
    assert.equal(f.counts().refreshes, 0);
    yield* fresh.disconnect(connected);
    const after = new TextDecoder().decode(Option.getOrThrow(yield* secrets.get(key)));
    assert.notInclude(after, "synthetic-access");
    assert.notInclude(after, "synthetic-refresh");
  }).pipe(Effect.provide(base)),
);

it.effect("explicit header authorization and interpolated resources cannot opt in", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const settings = yield* Settings.ServerSettingsService;
    for (const unsafe of [
      { ...transport, url: "https://mcp.example.test/${WORKSPACE}" },
      {
        ...transport,
        headers: [{ name: "AUTHORIZATION", value: "synthetic-explicit", sensitive: true }],
      },
    ]) {
      yield* settings.updateSettings({ mcpServers: { hq: { enabled: true, transport: unsafe } } });
      assert.equal((yield* f.service.start(target).pipe(Effect.flip)).reason, "unavailable");
    }
    assert.lengthOf(f.attempts, 0);
  }).pipe(Effect.provide(base)),
);

it.effect(
  "issuer response is required only when advertised and is always checked when present",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const started = yield* f.service.start(target);
      const callback = new URL(f.callback());
      callback.searchParams.delete("iss");
      yield* f.service.complete({
        ...target,
        connectionId: started.connectionId!,
        attemptId: started.attemptId!,
        callbackUrl: callback.href,
      });
      yield* f.service.disconnect({ ...target, connectionId: started.connectionId! });
      f.requireIssuer();
      const again = yield* f.service.start(target);
      const missing = new URL(f.callback());
      missing.searchParams.delete("iss");
      const input = {
        ...target,
        connectionId: again.connectionId!,
        attemptId: again.attemptId!,
        callbackUrl: missing.href,
      };
      assert.equal((yield* f.service.complete(input).pipe(Effect.flip)).reason, "invalid_callback");
      yield* f.service.complete({ ...input, callbackUrl: f.callback() });
      assert.equal(f.counts().exchanges, 2);
    }).pipe(Effect.provide(base)),
);

it.effect("a failed durable refresh marker sends no network request", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const connected = yield* f.connect();
    const store = yield* Secrets.ServerSecretStore;
    yield* TestClock.adjust("100 seconds");
    const denied = yield* f.create.pipe(
      Effect.provideService(Secrets.ServerSecretStore, {
        ...store,
        set: (name, value) =>
          JSON.parse(new TextDecoder().decode(value)).state === "refreshing"
            ? Effect.fail(
                new Secrets.SecretStorePersistError({
                  resource: "synthetic-marker",
                  cause: new Error("Synthetic storage refusal"),
                }),
              )
            : store.set(name, value),
      }),
    );
    assert.equal(
      (yield* denied.resolve(target, connected.connectionId).pipe(Effect.flip)).reason,
      "storage",
    );
    assert.equal(f.counts().refreshes, 0);
  }).pipe(Effect.provide(base)),
);

it.effect("failed persistence after token rotation never replays the consumed refresh token", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const connected = yield* f.connect();
    const store = yield* Secrets.ServerSecretStore;
    yield* TestClock.adjust("100 seconds");
    const denied = yield* f.create.pipe(
      Effect.provideService(Secrets.ServerSecretStore, {
        ...store,
        set: (name, value) =>
          JSON.parse(new TextDecoder().decode(value)).tokens?.access_token === "synthetic-rotated"
            ? Effect.fail(
                new Secrets.SecretStorePersistError({
                  resource: "synthetic-rotation",
                  cause: new Error("Synthetic storage refusal"),
                }),
              )
            : store.set(name, value),
      }),
    );
    assert.equal(
      (yield* denied.resolve(target, connected.connectionId).pipe(Effect.flip)).reason,
      "storage",
    );
    const fresh = yield* f.create;
    assert.isTrue(Option.isNone(yield* fresh.resolve(target, connected.connectionId)));
    assert.equal((yield* fresh.status(target)).state, "reauth_required");
    assert.equal(f.counts().refreshes, 1);
  }).pipe(Effect.provide(base)),
);

it.effect("replacement during refresh cannot publish the rotated token to a new endpoint", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const connected = yield* f.connect();
    yield* TestClock.adjust("100 seconds");
    const done = yield* Deferred.make<void>();
    f.blockRefresh(Deferred.await(done));
    const refreshing = yield* f.service
      .resolve(target, connected.connectionId)
      .pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(f.refreshEntered);
    const settings = yield* Settings.ServerSettingsService;
    yield* settings.updateSettings({
      mcpServers: {
        hq: {
          enabled: true,
          transport: { ...transport, url: "https://mcp.example.test/mcp?intent=other" },
        },
      },
    });
    yield* Deferred.succeed(done, undefined);
    assert.equal((yield* Fiber.join(refreshing)).reason, "changed");
    assert.equal((yield* f.service.status(target)).state, "unmanaged");
  }).pipe(Effect.provide(base)),
);

it.effect(
  "an enabled-only project override inherits its environment grant without cloning it",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const connected = yield* f.connect();
      const settings = yield* Settings.ServerSettingsService;
      const projectId = ProjectId.make("synthetic-project");
      yield* settings.updateProjectMcpServer(projectId, target.name, { enabled: true });
      assert.equal(
        (yield* f.service.start({ ...target, projectId })).connectionId,
        connected.connectionId,
      );
      assert.notProperty(
        (yield* settings.getSettings).projectSettingsOverrides[projectId]!.mcpServers!.hq!,
        "transport",
      );
      assert.equal(
        Option.getOrNull(
          yield* f.service.resolve({ ...target, projectId }, connected.connectionId),
        ),
        "synthetic-access",
      );
    }).pipe(Effect.provide(base)),
);

it.effect("a copied grant envelope cannot cross environment identity", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const connected = yield* f.connect();
    const store = yield* Secrets.ServerSecretStore;
    const key = `mcp-oauth-${connected.connectionId}`;
    const value = JSON.parse(new TextDecoder().decode(Option.getOrThrow(yield* store.get(key))));
    value.environmentId = "other-synthetic-environment";
    yield* store.set(key, new TextEncoder().encode(JSON.stringify(value)));
    assert.equal(
      (yield* f.service.resolve(target, connected.connectionId).pipe(Effect.flip)).reason,
      "changed",
    );
    assert.equal(f.counts().refreshes, 0);
  }).pipe(Effect.provide(base)),
);

it.effect(
  "an unknown token lifetime stays unknown and explicit disconnect permits new consent",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const connected = yield* f.connect();
      const store = yield* Secrets.ServerSecretStore;
      const key = `mcp-oauth-${connected.connectionId}`;
      const value = JSON.parse(new TextDecoder().decode(Option.getOrThrow(yield* store.get(key))));
      delete value.tokens.expires_in;
      value.expiresAt = null;
      yield* store.set(key, new TextEncoder().encode(JSON.stringify(value)));
      yield* TestClock.adjust("10 days");
      assert.isNull((yield* f.service.status(target)).expiresAt);
      assert.equal(
        Option.getOrNull(yield* f.service.resolve(target, connected.connectionId)),
        "synthetic-access",
      );
      assert.equal(f.counts().refreshes, 0);
      yield* f.service.disconnect(connected);
      assert.isNotNull((yield* f.service.start(target)).authorizationUrl);
    }).pipe(Effect.provide(base)),
);

it.effect("a consent generation survives refresh but not disconnect and re-consent", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const connected = yield* f.connect();
    const first = Option.getOrThrow(yield* f.service.resolveGrant(target, connected.connectionId));
    assert.equal(first.accessToken, "synthetic-access");
    assert.isTrue(yield* f.service.isCurrentGrant(target, connected.connectionId, first.grantId));
    yield* TestClock.adjust("100 seconds");
    const refreshed = Option.getOrThrow(
      yield* f.service.resolveGrant(target, connected.connectionId),
    );
    assert.equal(refreshed.grantId, first.grantId);
    assert.equal(refreshed.accessToken, "synthetic-rotated");
    yield* f.service.disconnect({ ...target, connectionId: connected.connectionId });
    assert.isFalse(yield* f.service.isCurrentGrant(target, connected.connectionId, first.grantId));
    const reconnected = yield* f.connect();
    assert.equal(reconnected.connectionId, connected.connectionId);
    const next = Option.getOrThrow(yield* f.service.resolveGrant(target, reconnected.connectionId));
    assert.notEqual(next.grantId, first.grantId);
    assert.isFalse(yield* f.service.isCurrentGrant(target, connected.connectionId, first.grantId));
  }).pipe(Effect.provide(base)),
);

it.effect(
  "a retained MCP session refreshes once across concurrent requests without exporting OAuth tokens",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const connected = yield* f.connect();
      const shell = liveThreadShell(ThreadId.make("synthetic-refresh-thread"));
      const thread = idleThreadProjection(shell).thread;
      const sent: Array<{ authorization: string | undefined; session: string | undefined }> = [];
      const proxy = Context.get(
        yield* Layer.build(
          Proxy.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(Shared.SharedMcpOAuth, f.service),
                Layer.mock(Registry.McpSessionRegistry)({
                  resolve: (token) =>
                    Effect.succeed(
                      token !== "synthetic-provider-token"
                        ? undefined
                        : {
                            environmentId: EnvironmentId.make("synthetic"),
                            requestNamespace: "synthetic-session",
                            thread: {
                              threadId: thread.id,
                              providerSessionId: "synthetic-session",
                              providerInstanceId: thread.providerInstanceId,
                            },
                            client: undefined,
                            capabilities: new Set(),
                            issuedAt: 0,
                          },
                    ),
                }),
                Layer.mock(Projection.ProjectionStoreV2)({
                  getThread: () => Effect.succeed(thread),
                }),
                Layer.mock(Projects.ProjectService)({
                  getById: () =>
                    Effect.succeedSome({
                      id: thread.projectId,
                      title: "Synthetic",
                      workspaceRoot: "/synthetic",
                      defaultModelSelection: null,
                      scripts: [],
                      createdAt: "2026-01-01T00:00:00Z",
                      updatedAt: "2026-01-01T00:00:00Z",
                      deletedAt: null,
                    }),
                }),
                Layer.succeed(
                  HttpClient.HttpClient,
                  HttpClient.make((request) =>
                    Effect.sync(() => {
                      sent.push({
                        authorization: request.headers.authorization,
                        session: request.headers["mcp-session-id"],
                      });
                      assert.equal(request.url, resource);
                      return HttpClientResponse.fromWeb(
                        request,
                        new Response('{"jsonrpc":"2.0","id":1,"result":{}}', {
                          headers: {
                            "content-type": "application/json",
                            "mcp-session-id": "synthetic-upstream-session",
                          },
                        }),
                      );
                    }),
                  ),
                ),
              ),
            ),
          ),
        ),
        Proxy.SharedMcpProxy,
      );
      const request = (session?: string) =>
        HttpServerRequest.fromWeb(
          new Request(
            `http://local.example/mcp/shared/${encodeURIComponent(connected.connectionId)}`,
            {
              method: "POST",
              headers: {
                authorization: "Bearer synthetic-provider-token",
                "content-type": "application/json",
                ...(session === undefined ? {} : { "mcp-session-id": session }),
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: session === undefined ? "initialize" : "tools/list",
              }),
            },
          ),
        );
      const initialized = yield* proxy.forward(request());
      assert.equal(initialized.status, 200);
      const session = initialized.headers["mcp-session-id"]!;
      assert.notEqual(session, "synthetic-upstream-session");
      const refreshRelease = yield* Deferred.make<void>();
      f.blockRefresh(Deferred.await(refreshRelease));
      yield* TestClock.adjust("100 seconds");
      const calls = yield* Effect.all(
        [proxy.forward(request(session)), proxy.forward(request(session))],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(f.refreshEntered);
      assert.deepEqual(f.counts(), { exchanges: 1, refreshes: 1 });
      yield* Deferred.succeed(refreshRelease, undefined);
      const results = yield* Fiber.join(calls);
      assert.deepEqual(
        results.map((response) => response.status),
        [200, 200],
      );
      assert.deepEqual(sent, [
        { authorization: "Bearer synthetic-access", session: undefined },
        { authorization: "Bearer synthetic-rotated", session: "synthetic-upstream-session" },
        { authorization: "Bearer synthetic-rotated", session: "synthetic-upstream-session" },
      ]);
      assert.deepEqual(f.counts(), { exchanges: 1, refreshes: 1 });
      yield* f.service.disconnect(connected);
      yield* f.connect();
      assert.equal((yield* proxy.forward(request(session))).status, 404);
      assert.equal(sent.length, 3);
    }).pipe(Effect.provide(base)),
);
