import {
  OrchestratorMcpFailure,
  type ProjectId,
  type SharedMcpOAuthError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SharedMcpOAuth from "../../../mcpApps/SharedMcpOAuth.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { SharedMcpOAuthToolkit } from "./tools.ts";

const failure = (error: SharedMcpOAuthError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
const requireProject = Effect.fn("SharedMcpOAuthToolkit.requireProject")(function* (
  id: ProjectId | undefined,
) {
  if (id === undefined) return;
  const project = yield* (yield* Project.ProjectService)
    .getById(id)
    .pipe(Effect.mapError(unavailable));
  if (Option.isNone(project))
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "This project is not available.",
    });
});

export const layer = McpToolAccess.toLayer(SharedMcpOAuthToolkit, {
  t3_mcp_auth_status: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      yield* requireProject(input.projectId);
      return yield* (yield* SharedMcpOAuth.SharedMcpOAuth)
        .status(input)
        .pipe(Effect.mapError(failure));
    }),
  ),
  t3_mcp_auth_sign_in: McpToolAccess.writesEnvironment(({ request: input }, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const run = Effect.gen(function* () {
        yield* check;
        yield* requireProject(input.projectId);
        const service = yield* SharedMcpOAuth.SharedMcpOAuth;
        switch (input.action) {
          case "start":
            return yield* service.start(input).pipe(Effect.mapError(failure));
          case "complete":
            return yield* service.complete(input).pipe(Effect.mapError(failure));
          case "cancel":
            return yield* service.cancel(input).pipe(Effect.mapError(failure));
        }
      });
      return yield* scope.thread === undefined
        ? run
        : executor.withLock(scope.thread.threadId, run);
    }),
  ),
  t3_mcp_auth_disconnect: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const run = Effect.gen(function* () {
        yield* check;
        yield* requireProject(input.projectId);
        return yield* (yield* SharedMcpOAuth.SharedMcpOAuth)
          .disconnect(input)
          .pipe(Effect.mapError(failure));
      });
      return yield* scope.thread === undefined
        ? run
        : executor.withLock(scope.thread.threadId, run);
    }),
  ),
});
