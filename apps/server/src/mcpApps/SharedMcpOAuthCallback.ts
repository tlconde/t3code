import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Hex from "effect/encoding/Hex";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import * as SharedMcpOAuth from "./SharedMcpOAuth.ts";

const Api = HttpApi.make("sharedMcpOAuthCallback").add(
  HttpApiGroup.make("callback").add(
    HttpApiEndpoint.get("callback", SharedMcpOAuth.SHARED_MCP_OAUTH_CALLBACK_PATH).annotate(
      HttpApi.RedactedNames,
      { query: ["code"] },
    ),
  ),
);

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/gu,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
  );

const SUCCESS_MESSAGE = "Signed in. You can close this tab and return to T3.";
const FAILURE_MESSAGE = "Sign-in could not be completed. Return to T3 and try again.";

/** Fixed page. Nothing from the callback query is interpolated. */
function sharedMcpOAuthCallbackPage(success: boolean, nonce: string): string {
  const title = success ? "Signed in" : "Sign-in could not be completed";
  const description = success ? SUCCESS_MESSAGE : FAILURE_MESSAGE;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${title}</title>
<style>body{font-family:ui-sans-serif,system-ui,sans-serif;margin:0;min-height:100svh;display:grid;place-items:center;padding:24px}p{max-width:28rem;font-size:1.05rem;line-height:1.5}</style>
</head><body><p>${description}</p>
<script nonce="${escapeHtml(nonce)}">history.replaceState(null,"","${SharedMcpOAuth.SHARED_MCP_OAUTH_CALLBACK_PATH}");</script></body></html>`;
}

const pageHeaders = (nonce: string) => ({
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  "x-content-type-options": "nosniff",
});

const page = (success: boolean, nonce: string) =>
  HttpServerResponse.text(sharedMcpOAuthCallbackPage(success, nonce), {
    status: success ? 200 : 400,
    contentType: "text/html; charset=utf-8",
    headers: pageHeaders(nonce),
  });

const handlers = HttpApiBuilder.group(
  Api,
  "callback",
  Effect.fnUntraced(function* (handle) {
    const oauth = yield* SharedMcpOAuth.SharedMcpOAuth;
    const random = yield* SecureRandom.SecureRandom;
    return handle.handleRaw("callback", () =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const nonce = Hex.encode(yield* random.randomBytes(16));
        // A HEAD probe must not consume the authorization code.
        if (request.method !== "GET") return page(false, nonce);
        const absolute = HttpServerRequest.toURL(request);
        const signedIn = Option.isNone(absolute)
          ? false
          : yield* oauth.completeCallback(absolute.value.href);
        return page(signedIn, nonce);
      }),
    );
  }),
);

export const layer = HttpApiBuilder.layer(Api).pipe(Layer.provide(handlers));
