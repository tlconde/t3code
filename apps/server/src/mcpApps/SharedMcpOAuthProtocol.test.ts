// @effect-diagnostics-next-line nodeBuiltinImport:off -- A real loopback HTTP peer exercises the official OAuth SDK transport without a live service.
import * as NodeHttp from "node:http";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Protocol from "./SharedMcpOAuthProtocol.ts";

const issuerFixture = Effect.gen(function* () {
  const requests: Array<{ path: string; body: string }> = [];
  let wrongIssuer = false;
  let wrongResource = false;
  let redirectToken = false;
  let unsafeAuthorization = false;
  let wrongTokenIssuer = false;
  let omitRefreshToken = false;
  let origin = "";
  const server = NodeHttp.createServer(async (request, response) => {
    const path = new URL(request.url!, "http://127.0.0.1").pathname;
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(Buffer.from(part));
    const body = Buffer.concat(parts).toString();
    requests.push({ path, body });
    response.setHeader("content-type", "application/json");
    if (path.startsWith("/.well-known/oauth-protected-resource")) {
      response.end(
        JSON.stringify({
          resource: wrongResource ? `${origin}/mcp?intent=other` : `${origin}/mcp`,
          authorization_servers: [origin],
          scopes_supported: ["identity:read"],
        }),
      );
    } else if (path === "/.well-known/oauth-authorization-server") {
      response.end(
        JSON.stringify({
          issuer: wrongIssuer ? "https://different.example.test" : origin,
          authorization_endpoint: unsafeAuthorization
            ? "http://127.0.0.1:1/authorize"
            : `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        }),
      );
    } else if (path === "/register") {
      response.statusCode = 201;
      response.end(JSON.stringify({ ...JSON.parse(body), client_id: "synthetic-client" }));
    } else if (path === "/token") {
      if (redirectToken) {
        response.statusCode = 307;
        response.setHeader("location", `${origin}/must-not-receive-token`);
        response.end("{}");
      } else
        response.end(
          JSON.stringify({
            access_token: "synthetic-access",
            ...(omitRefreshToken ? {} : { refresh_token: "synthetic-refresh" }),
            ...(wrongTokenIssuer ? { issuer: "https://different.example.test" } : {}),
            token_type: "Bearer",
            expires_in: 120,
          }),
        );
    } else {
      response.statusCode = 404;
      response.end("{}");
    }
  });
  yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        }),
    ),
    () =>
      Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            server.closeAllConnections();
            server.close((error) => (error ? reject(error) : resolve()));
          }),
      ),
  );
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("Synthetic listener missing");
  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    requests,
    wrongResource: () => {
      wrongResource = true;
    },
    wrongIssuer: () => {
      wrongIssuer = true;
    },
    unsafeAuthorization: () => {
      unsafeAuthorization = true;
    },
    wrongTokenIssuer: () => {
      wrongTokenIssuer = true;
    },
    omitRefreshToken: () => {
      omitRefreshToken = true;
    },
    redirectToken: () => {
      redirectToken = true;
    },
  };
});

it.live(
  "official SDK discovery, registration, PKCE, exchange and refresh retain the complete scoped resource",
  () =>
    Effect.gen(function* () {
      const fixture = yield* issuerFixture;
      const protocol = yield* Protocol.SharedMcpOAuthProtocol;
      const resource = `${fixture.origin}/mcp?intent=one&workspace=test`;
      const redirectUri = "http://127.0.0.1:3773/oauth/shared-mcp/callback";
      const started = yield* protocol.begin({ resource, redirectUri, state: "synthetic-state" });
      const url = new URL(started.authorizationUrl);
      assert.equal(url.searchParams.get("state"), "synthetic-state");
      assert.equal(url.searchParams.get("resource"), resource);
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      assert.isNotEmpty(started.verifier);
      yield* protocol.exchange(started, "synthetic-code");
      yield* protocol.refresh(started.binding, "synthetic-refresh");
      const tokens = fixture.requests
        .filter((request) => request.path === "/token")
        .map((request) => new URLSearchParams(request.body));
      assert.lengthOf(tokens, 2);
      assert.equal(tokens[0]!.get("resource"), resource);
      assert.equal(tokens[0]!.get("redirect_uri"), redirectUri);
      assert.equal(tokens[0]!.get("code_verifier"), started.verifier);
      assert.equal(tokens[1]!.get("resource"), resource);
      assert.equal(tokens[1]!.get("grant_type"), "refresh_token");
    }).pipe(Effect.scoped, Effect.provide(Protocol.layer)),
);

it.live("issuer mismatch is refused before registration or token exchange", () =>
  Effect.gen(function* () {
    const fixture = yield* issuerFixture;
    fixture.wrongIssuer();
    const protocol = yield* Protocol.SharedMcpOAuthProtocol;
    const failure = yield* protocol
      .begin({
        resource: `${fixture.origin}/mcp?intent=one`,
        redirectUri: "http://127.0.0.1:3773/callback",
        state: "synthetic-state",
      })
      .pipe(Effect.flip);
    assert.equal(failure.reason, "protocol");
    assert.isFalse(
      fixture.requests.some((request) => request.path === "/register" || request.path === "/token"),
    );
  }).pipe(Effect.scoped, Effect.provide(Protocol.layer)),
);

it.live("a token endpoint redirect never receives the authorization code at its target", () =>
  Effect.gen(function* () {
    const fixture = yield* issuerFixture;
    const protocol = yield* Protocol.SharedMcpOAuthProtocol;
    const started = yield* protocol.begin({
      resource: `${fixture.origin}/mcp?intent=one`,
      redirectUri: "http://127.0.0.1:3773/callback",
      state: "synthetic-state",
    });
    fixture.redirectToken();
    assert.equal(
      (yield* protocol.exchange(started, "synthetic-code").pipe(Effect.flip)).reason,
      "protocol",
    );
    assert.isFalse(fixture.requests.some((request) => request.path === "/must-not-receive-token"));
  }).pipe(Effect.scoped, Effect.provide(Protocol.layer)),
);

it.live(
  "discovered authorization endpoint cannot move a loopback connection to another HTTP origin",
  () =>
    Effect.gen(function* () {
      const fixture = yield* issuerFixture;
      fixture.unsafeAuthorization();
      const protocol = yield* Protocol.SharedMcpOAuthProtocol;
      assert.equal(
        (yield* protocol
          .begin({
            resource: `${fixture.origin}/mcp?intent=one`,
            redirectUri: "http://127.0.0.1:3773/callback",
            state: "synthetic-state",
          })
          .pipe(Effect.flip)).reason,
        "protocol",
      );
    }).pipe(Effect.scoped, Effect.provide(Protocol.layer)),
);

it.live("wire issuer fields cannot replace the issuer chosen from verified metadata", () =>
  Effect.gen(function* () {
    const protocol = yield* Protocol.SharedMcpOAuthProtocol;
    const fixture = yield* issuerFixture;
    const started = yield* protocol.begin({
      resource: `${fixture.origin}/mcp?intent=one`,
      redirectUri: "http://127.0.0.1:3773/callback",
      state: "synthetic-state",
    });
    fixture.wrongTokenIssuer();
    assert.notProperty(yield* protocol.exchange(started, "synthetic-code"), "issuer");
    assert.notProperty(yield* protocol.refresh(started.binding, "synthetic-refresh"), "issuer");
    assert.equal(started.binding.issuer, fixture.origin);
  }).pipe(Effect.scoped, Effect.provide(Protocol.layer)),
);

it.live("a refresh response without rotation retains its valid existing refresh token", () =>
  Effect.gen(function* () {
    const fixture = yield* issuerFixture;
    const protocol = yield* Protocol.SharedMcpOAuthProtocol;
    const started = yield* protocol.begin({
      resource: `${fixture.origin}/mcp?intent=one`,
      redirectUri: "http://127.0.0.1:3773/callback",
      state: "synthetic-state",
    });
    fixture.omitRefreshToken();
    const tokens = yield* protocol.refresh(started.binding, "synthetic-existing-refresh");
    assert.equal(tokens.refresh_token, "synthetic-existing-refresh");
  }).pipe(Effect.scoped, Effect.provide(Protocol.layer)),
);

it.live("a different scoped resource is refused before registration", () =>
  Effect.gen(function* () {
    const fixture = yield* issuerFixture;
    fixture.wrongResource();
    const protocol = yield* Protocol.SharedMcpOAuthProtocol;
    assert.equal(
      (yield* protocol
        .begin({
          resource: `${fixture.origin}/mcp?intent=one`,
          redirectUri: "http://127.0.0.1:3773/callback",
          state: "synthetic-state",
        })
        .pipe(Effect.flip)).reason,
      "protocol",
    );
    assert.isFalse(fixture.requests.some((request) => request.path === "/register"));
  }).pipe(Effect.scoped, Effect.provide(Protocol.layer)),
);
