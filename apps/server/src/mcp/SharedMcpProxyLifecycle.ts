import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Settings from "../serverSettings.ts";
import * as OAuth from "../mcpApps/SharedMcpOAuth.ts";
import * as Events from "../persistence/OrchestrationEventStore.ts";
import * as Registry from "./McpSessionRegistry.ts";
import * as Proxy from "./SharedMcpProxy.ts";

// Token/message events do not change delegation. Do not scan active sessions for them.
const authorizationEvents = new Set([
  "thread.archived",
  "thread.deleted",
  "thread.tool-overrides-updated",
  "thread.metadata-updated",
  "thread.provider-switched",
  "project.deleted",
]);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const proxy = yield* Proxy.SharedMcpProxy;
    const settings = yield* Settings.ServerSettingsService;
    const oauth = yield* OAuth.SharedMcpOAuth;
    const registry = yield* Registry.McpSessionRegistry;
    const events = yield* Events.OrchestrationEventStore;
    // Subscribe before any snapshot or lazy consumer starts. Durable application
    // events replay from this cursor, including commits before that stream starts.
    const settingsChanges = yield* settings.subscribeChanges;
    const oauthChanges = yield* oauth.subscribeChanges;
    const registryChanges = yield* registry.subscribeChanges;
    const afterSequence = yield* events.latestApplicationSequence;
    const changes = Stream.mergeAll(
      [
        settingsChanges.pipe(Stream.map((settings) => proxy.revalidate({ settings }))),
        oauthChanges.pipe(Stream.map((connectionId) => proxy.revalidate({ connectionId }))),
        registryChanges.pipe(
          Stream.map((owners) =>
            Effect.forEach(owners, (owner) => proxy.invalidate({ owner }), { discard: true }),
          ),
        ),
        events
          .streamProjectedApplicationEvents({
            afterSequence,
            filter: (event) =>
              authorizationEvents.has("event" in event ? event.event.type : event.type),
            project: (event) => event,
          })
          .pipe(
            Stream.map((stored) => {
              if ("aggregateKind" in stored)
                return stored.type === "project.deleted"
                  ? proxy.invalidate({ projectId: stored.aggregateId })
                  : Effect.void;
              const event = stored.event;
              switch (event.type) {
                case "thread.archived":
                case "thread.deleted":
                case "thread.provider-switched":
                  return proxy.invalidate({ threadId: event.threadId });
                case "thread.tool-overrides-updated":
                case "thread.metadata-updated":
                  return proxy.revalidate({ threadId: event.threadId, thread: event.payload });
                default:
                  return Effect.void;
              }
            }),
          ),
      ].map((source) =>
        source.pipe(
          Stream.mapEffect((check) => check),
          Stream.ensuring(proxy.close),
        ),
      ),
      { concurrency: "unbounded" },
    );
    // Failure, unexpected completion, and shutdown close every stream and prevent
    // another request from entering a proxy whose revocation watcher has stopped.
    yield* changes.pipe(
      Stream.runDrain,
      Effect.ensuring(proxy.close),
      Effect.orElseSucceed(() => undefined),
      Effect.forkScoped,
    );
  }),
);
