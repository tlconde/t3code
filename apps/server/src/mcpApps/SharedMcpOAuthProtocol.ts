import {
  discoverOAuthServerInfo,
  registerClient,
  startAuthorization,
  exchangeAuthorization,
  refreshAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import {
  OAuthMetadataSchema,
  OAuthClientInformationFullSchema,
  OAuthTokensSchema,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { SharedMcpOAuthError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { z } from "zod";

export const ProtocolBinding = z.object({
  resource: z.string(),
  issuer: z.string(),
  redirectUri: z.string(),
  metadata: OAuthMetadataSchema,
  client: OAuthClientInformationFullSchema,
});
export type ProtocolBinding = z.infer<typeof ProtocolBinding>;
export const ProtocolTokens = OAuthTokensSchema;
export type ProtocolTokens = z.infer<typeof ProtocolTokens>;
export interface ProtocolAttempt {
  readonly binding: ProtocolBinding;
  readonly verifier: string;
  readonly authorizationUrl: string;
}

export class SharedMcpOAuthProtocol extends Context.Service<
  SharedMcpOAuthProtocol,
  {
    readonly begin: (input: {
      readonly resource: string;
      readonly redirectUri: string;
      readonly state: string;
    }) => Effect.Effect<ProtocolAttempt, SharedMcpOAuthError>;
    readonly exchange: (
      attempt: ProtocolAttempt,
      code: string,
    ) => Effect.Effect<ProtocolTokens, SharedMcpOAuthError>;
    readonly refresh: (
      binding: ProtocolBinding,
      refreshToken: string,
    ) => Effect.Effect<ProtocolTokens, SharedMcpOAuthError>;
  }
>()("t3/mcpApps/SharedMcpOAuthProtocol") {}

function endpoint(value: string, resource?: string) {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "[::1]")))
  )
    throw new Error("Unsafe OAuth endpoint");
  if (resource !== undefined && url.protocol === "http:" && url.origin !== new URL(resource).origin)
    throw new Error("OAuth transport downgrade");
  return url;
}

const boundedFetch =
  (signal: AbortSignal, resource: string): FetchLike =>
  async (input, init) => {
    const url = typeof input === "string" ? input : input.href;
    endpoint(url, resource);
    // @effect-diagnostics-next-line globalFetch:off -- The official OAuth SDK consumes a native FetchLike; this adapter bounds and validates every request.
    const response = await fetch(input, {
      ...init,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      if (reader !== undefined) {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.byteLength;
          if (length > 1_048_576) throw new Error("OAuth response too large");
          chunks.push(chunk.value);
        }
      }
    } finally {
      await reader?.cancel();
    }
    const body = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new Response(
      response.status === 204 || response.status === 205 || response.status === 304 ? null : body,
      { status: response.status, headers: response.headers },
    );
  };

const make = Effect.sync(() => {
  const begin = Effect.fn("SharedMcpOAuthProtocol.begin")(
    (input: { readonly resource: string; readonly redirectUri: string; readonly state: string }) =>
      Effect.tryPromise({
        try: async (signal) => {
          endpoint(input.resource);
          if (input.resource.includes("${")) throw new Error("Interpolated OAuth resource");
          const fetchFn = boundedFetch(signal, input.resource);
          const info = await discoverOAuthServerInfo(input.resource, { fetchFn });
          const issuer = endpoint(info.authorizationServerUrl, input.resource);
          const metadata = OAuthMetadataSchema.parse(info.authorizationServerMetadata);
          if (endpoint(metadata.issuer, input.resource).href !== issuer.href)
            throw new Error("OAuth issuer mismatch");
          endpoint(metadata.authorization_endpoint, input.resource);
          endpoint(metadata.token_endpoint, input.resource);
          if (metadata.registration_endpoint === undefined)
            throw new Error("OAuth registration unavailable");
          endpoint(metadata.registration_endpoint, input.resource);
          if (!metadata.code_challenge_methods_supported?.includes("S256"))
            throw new Error("PKCE S256 unavailable");
          if (info.resourceMetadata !== undefined) {
            const advertised = endpoint(info.resourceMetadata.resource);
            const requested = endpoint(input.resource);
            if (
              advertised.origin !== requested.origin ||
              advertised.pathname !== requested.pathname ||
              (advertised.search !== "" && advertised.search !== requested.search)
            )
              throw new Error("OAuth resource mismatch");
          }
          const scope = info.resourceMetadata?.scopes_supported?.join(" ");
          const client = await registerClient(info.authorizationServerUrl, {
            metadata,
            fetchFn,
            ...(scope === undefined ? {} : { scope }),
            clientMetadata: {
              client_name: "T3 Code shared MCP",
              redirect_uris: [input.redirectUri],
              grant_types: ["authorization_code", "refresh_token"],
              response_types: ["code"],
              token_endpoint_auth_method: "none",
            },
          });
          const started = await startAuthorization(info.authorizationServerUrl, {
            metadata,
            clientInformation: client,
            redirectUrl: input.redirectUri,
            state: input.state,
            resource: input.resource,
            ...(scope === undefined ? {} : { scope }),
          });
          return {
            binding: {
              resource: input.resource,
              issuer: metadata.issuer,
              redirectUri: input.redirectUri,
              metadata,
              client,
            },
            verifier: started.codeVerifier,
            authorizationUrl: started.authorizationUrl.href,
          };
        },
        catch: () => new SharedMcpOAuthError({ reason: "protocol" }),
      }),
  );
  const exchange = Effect.fn("SharedMcpOAuthProtocol.exchange")(
    (attempt: ProtocolAttempt, code: string) =>
      Effect.tryPromise({
        try: (signal) =>
          exchangeAuthorization(attempt.binding.issuer, {
            metadata: attempt.binding.metadata,
            clientInformation: attempt.binding.client,
            authorizationCode: code,
            codeVerifier: attempt.verifier,
            redirectUri: attempt.binding.redirectUri,
            resource: attempt.binding.resource,
            fetchFn: boundedFetch(signal, attempt.binding.resource),
          }),
        catch: () => new SharedMcpOAuthError({ reason: "protocol" }),
      }),
  );
  const refresh = Effect.fn("SharedMcpOAuthProtocol.refresh")(
    (binding: ProtocolBinding, refreshToken: string) =>
      Effect.tryPromise({
        try: (signal) =>
          refreshAuthorization(binding.issuer, {
            metadata: binding.metadata,
            clientInformation: binding.client,
            refreshToken,
            resource: binding.resource,
            fetchFn: boundedFetch(signal, binding.resource),
          }),
        catch: () => new SharedMcpOAuthError({ reason: "protocol" }),
      }),
  );
  return SharedMcpOAuthProtocol.of({ begin, exchange, refresh });
});
export const layer = Layer.effect(SharedMcpOAuthProtocol, make);
