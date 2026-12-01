import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  SharedMcpOAuthError,
  type SharedMcpOAuthTarget,
  type SharedMcpOAuthStatus,
  type SharedMcpOAuthStartResult,
  type SharedMcpOAuthCompleteInput,
  type SharedMcpOAuthAttemptInput,
  type SharedMcpOAuthConnectionInput,
} from "@t3tools/contracts";
import { oauthCallbackUrl } from "@t3tools/shared/oauthCallback";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { base64UrlEncode } from "../auth/utils.ts";
import * as Semaphore from "effect/Semaphore";
import { z } from "zod";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Protocol from "./SharedMcpOAuthProtocol.ts";
import { sharedMcpDefinition } from "./sharedMcpOAuthSettings.ts";

const Envelope = z.object({
  version: z.literal(1),
  environmentId: z.string(),
  connectionId: z.string(),
  projectId: z.string().nullable(),
  name: z.string(),
  resource: z.string(),
  state: z.enum(["connected", "refreshing", "reauth_required", "signed_out"]),
  binding: Protocol.ProtocolBinding.optional(),
  tokens: Protocol.ProtocolTokens.optional(),
  expiresAt: z.number().nullable(),
  completedAttemptId: z.string().optional(),
});
type Envelope = z.infer<typeof Envelope>;
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isSharedMcpOAuthError = Schema.is(SharedMcpOAuthError);
/** Loopback path the browser is sent back to. The route and the redirect URI share it. */
export const SHARED_MCP_OAUTH_CALLBACK_PATH = "/oauth/shared-mcp/callback";
interface Pending {
  readonly attemptId: string;
  readonly state: string;
  readonly deadline: number;
  readonly protocol: Protocol.ProtocolAttempt;
  readonly target: SharedMcpOAuthTarget;
}

export class SharedMcpOAuth extends Context.Service<
  SharedMcpOAuth,
  {
    /** Authorization may have changed: a committed write or a refresh lifecycle ending. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<string>, never, Scope.Scope>;
    readonly status: (
      target: SharedMcpOAuthTarget,
    ) => Effect.Effect<SharedMcpOAuthStatus, SharedMcpOAuthError>;
    readonly start: (
      target: SharedMcpOAuthTarget,
    ) => Effect.Effect<SharedMcpOAuthStartResult, SharedMcpOAuthError>;
    readonly complete: (
      input: SharedMcpOAuthCompleteInput,
    ) => Effect.Effect<SharedMcpOAuthStatus, SharedMcpOAuthError>;
    /**
     * Completes the pending attempt whose `state` is in this callback URL.
     * State, PKCE and resource checks stay in `complete`. True only when that
     * attempt is now connected.
     */
    readonly completeCallback: (callbackUrl: string) => Effect.Effect<boolean>;
    readonly cancel: (
      input: SharedMcpOAuthAttemptInput,
    ) => Effect.Effect<SharedMcpOAuthStatus, SharedMcpOAuthError>;
    readonly disconnect: (
      input: SharedMcpOAuthConnectionInput,
    ) => Effect.Effect<SharedMcpOAuthStatus, SharedMcpOAuthError>;
    readonly resolve: (
      target: SharedMcpOAuthTarget,
      connectionId: string,
    ) => Effect.Effect<Option.Option<string>, SharedMcpOAuthError>;
    readonly resolveGrant: (
      target: SharedMcpOAuthTarget,
      connectionId: string,
    ) => Effect.Effect<
      Option.Option<{ readonly accessToken: string; readonly grantId: string }>,
      SharedMcpOAuthError
    >;
    readonly isCurrentGrant: (
      target: SharedMcpOAuthTarget,
      connectionId: string,
      grantId: string,
    ) => Effect.Effect<boolean, SharedMcpOAuthError>;
  }
>()("t3/mcpApps/SharedMcpOAuth") {}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const settings = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const protocol = yield* Protocol.SharedMcpOAuthProtocol;
  const config = yield* ServerConfig.ServerConfig;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* identity.getEnvironmentId;
  const changes = yield* PubSub.unbounded<string>();
  yield* Effect.addFinalizer(() => PubSub.shutdown(changes));
  const activeRefreshes = new Set<string>();
  const pending = new Map<string, Pending>();
  const locks = new Map<string, Semaphore.Semaphore>();
  const withLock = <A, E, R>(id: string, operation: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      let lock = locks.get(id);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(id, lock);
      }
      return lock.withPermits(1)(operation);
    });
  const key = (id: string) => `mcp-oauth-${id}`;
  const read = Effect.fn("SharedMcpOAuth.read")(function* (id: string) {
    const stored = yield* secrets
      .get(key(id))
      .pipe(Effect.mapError(() => new SharedMcpOAuthError({ reason: "storage" })));
    if (Option.isNone(stored)) return undefined;
    const decoded = yield* decodeJson(new TextDecoder().decode(stored.value)).pipe(
      Effect.mapError(() => new SharedMcpOAuthError({ reason: "storage" })),
    );
    return yield* Effect.try({
      try: () => Envelope.parse(decoded),
      catch: () => new SharedMcpOAuthError({ reason: "storage" }),
    });
  });
  const write = Effect.fn("SharedMcpOAuth.write")((envelope: Envelope) =>
    secrets
      .set(key(envelope.connectionId), new TextEncoder().encode(JSON.stringify(envelope)))
      .pipe(
        Effect.mapError(() => new SharedMcpOAuthError({ reason: "storage" })),
        Effect.andThen(PubSub.publish(changes, envelope.connectionId)),
        Effect.asVoid,
        Effect.uninterruptible,
      ),
  );
  const definition = Effect.fn("SharedMcpOAuth.definition")(function* (
    target: SharedMcpOAuthTarget,
    expected?: string,
  ) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(() => new SharedMcpOAuthError({ reason: "unavailable" })),
    );
    const found = sharedMcpDefinition(current, target);
    if (
      found === undefined ||
      found.transport.url.includes("${") ||
      found.transport.headers.some((header) => header.name.toLowerCase() === "authorization")
    )
      return yield* new SharedMcpOAuthError({ reason: "unavailable" });
    if (expected !== undefined && found.transport.oauth?.connectionId !== expected)
      return yield* new SharedMcpOAuthError({ reason: "changed" });
    return found;
  });
  const checkedRead = Effect.fn("SharedMcpOAuth.checkedRead")(function* (
    target: SharedMcpOAuthTarget,
    id: string,
  ) {
    const found = yield* definition(target, id);
    const envelope = yield* read(id);
    if (
      envelope !== undefined &&
      (envelope.connectionId !== id ||
        envelope.environmentId !== environmentId ||
        envelope.projectId !== (found.target.projectId ?? null) ||
        envelope.name !== found.target.name ||
        envelope.resource !== found.transport.url)
    )
      return yield* new SharedMcpOAuthError({ reason: "changed" });
    return { found, envelope };
  });
  const view = (id: string, envelope: Envelope | undefined, now: number): SharedMcpOAuthStatus => {
    const attempt = pending.get(id);
    if (attempt !== undefined && attempt.deadline <= now) pending.delete(id);
    return {
      connectionId: id,
      state:
        attempt !== undefined && attempt.deadline > now
          ? "pending"
          : envelope?.state === "refreshing"
            ? "reauth_required"
            : (envelope?.state ?? "signed_out"),
      expiresAt: envelope?.state === "connected" ? envelope.expiresAt : null,
    };
  };
  const status = Effect.fn("SharedMcpOAuth.status")(function* (target: SharedMcpOAuthTarget) {
    const found = yield* definition(target);
    const id = found.transport.oauth?.connectionId;
    if (id === undefined)
      return { connectionId: null, state: "unmanaged" as const, expiresAt: null };
    const { envelope } = yield* checkedRead(target, id);
    return view(id, envelope, yield* Clock.currentTimeMillis);
  });
  const expiry = (tokens: Protocol.ProtocolTokens, now: number) =>
    tokens.expires_in === undefined ? null : now + tokens.expires_in * 1000;
  const saveTokens = Effect.fn("SharedMcpOAuth.saveTokens")(function* (
    target: SharedMcpOAuthTarget,
    prior: Envelope,
    binding: Protocol.ProtocolBinding,
    tokens: Protocol.ProtocolTokens,
    completedAttemptId?: string,
  ) {
    if (
      tokens.token_type.toLowerCase() !== "bearer" ||
      !tokens.access_token ||
      (tokens.expires_in !== undefined &&
        (!Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0))
    )
      return yield* new SharedMcpOAuthError({ reason: "protocol" });
    const next: Envelope = {
      ...prior,
      state: "connected",
      binding,
      tokens,
      expiresAt: expiry(tokens, yield* Clock.currentTimeMillis),
      ...(completedAttemptId === undefined ? {} : { completedAttemptId }),
    };
    yield* settings
      .withSettingsSnapshot((snapshot) =>
        Effect.gen(function* () {
          const current = sharedMcpDefinition(snapshot, target);
          if (
            current?.transport.oauth?.connectionId !== prior.connectionId ||
            current.transport.url !== prior.resource
          )
            return yield* new SharedMcpOAuthError({ reason: "changed" });
          yield* write(next);
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          isSharedMcpOAuthError(error) ? error : new SharedMcpOAuthError({ reason: "storage" }),
        ),
      );
    return next;
  });
  const start = Effect.fn("SharedMcpOAuth.start")(function* (target: SharedMcpOAuthTarget) {
    yield* definition(target);
    yield* settings
      .enableMcpOAuth(target)
      .pipe(Effect.mapError(() => new SharedMcpOAuthError({ reason: "unavailable" })));
    const found = yield* definition(target);
    const id = found.transport.oauth!.connectionId;
    return yield* withLock(
      id,
      Effect.gen(function* () {
        const { found: current, envelope } = yield* checkedRead(target, id);
        const now = yield* Clock.currentTimeMillis;
        const active = pending.get(id);
        if (active !== undefined && active.deadline > now)
          return {
            ...view(id, envelope, now),
            attemptId: active.attemptId,
            authorizationUrl: active.protocol.authorizationUrl,
          };
        pending.delete(id);
        if (
          envelope?.state === "connected" &&
          (envelope.expiresAt === null || envelope.expiresAt > now + 30_000)
        )
          return { ...view(id, envelope, now), attemptId: null, authorizationUrl: null };
        const attemptId = yield* random.uuidV4();
        const state = base64UrlEncode(yield* random.randomBytes(32));
        const redirectUri = `http://127.0.0.1:${config.port > 0 ? config.port : 3773}${SHARED_MCP_OAUTH_CALLBACK_PATH}`;
        const result = yield* protocol.begin({
          resource: current.transport.url,
          redirectUri,
          state,
        });
        yield* definition(target, id);
        pending.set(id, { attemptId, state, deadline: now + 600_000, protocol: result, target });
        return {
          connectionId: id,
          state: "pending" as const,
          expiresAt: null,
          attemptId,
          authorizationUrl: result.authorizationUrl,
        };
      }),
    );
  });
  const complete = Effect.fn("SharedMcpOAuth.complete")((input: SharedMcpOAuthCompleteInput) =>
    withLock(
      input.connectionId,
      Effect.gen(function* () {
        const { found, envelope } = yield* checkedRead(input, input.connectionId);
        if (envelope?.state === "connected" && envelope.completedAttemptId === input.attemptId)
          return view(input.connectionId, envelope, yield* Clock.currentTimeMillis);
        const attempt = pending.get(input.connectionId);
        if (
          attempt === undefined ||
          attempt.attemptId !== input.attemptId ||
          attempt.deadline <= (yield* Clock.currentTimeMillis)
        )
          return yield* new SharedMcpOAuthError({ reason: "expired" });
        const callback = yield* Effect.try({
          try: () => {
            const parsed = oauthCallbackUrl(
              input.callbackUrl,
              attempt.protocol.binding.redirectUri,
              attempt.state,
            );
            const issuers = parsed.searchParams.getAll("iss");
            if (
              issuers.length > 1 ||
              (issuers.length === 1 && issuers[0] !== attempt.protocol.binding.issuer) ||
              (issuers.length === 0 &&
                attempt.protocol.binding.metadata.authorization_response_iss_parameter_supported ===
                  true)
            )
              throw new Error("Wrong issuer");
            return parsed;
          },
          catch: () => new SharedMcpOAuthError({ reason: "invalid_callback" }),
        });
        pending.delete(input.connectionId);
        if (callback.searchParams.has("error"))
          return view(input.connectionId, envelope, yield* Clock.currentTimeMillis);
        const prior: Envelope = {
          version: 1,
          environmentId,
          connectionId: input.connectionId,
          projectId: found.target.projectId ?? null,
          name: found.target.name,
          resource: found.transport.url,
          state: "reauth_required",
          expiresAt: null,
        };
        yield* write(prior);
        const tokens = yield* protocol.exchange(
          attempt.protocol,
          callback.searchParams.get("code")!,
        );
        const saved = yield* saveTokens(
          input,
          prior,
          attempt.protocol.binding,
          tokens,
          input.attemptId,
        );
        return view(input.connectionId, saved, yield* Clock.currentTimeMillis);
      }),
    ),
  );
  const callbackState = (callbackUrl: string): string | undefined => {
    let url: URL;
    try {
      url = new URL(callbackUrl);
    } catch {
      return undefined;
    }
    const states = url.searchParams.getAll("state");
    const state = states.length === 1 ? states[0] : undefined;
    return state === undefined || state.length === 0 ? undefined : state;
  };
  const completeCallback = Effect.fn("SharedMcpOAuth.completeCallback")(function* (
    callbackUrl: string,
  ) {
    const state = callbackState(callbackUrl);
    if (state === undefined) return false;
    const matches = [];
    for (const [connectionId, attempt] of pending) {
      if (attempt.state === state) matches.push({ connectionId, attempt });
    }
    const match = matches[0];
    if (matches.length !== 1 || match === undefined) return false;
    const status = yield* complete({
      ...match.attempt.target,
      connectionId: match.connectionId,
      attemptId: match.attempt.attemptId,
      callbackUrl,
    }).pipe(Effect.option);
    return Option.isSome(status) && status.value.state === "connected";
  });
  const cancel = Effect.fn("SharedMcpOAuth.cancel")((input: SharedMcpOAuthAttemptInput) =>
    withLock(
      input.connectionId,
      Effect.gen(function* () {
        const { envelope } = yield* checkedRead(input, input.connectionId);
        const attempt = pending.get(input.connectionId);
        if (attempt?.attemptId !== input.attemptId)
          return yield* new SharedMcpOAuthError({ reason: "expired" });
        pending.delete(input.connectionId);
        return view(input.connectionId, envelope, yield* Clock.currentTimeMillis);
      }),
    ),
  );
  const disconnect = Effect.fn("SharedMcpOAuth.disconnect")(
    (input: SharedMcpOAuthConnectionInput) =>
      withLock(
        input.connectionId,
        Effect.gen(function* () {
          const { found } = yield* checkedRead(input, input.connectionId);
          pending.delete(input.connectionId);
          const envelope: Envelope = {
            version: 1,
            environmentId,
            connectionId: input.connectionId,
            projectId: found.target.projectId ?? null,
            name: found.target.name,
            resource: found.transport.url,
            state: "signed_out",
            expiresAt: null,
          };
          yield* write(envelope);
          return view(input.connectionId, envelope, yield* Clock.currentTimeMillis);
        }),
      ),
  );
  const resolveGrant = Effect.fn("SharedMcpOAuth.resolveGrant")(
    (target: SharedMcpOAuthTarget, id: string) =>
      withLock(
        id,
        Effect.gen(function* () {
          const { envelope } = yield* checkedRead(target, id);
          if (
            envelope?.state !== "connected" ||
            envelope.tokens === undefined ||
            envelope.binding === undefined ||
            envelope.completedAttemptId === undefined
          )
            return Option.none<{ readonly accessToken: string; readonly grantId: string }>();
          const { binding, completedAttemptId: grantId } = envelope;
          const refreshToken = envelope.tokens.refresh_token;
          const now = yield* Clock.currentTimeMillis;
          if (envelope.expiresAt === null || envelope.expiresAt > now + 30_000)
            return Option.some({
              accessToken: envelope.tokens.access_token,
              grantId: envelope.completedAttemptId,
            });
          const { tokens: _tokens, ...withoutTokens } = envelope;
          const uncertain: Envelope = { ...withoutTokens, state: "refreshing", expiresAt: null };
          return yield* Effect.uninterruptibleMask((restore) => {
            let marked = false;
            let saved = false;
            activeRefreshes.add(id);
            return Effect.gen(function* () {
              yield* write(uncertain);
              marked = true;
              if (refreshToken === undefined)
                return Option.none<{ readonly accessToken: string; readonly grantId: string }>();
              const tokens = yield* restore(protocol.refresh(binding, refreshToken)).pipe(
                Effect.orElseSucceed(() => undefined),
              );
              if (tokens === undefined)
                return Option.none<{ readonly accessToken: string; readonly grantId: string }>();
              const next = yield* saveTokens(target, envelope, binding, tokens);
              saved = true;
              return Option.some({
                accessToken: next.tokens!.access_token,
                grantId,
              });
            }).pipe(
              Effect.ensuring(
                Effect.gen(function* () {
                  activeRefreshes.delete(id);
                  if (marked && !saved)
                    yield* write({ ...uncertain, state: "reauth_required" }).pipe(Effect.ignore);
                  // Even failed persistence ends the in-process grant. Wake idle streams too.
                  yield* PubSub.publish(changes, id);
                }),
              ),
            );
          });
        }),
      ),
  );
  const resolve = Effect.fn("SharedMcpOAuth.resolve")((target: SharedMcpOAuthTarget, id: string) =>
    resolveGrant(target, id).pipe(Effect.map(Option.map((grant) => grant.accessToken))),
  );
  const isCurrentGrant = Effect.fn("SharedMcpOAuth.isCurrentGrant")(function* (
    target: SharedMcpOAuthTarget,
    id: string,
    grantId: string,
  ) {
    const { envelope } = yield* checkedRead(target, id);
    // Refresh keeps the consent identity; a disconnect or another consent removes it.
    return (
      envelope?.completedAttemptId === grantId &&
      (envelope.state === "connected" ||
        (envelope.state === "refreshing" && activeRefreshes.has(id)))
    );
  });
  return SharedMcpOAuth.of({
    subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    status,
    start,
    complete,
    completeCallback,
    cancel,
    disconnect,
    resolve,
    resolveGrant,
    isCurrentGrant,
  });
});
export const layer = Layer.effect(SharedMcpOAuth, make);
