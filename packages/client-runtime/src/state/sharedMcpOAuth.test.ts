import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  EnvironmentId,
  McpServerName,
  ProjectId,
  WS_METHODS,
  type AuthSessionState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { type AtomCommand, runAtomCommand } from "./runtime.ts";
import { createSharedMcpOAuthAtoms } from "./sharedMcpOAuth.ts";

const rpc = vi.hoisted(() => ({
  calls: [] as Array<{ tag: string; input: unknown }>,
  result: {} as unknown,
}));

vi.mock("../rpc/client.ts", async (original) => {
  const actual: object = await original();
  const { sync } = await import("effect/Effect");
  return {
    ...actual,
    requestGuarded: (tag: string, input: unknown) =>
      sync(() => {
        rpc.calls.push({ tag, input });
        return rpc.result;
      }),
  };
});
vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));

const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);
const env = EnvironmentId.make("target");
const runtime = Atom.runtime(
  Layer.succeed(EnvironmentRegistry, {
    run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
  } as unknown as EnvironmentRegistry["Service"]),
);
const commands = createSharedMcpOAuthAtoms(runtime);
const signedOut = {
  connectionId: "connection-1",
  state: "signed_out" as const,
  expiresAt: null,
};
const grant = (scopes: NonNullable<AuthSessionState["scopes"]>): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes,
  permissions: scopes,
});

describe("shared MCP OAuth commands", () => {
  it.effect("sends each sign-in command for a project server only when allowed", () =>
    Effect.gen(function* () {
      const registry = AtomRegistry.make();
      registry.mount(sessions(env));
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const projectId = ProjectId.make("project-a");
      const target = { name: McpServerName.make("tracker"), projectId };
      registry.set(sessions(env), AsyncResult.success(grant([AuthOrchestrationOperateScope])));
      expect(registry.get(commands.start.permissionAtom(env))).toBe(false);
      const refused = yield* Effect.promise(() =>
        runAtomCommand(registry, commands.start, { environmentId: env, input: target }),
      );
      expect(refused._tag).toBe("Failure");
      expect(rpc.calls).toEqual([]);

      registry.set(sessions(env), AsyncResult.success(grant([AuthProvidersManageScope])));
      expect(registry.get(commands.status.permissionAtom(env))).toBe(true);
      rpc.result = signedOut;
      const sent = <Input, A, E>(
        command: AtomCommand<
          { readonly environmentId: EnvironmentId; readonly input: Input },
          A,
          E
        >,
        tag: string,
        input: Input,
      ) =>
        Effect.gen(function* () {
          rpc.calls.length = 0;
          const result = yield* Effect.exit(command.run(registry, { environmentId: env, input }));
          expect(result._tag).toBe("Success");
          expect(rpc.calls).toEqual([{ tag, input }]);
        });
      yield* sent(commands.status, WS_METHODS.sharedMcpOAuthStatus, target);
      yield* sent(commands.start, WS_METHODS.sharedMcpOAuthStart, target);
      yield* sent(commands.complete, WS_METHODS.sharedMcpOAuthComplete, {
        ...target,
        connectionId: "connection-1",
        attemptId: "attempt-1",
        callbackUrl: "http://127.0.0.1/callback",
      });
      yield* sent(commands.cancel, WS_METHODS.sharedMcpOAuthCancel, {
        ...target,
        connectionId: "connection-1",
        attemptId: "attempt-1",
      });
      yield* sent(commands.disconnect, WS_METHODS.sharedMcpOAuthDisconnect, {
        ...target,
        connectionId: "connection-1",
      });
    }),
  );
});
