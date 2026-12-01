import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  SharedMcpOAuthError,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { McpSchema, McpServer } from "effect/ai";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SharedMcpOAuth from "../../../mcpApps/SharedMcpOAuth.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as Handlers from "./handlers.ts";
import { SharedMcpOAuthToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:shared-oauth");
const connected = {
  connectionId: "connection:synthetic",
  state: "connected" as const,
  expiresAt: 12345,
};
const pending = {
  ...connected,
  state: "pending" as const,
  attemptId: "attempt:synthetic",
  authorizationUrl: "https://auth.example.test/authorize?state=synthetic",
};
const dependencies = (
  service: Partial<SharedMcpOAuth.SharedMcpOAuth["Service"]>,
  getThreadShell: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"] = () =>
    Effect.succeed(liveThreadShell(threadId)),
) =>
  Layer.mergeAll(
    ThreadCommandExecutor.layer,
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment:synthetic"),
      requestNamespace: "provider:synthetic",
      thread: {
        threadId,
        providerSessionId: "provider:synthetic",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({ getThreadShell }),
    Layer.mock(Project.ProjectService)({ getById: () => Effect.succeedNone }),
    Layer.mock(SharedMcpOAuth.SharedMcpOAuth)(service),
  );
const handlers = (deps: ReturnType<typeof dependencies>) =>
  McpToolAccess.HandlersLayer.layer(Handlers.layer).pipe(Layer.provideMerge(deps));

it.effect(
  "shared sign-in works without a live provider session and keeps exact completion binding",
  () => {
    const calls: unknown[] = [];
    return Effect.gen(function* () {
      const toolkit = yield* SharedMcpOAuthToolkit;
      const start = yield* toolkit
        .handle("t3_mcp_auth_sign_in", { request: { action: "start", name: "synthetic" } })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(start.at(-1)?.result).toEqual(pending);
      const completeInput = {
        action: "complete" as const,
        name: "synthetic",
        connectionId: pending.connectionId,
        attemptId: pending.attemptId,
        callbackUrl: "http://127.0.0.1:1234/callback?state=synthetic&code=synthetic",
      };
      const complete = yield* toolkit
        .handle("t3_mcp_auth_sign_in", { request: completeInput })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(complete.at(-1)?.result).toEqual(connected);
      expect(calls).toEqual([completeInput]);
    }).pipe(
      Effect.provide(
        handlers(
          dependencies({
            start: () => Effect.succeed(pending),
            complete: (input) =>
              Effect.sync(() => {
                calls.push(input);
                return connected;
              }),
          }),
        ),
      ),
    );
  },
);

it.effect("shared callback refusal exposes only the fixed error and status is passive", () =>
  Effect.gen(function* () {
    const toolkit = yield* SharedMcpOAuthToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_auth_sign_in", {
        request: {
          action: "complete",
          name: "synthetic",
          connectionId: "connection:synthetic",
          attemptId: "attempt:synthetic",
          callbackUrl: "http://127.0.0.1/callback?code=private-code",
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: "This callback does not belong to the pending MCP sign-in.",
    });
    expect(JSON.stringify(result)).not.toContain("private-code");
    const status = yield* toolkit
      .handle("t3_mcp_auth_status", { name: "synthetic" })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(status.at(-1)?.result).toEqual(connected);
  }).pipe(
    Effect.provide(
      handlers(
        dependencies({
          complete: () => Effect.fail(new SharedMcpOAuthError({ reason: "invalid_callback" })),
          status: () => Effect.succeed(connected),
        }),
      ),
    ),
  ),
);

it.effect("sign-in refuses a caller whose turn ended while waiting for the command lock", () =>
  Effect.gen(function* () {
    const caller = yield* Ref.make<OrchestrationV2ThreadShell>(liveThreadShell(threadId));
    const checked = yield* Deferred.make<void>();
    let starts = 0;
    const deps = dependencies(
      {
        start: () =>
          Effect.sync(() => {
            starts++;
            return pending;
          }),
      },
      () => Ref.get(caller).pipe(Effect.tap(() => Deferred.succeed(checked, undefined))),
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* SharedMcpOAuthToolkit;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* executor
        .withLock(
          threadId,
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const call = yield* toolkit
        .handle("t3_mcp_auth_sign_in", { request: { action: "start", name: "synthetic" } })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      yield* Deferred.await(checked);
      yield* Ref.update(caller, (shell) => ({ ...shell, activeRunId: null }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      const result = yield* Fiber.join(call);
      expect(result.at(-1)?.result).toMatchObject({ code: "parent_not_active" });
      expect(starts).toBe(0);
    }).pipe(Effect.provide(handlers(deps)));
  }),
);

it.effect.each(["start", "complete", "cancel"] as const)(
  "remote sign-in %s never silently changes the local environment",
  (action) => {
    let localStarts = 0;
    const forwarded: unknown[] = [];
    const remote = EnvironmentId.make("environment:remote");
    const local = () =>
      Effect.sync(() => {
        localStarts++;
        return pending;
      });
    const deps = dependencies({ start: local, complete: local, cancel: local });
    const registration = McpHttpServer.toolkitRegistration(
      SharedMcpOAuthToolkit,
      Handlers.layer,
    ).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(deps),
      Layer.provide(
        Layer.mock(PeerForwarding.PeerForwarding)({
          call: (_scope, tool, environmentId) =>
            Effect.sync(() => {
              forwarded.push({ name: tool.name, environmentId });
              return connected as never;
            }),
        }),
      ),
    );
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      yield* server.callTool({
        name: "t3_mcp_auth_sign_in",
        arguments: {
          environmentId: remote,
          request: {
            action,
            name: "synthetic",
            ...(action === "start"
              ? {}
              : { connectionId: "connection:synthetic", attemptId: "attempt:synthetic" }),
            ...(action === "complete"
              ? { callbackUrl: "http://127.0.0.1/callback?code=synthetic" }
              : {}),
          },
        },
      });
      expect(localStarts).toBe(0);
      expect(forwarded).toEqual([{ name: "t3_mcp_auth_sign_in", environmentId: remote }]);
    }).pipe(
      Effect.provide(registration),
      Effect.provideService(McpSchema.McpServerClient, {
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "synthetic", version: "1" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "synthetic", version: "1" },
        },
        getClient: Effect.die("unused"),
      }),
    );
  },
);

it.effect("sign-in refuses supervised callers before consent starts", () => {
  let starts = 0;
  return Effect.gen(function* () {
    const toolkit = yield* SharedMcpOAuthToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_auth_sign_in", { request: { action: "start", name: "synthetic" } })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
    expect(starts).toBe(0);
  }).pipe(
    Effect.provide(
      handlers(
        dependencies(
          {
            start: () =>
              Effect.sync(() => {
                starts++;
                return pending;
              }),
          },
          () => Effect.succeed(liveThreadShell(threadId, { runtimeMode: "approval-required" })),
        ),
      ),
    ),
  );
});
