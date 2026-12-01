import * as Schema from "effect/Schema";
import { McpServerName } from "./agentTools.ts";
import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const SharedMcpOAuthTarget = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  name: McpServerName,
});
export type SharedMcpOAuthTarget = typeof SharedMcpOAuthTarget.Type;

export const SharedMcpOAuthStatus = Schema.Struct({
  connectionId: Schema.NullOr(TrimmedNonEmptyString),
  state: Schema.Literals(["unmanaged", "signed_out", "pending", "connected", "reauth_required"]),
  expiresAt: Schema.NullOr(Schema.Number),
});
export type SharedMcpOAuthStatus = typeof SharedMcpOAuthStatus.Type;

export const SharedMcpOAuthStartResult = Schema.Struct({
  ...SharedMcpOAuthStatus.fields,
  attemptId: Schema.NullOr(TrimmedNonEmptyString),
  authorizationUrl: Schema.NullOr(TrimmedNonEmptyString),
});
export type SharedMcpOAuthStartResult = typeof SharedMcpOAuthStartResult.Type;

export const SharedMcpOAuthConnectionInput = Schema.Struct({
  ...SharedMcpOAuthTarget.fields,
  connectionId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type SharedMcpOAuthConnectionInput = typeof SharedMcpOAuthConnectionInput.Type;

export const SharedMcpOAuthAttemptInput = Schema.Struct({
  ...SharedMcpOAuthConnectionInput.fields,
  attemptId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type SharedMcpOAuthAttemptInput = typeof SharedMcpOAuthAttemptInput.Type;

export const SharedMcpOAuthCompleteInput = Schema.Struct({
  ...SharedMcpOAuthAttemptInput.fields,
  callbackUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
});
export type SharedMcpOAuthCompleteInput = typeof SharedMcpOAuthCompleteInput.Type;

export class SharedMcpOAuthError extends Schema.TaggedError<SharedMcpOAuthError>()(
  "SharedMcpOAuthError",
  {
    reason: Schema.Literals([
      "unavailable",
      "changed",
      "invalid_callback",
      "expired",
      "storage",
      "protocol",
      "reauth_required",
    ]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "changed":
        return "This MCP connection changed. Read its current state and sign in again.";
      case "invalid_callback":
        return "This callback does not belong to the pending MCP sign-in.";
      case "expired":
        return "This MCP sign-in expired or ended. Start a new sign-in.";
      case "storage":
        return "The MCP sign-in could not be saved safely. Sign in again.";
      case "reauth_required":
        return "This MCP connection needs a new sign-in.";
      case "protocol":
        return "The MCP service could not complete this sign-in.";
      case "unavailable":
        return "This configured HTTP MCP connection is not available.";
    }
  }
}
