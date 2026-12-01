import { McpServerName, type ProviderInstanceId } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SharedMcpOAuth from "../mcpApps/SharedMcpOAuth.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { resolveAgentTools } from "./resolveAgentTools.ts";

import { SHARED_MCP_PATH } from "../httpCors.ts";
// MCP tool results and client image inputs can exceed the ordinary 1 MiB API budget.
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_SESSIONS = 1024;
const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
const PROTOCOL_HEADERS = ["accept", "content-type", "mcp-protocol-version", "last-event-id"];
const RESPONSE_HEADERS = ["content-type", "mcp-protocol-version", "retry-after"];
const Initialize = Schema.Struct({ method: Schema.Literal("initialize") });
const decodeInitialize = Schema.decodeUnknownOption(Schema.fromJsonString(Initialize));

interface Session {
  readonly owner: string;
  readonly connectionId: string;
  readonly resource: string;
  readonly grantId: string;
  upstreamId: string | null;
  ready: boolean;
  expiresAt: number;
}

export class SharedMcpProxy extends Context.Service<
  SharedMcpProxy,
  {
    readonly forward: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, Scope.Scope>;
  }
>()("t3/mcp/SharedMcpProxy") {}

const refused = (status: number) =>
  HttpServerResponse.text("Shared MCP request unavailable.", {
    status,
    headers: { "cache-control": "no-store" },
  });

const make = Effect.gen(function* () {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const oauth = yield* SharedMcpOAuth.SharedMcpOAuth;
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const random = yield* SecureRandom.SecureRandom;
  const sessions = new Map<string, Session>();
  yield* Effect.addFinalizer(() => Effect.sync(() => sessions.clear()));

  const selected = Effect.fn("SharedMcpProxy.selected")(function* (
    threadId: Parameters<typeof projections.getThread>[0],
    connectionId: string,
    providerInstanceId: ProviderInstanceId,
  ) {
    const thread = yield* projections.getThread(threadId);
    if (
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      thread.providerInstanceId !== providerInstanceId ||
      Option.isNone(yield* projects.getById(thread.projectId))
    )
      return undefined;
    const current = yield* settings.getSettings;
    const candidates = resolveAgentTools(
      current,
      thread.projectId,
      thread.toolOverrides,
    ).servers.filter(
      (server) =>
        server.transport.type === "http" && server.transport.oauth?.connectionId === connectionId,
    );
    if (candidates.length !== 1) return undefined;
    const found = candidates[0]!;
    if (found.transport.type !== "http") return undefined;
    if (
      found.transport.url.includes("${") ||
      found.transport.headers.some(
        (header) => header.name.toLowerCase() === "authorization" || header.value.includes("${"),
      )
    )
      return undefined;
    return {
      target: { name: McpServerName.make(found.name), projectId: thread.projectId },
      transport: found.transport,
    };
  });

  const forward = Effect.fn("SharedMcpProxy.forward")(
    function* (request: HttpServerRequest.HttpServerRequest) {
      if (request.headers.origin !== undefined) return refused(403);
      const method = request.method;
      if (method !== "POST" && method !== "GET" && method !== "DELETE") return refused(405);
      const raw = parseBearerToken(request);
      const principal = raw === null ? undefined : yield* registry.resolve(raw);
      if (principal === undefined) return refused(401);
      const path = request.url.split("?", 1)[0]!;
      if (!path.startsWith(`${SHARED_MCP_PATH}/`) || request.url.includes("?")) return refused(404);
      const encodedId = path.slice(SHARED_MCP_PATH.length + 1);
      if (encodedId.length === 0 || encodedId.length > 512 || encodedId.includes("/"))
        return refused(404);
      const connectionId = Option.getOrUndefined(
        Option.liftThrowable(decodeURIComponent)(encodedId),
      );
      if (connectionId === undefined) return refused(404);
      const now = yield* Clock.currentTimeMillis;
      for (const [id, session] of sessions) {
        if (session.expiresAt <= now) sessions.delete(id);
      }
      const owner = principal.thread.providerSessionId;
      const selectedBefore = yield* selected(
        principal.thread.threadId,
        connectionId,
        principal.thread.providerInstanceId,
      );
      if (selectedBefore === undefined) {
        for (const [id, session] of sessions) {
          if (session.owner === owner && session.connectionId === connectionId) sessions.delete(id);
        }
        return refused(403);
      }
      const downstreamId = request.headers["mcp-session-id"];
      let session = downstreamId === undefined ? undefined : sessions.get(downstreamId);
      if (
        downstreamId !== undefined &&
        (session === undefined ||
          !session.ready ||
          session.owner !== owner ||
          session.connectionId !== connectionId ||
          session.resource !== selectedBefore.transport.url)
      )
        return refused(404);
      if (downstreamId === undefined && request.method !== "POST") return refused(400);
      const body =
        request.method === "POST"
          ? yield* request.arrayBuffer.pipe(
              Effect.provideService(
                HttpIncomingMessage.MaxBodySize,
                ByteSize.bytes(MAX_BODY_BYTES),
              ),
              Effect.option,
            )
          : Option.none<ArrayBuffer>();
      if (
        request.method === "POST" &&
        (Option.isNone(body) || body.value.byteLength > MAX_BODY_BYTES)
      )
        return refused(413);
      if (
        session === undefined &&
        (Option.isNone(body) ||
          Option.isNone(decodeInitialize(new TextDecoder().decode(body.value))))
      )
        return refused(400);
      const grant = yield* oauth.resolveGrant(selectedBefore.target, connectionId);
      if (Option.isNone(grant)) return refused(401);
      if (session !== undefined && session.grantId !== grant.value.grantId) {
        sessions.delete(downstreamId!);
        return refused(404);
      }
      // Refresh can wait on another request. A replaced or disabled definition must not receive the old grant.
      const selectedAfter = yield* selected(
        principal.thread.threadId,
        connectionId,
        principal.thread.providerInstanceId,
      );
      if (
        selectedAfter === undefined ||
        selectedAfter.transport.url !== selectedBefore.transport.url ||
        selectedAfter.target.name !== selectedBefore.target.name ||
        selectedAfter.target.projectId !== selectedBefore.target.projectId ||
        (yield* registry.resolve(raw!))?.thread.providerSessionId !== owner
      )
        return refused(403);
      if (downstreamId !== undefined && sessions.get(downstreamId) !== session) return refused(404);

      const headers: Record<string, string> = {};
      for (const header of selectedAfter.transport.headers) {
        const name = header.name.toLowerCase();
        if (
          [
            "authorization",
            "cookie",
            "host",
            "origin",
            "connection",
            "content-length",
            "mcp-session-id",
          ].includes(name) ||
          name.startsWith("x-forwarded-") ||
          name === "forwarded"
        )
          continue;
        headers[name] = header.value;
      }
      for (const name of PROTOCOL_HEADERS) {
        const value = request.headers[name];
        if (value !== undefined) headers[name] = value;
      }
      headers.authorization = `Bearer ${grant.value.accessToken}`;
      if (session?.upstreamId !== null && session?.upstreamId !== undefined)
        headers["mcp-session-id"] = session.upstreamId;
      if (request.method === "DELETE" && session?.upstreamId === null) {
        sessions.delete(downstreamId!);
        return HttpServerResponse.empty({ status: 204 });
      }
      if (request.method === "GET" && session?.upstreamId === null) return refused(405);

      let localId = downstreamId;
      if (session === undefined) {
        localId = yield* random.uuidV4();
        if (sessions.size >= MAX_SESSIONS) return refused(503);
        session = {
          owner,
          connectionId,
          resource: selectedAfter.transport.url,
          grantId: grant.value.grantId,
          upstreamId: null,
          ready: false,
          expiresAt: now + SESSION_IDLE_MS,
        };
        sessions.set(localId, session);
      }
      const active = session;
      const id = localId!;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (!active.ready) sessions.delete(id);
        }),
      );
      const upstreamRequest = HttpClientRequest.make(method)(selectedAfter.transport.url).pipe(
        HttpClientRequest.setHeaders(headers),
        Option.isSome(body)
          ? HttpClientRequest.bodyUint8Array(new Uint8Array(body.value), "application/json")
          : (self) => self,
      );
      const response = yield* client.execute(upstreamRequest).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.timeout("30 seconds"),
        Effect.withTracerEnabled(false),
        Effect.option,
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            if (!active.ready) sessions.delete(id);
          }),
        ),
      );
      if (Option.isNone(response)) {
        if (!active.ready || request.method === "DELETE") sessions.delete(id);
        return refused(502);
      }
      const upstream = response.value;
      if (request.method === "DELETE") sessions.delete(id);
      if (upstream.status < 200 || upstream.status >= 300) {
        if (!active.ready || upstream.status === 404) sessions.delete(id);
        return refused(upstream.status >= 300 && upstream.status < 400 ? 502 : upstream.status);
      }
      if (!active.ready) {
        const stillSelected = yield* selected(
          principal.thread.threadId,
          connectionId,
          principal.thread.providerInstanceId,
        );
        if (
          sessions.get(id) !== active ||
          stillSelected?.transport.url !== active.resource ||
          stillSelected.target.name !== selectedAfter.target.name ||
          stillSelected.target.projectId !== selectedAfter.target.projectId ||
          (yield* registry.resolve(raw!))?.thread.providerSessionId !== owner ||
          !(yield* oauth.isCurrentGrant(selectedAfter.target, connectionId, active.grantId))
        ) {
          sessions.delete(id);
          return refused(403);
        }
        active.upstreamId = upstream.headers["mcp-session-id"] ?? null;
        active.ready = true;
      } else if (
        upstream.headers["mcp-session-id"] !== undefined &&
        upstream.headers["mcp-session-id"] !== active.upstreamId
      ) {
        sessions.delete(id);
        return refused(502);
      }
      active.expiresAt = (yield* Clock.currentTimeMillis) + SESSION_IDLE_MS;
      const responseHeaders: Record<string, string> = {
        "cache-control": "no-store, no-transform",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
      };
      for (const name of RESPONSE_HEADERS) {
        const value = upstream.headers[name];
        if (value !== undefined) responseHeaders[name] = value;
      }
      if (request.method !== "DELETE") responseHeaders["mcp-session-id"] = id;
      return HttpServerResponse.stream(upstream.stream, {
        status: upstream.status,
        headers: responseHeaders,
      });
    },
    Effect.orElseSucceed(() => refused(503)),
  );
  return SharedMcpProxy.of({ forward });
});

export const layer = Layer.effect(SharedMcpProxy, make);
export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const proxy = yield* SharedMcpProxy;
    return HttpRouter.add(
      "*",
      `${SHARED_MCP_PATH}/*`,
      Effect.flatMap(HttpServerRequest.HttpServerRequest, proxy.forward),
    );
  }),
);
