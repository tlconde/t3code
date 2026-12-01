import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  SharedMcpOAuthTarget,
  SharedMcpOAuthStartResult,
  SharedMcpOAuthStatus,
  SharedMcpOAuthCompleteInput,
  SharedMcpOAuthAttemptInput,
  SharedMcpOAuthConnectionInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as SharedMcpOAuth from "../../../mcpApps/SharedMcpOAuth.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    SharedMcpOAuth.SharedMcpOAuth,
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    Project.ProjectService,
  ],
};
const environmentId = OrchestratorMcpEnvironmentTarget;
const Status = Tool.make("t3_mcp_auth_status", {
  ...shared,
  description:
    "Read shared HTTP MCP sign-in status. No login, refresh or provider session is started. Omit projectId for the environment's definition.",
  parameters: Schema.Struct({ ...SharedMcpOAuthTarget.fields, environmentId }),
  success: SharedMcpOAuthStatus,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const SignIn = Tool.make("t3_mcp_auth_sign_in", {
  ...shared,
  description:
    "Sign a configured HTTP MCP server into T3 for supported providers. Start returns the owner's normal consent link; it does not approve it. Complete with the exact returned connectionId/attemptId and final callback URL. Cancel ends that attempt. Never import another provider's credentials. Existing native connections stay separate.",
  parameters: Schema.Struct({
    environmentId,
    request: Schema.Union([
      Schema.Struct({ action: Schema.Literal("start"), ...SharedMcpOAuthTarget.fields }),
      Schema.Struct({ action: Schema.Literal("complete"), ...SharedMcpOAuthCompleteInput.fields }),
      Schema.Struct({ action: Schema.Literal("cancel"), ...SharedMcpOAuthAttemptInput.fields }),
    ]),
  }),
  success: Schema.Union([SharedMcpOAuthStartResult, SharedMcpOAuthStatus]),
}).annotate(Tool.Destructive, true);

const Disconnect = Tool.make("t3_mcp_auth_disconnect", {
  ...shared,
  description:
    "Disconnect this exact shared MCP grant in T3. Future sessions receive no shared credential. This does not revoke already-issued upstream tokens or alter provider-owned sign-ins.",
  parameters: Schema.Struct({ ...SharedMcpOAuthConnectionInput.fields, environmentId }),
  success: SharedMcpOAuthStatus,
}).annotate(Tool.Destructive, true);

export const SharedMcpOAuthToolkit = Toolkit.make(Status, SignIn, Disconnect);
