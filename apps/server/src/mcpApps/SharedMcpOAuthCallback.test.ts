import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, McpServerName, type SharedMcpOAuthTarget } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Tracer from "effect/Tracer";
import { HttpRouter, HttpServer } from "effect/http";

import * as Config from "../config.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import * as Settings from "../serverSettings.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as Protocol from "./SharedMcpOAuthProtocol.ts";
import * as Shared from "./SharedMcpOAuth.ts";
import * as Callback from "./SharedMcpOAuthCallback.ts";

const target = { name: McpServerName.make("hq") };
const resource = "https://mcp.example.test/mcp?intent=one";
const transport = { type: "http" as const, url: resource, headers: [] };
const config = Config.layerTest(process.cwd(), { prefix: "shared-oauth-callback-" });
const base = Layer.mergeAll(
  Settings.layerTest({ mcpServers: { hq: { enabled: true, transport } } }),
  config,
  Secrets.layer.pipe(Layer.provide(config)),
  Layer.succeed(Environment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("synthetic")),
  }),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const makeClock = () => {
  let now = 1_000;
  const service: Clock.Clock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    monotonicTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
    currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
    sleep: () => Effect.void,
  };
  return {
    layer: Layer.succeed(Clock.Clock, service),
    advance: (ms: number) => {
      now += ms;
    },
  };
};

const harness = Effect.fnUntraced(function* () {
  const attempts: Array<{ state: string; redirectUri: string }> = [];
  let exchanges = 0;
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
            },
            client: { client_id: "synthetic-client", redirect_uris: [redirectUri] },
          },
          verifier: "synthetic-verifier",
          authorizationUrl: `https://auth.example.test/authorize?state=${state}`,
        };
      }),
    exchange: () =>
      Effect.sync(() => {
        exchanges++;
        return {
          access_token: "synthetic-access",
          refresh_token: "synthetic-refresh",
          token_type: "Bearer",
          expires_in: 120,
        };
      }),
    refresh: () => Effect.die("unused"),
  });
  const clock = makeClock();
  const lines: string[] = [];
  const spans: Array<Tracer.NativeSpan> = [];
  const context = yield* Layer.build(
    Shared.layer.pipe(
      Layer.provide(Layer.succeed(Protocol.SharedMcpOAuthProtocol, protocol)),
      Layer.provide(base),
    ),
  );
  const oauth = Context.get(context, Shared.SharedMcpOAuth);
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  const { handler, dispose } = HttpRouter.toWebHandler(
    Callback.layer.pipe(
      Layer.provide(Layer.succeedContext(context)),
      Layer.provide(clock.layer),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(NodeServices.layer),
      Layer.provide(HttpServer.layerServices),
      Layer.provide(
        Logger.layer(
          [
            Logger.make((entry) => {
              lines.push(Logger.formatLogFmt.log(entry));
            }),
          ],
          { mergeWithExisting: false },
        ),
      ),
    ),
    { disableLogger: false },
  );
  yield* Effect.addFinalizer(() => Effect.promise(() => dispose()));
  const traced = Context.make(Tracer.Tracer, tracer) as Context.Context<never>;
  const callback = () => {
    const attempt = attempts.at(-1)!;
    return `${attempt.redirectUri}?state=${attempt.state}&code=synthetic-code&iss=${encodeURIComponent("https://auth.example.test")}`;
  };
  const request = (url: string, method = "GET") =>
    handler(new Request(url, { method, headers: { host: new URL(url).host } }), traced);
  const start = (at: SharedMcpOAuthTarget = target) =>
    oauth.start(at).pipe(Effect.provide(clock.layer));
  return {
    oauth,
    clock,
    lines,
    spans,
    callback,
    request,
    start,
    counts: () => exchanges,
  };
});

const loggedText = (lines: ReadonlyArray<string>, spans: ReadonlyArray<Tracer.NativeSpan>) =>
  `${lines.join("\n")}\n${spans
    .map((span) =>
      [...span.attributes.entries()].map(([key, value]) => `${key}=${String(value)}`).join("&"),
    )
    .join("\n")}`;

it.effect("the callback route finishes a pending sign-in and hides the code", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* h.start();
    const code = "synthetic-code";
    const response = yield* Effect.promise(() => h.request(h.callback()));
    const body = yield* Effect.promise(() => response.text());
    assert.equal(response.status, 200);
    assert.include(body, "Signed in. You can close this tab and return to T3.");
    assert.notInclude(body, code);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    const csp = response.headers.get("content-security-policy");
    assert.isNotNull(csp);
    assert.include(csp!, "default-src 'none'");
    assert.include(csp!, "frame-ancestors 'none'");
    assert.notInclude(csp!, "'unsafe-eval'");
    assert.equal(h.counts(), 1);
    assert.equal(
      (yield* h.oauth.status(target).pipe(Effect.provide(h.clock.layer))).state,
      "connected",
    );
    const trace = loggedText(h.lines, h.spans);
    assert.notInclude(trace, code);
    assert.include(trace, "code=REDACTED");
  }),
);

it.effect("wrong, consumed, expired and replayed callbacks stay unsigned and generic", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const status = () => h.oauth.status(target).pipe(Effect.provide(h.clock.layer));
    const started = yield* h.start();
    const callback = h.callback();
    const wrong = new URL(callback);
    wrong.searchParams.set("state", "not-the-pending-state");
    const wrongResponse = yield* Effect.promise(() => h.request(wrong.href));
    const wrongBody = yield* Effect.promise(() => wrongResponse.text());
    assert.equal(wrongResponse.status, 400);
    assert.include(wrongBody, "Sign-in could not be completed.");
    assert.notInclude(wrongBody, "not-the-pending-state");
    assert.equal(h.counts(), 0);
    assert.equal((yield* status()).state, "pending");

    const probe = yield* Effect.promise(() => h.request(callback, "HEAD"));
    assert.equal(probe.status, 400);
    assert.equal(h.counts(), 0);

    const errorUrl = new URL(callback);
    errorUrl.searchParams.delete("code");
    errorUrl.searchParams.set("error", "access_denied");
    errorUrl.searchParams.set("error_description", "<script>alert(1)</script>");
    const errorResponse = yield* Effect.promise(() => h.request(errorUrl.href));
    const errorBody = yield* Effect.promise(() => errorResponse.text());
    assert.equal(errorResponse.status, 400);
    assert.include(errorBody, "Sign-in could not be completed.");
    assert.notInclude(errorBody, "<script>alert(1)</script>");
    assert.notInclude(errorBody, "access_denied");
    assert.notInclude(errorBody, "alert(1)");
    assert.equal(h.counts(), 0);
    assert.notEqual((yield* status()).state, "connected");

    const expiredStart = yield* h.start();
    assert.notEqual(expiredStart.attemptId, started.attemptId);
    const expiredUrl = h.callback();
    h.clock.advance(11 * 60 * 1000);
    const expired = yield* Effect.promise(() => h.request(expiredUrl));
    assert.equal(expired.status, 400);
    assert.equal(h.counts(), 0);

    const replayStart = yield* h.start();
    const replayUrl = h.callback();
    const first = yield* Effect.promise(() => h.request(replayUrl));
    assert.equal(first.status, 200);
    const replay = yield* Effect.promise(() => h.request(replayUrl));
    const replayBody = yield* Effect.promise(() => replay.text());
    assert.equal(replay.status, 400);
    assert.include(replayBody, "Sign-in could not be completed.");
    assert.notInclude(replayBody, "synthetic-code");
    assert.equal(h.counts(), 1);
    assert.isNotNull(replayStart.connectionId);

    yield* h.oauth
      .disconnect({ ...target, connectionId: replayStart.connectionId! })
      .pipe(Effect.provide(h.clock.layer));
    const consumedStart = yield* h.start();
    const consumedUrl = h.callback();
    yield* h.oauth
      .complete({
        ...target,
        connectionId: consumedStart.connectionId!,
        attemptId: consumedStart.attemptId!,
        callbackUrl: consumedUrl,
      })
      .pipe(Effect.provide(h.clock.layer));
    const consumed = yield* Effect.promise(() => h.request(consumedUrl));
    const consumedBody = yield* Effect.promise(() => consumed.text());
    assert.equal(consumed.status, 400);
    assert.notInclude(consumedBody, "synthetic-code");
    assert.equal(h.counts(), 2);
    const trace = loggedText(h.lines, h.spans);
    assert.notInclude(trace, "synthetic-code");
  }),
);
