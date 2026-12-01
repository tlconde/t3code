import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { McpServerName } from "@t3tools/contracts";
import * as ServerSettings from "../serverSettings.ts";

it.effect("settings cannot attach a caller-selected shared OAuth credential", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const saved = yield* settings.updateSettings({
      mcpServers: {
        [McpServerName.make("hq")]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.example.test/mcp?intent=one",
            headers: [],
            oauth: { connectionId: "another-connection" },
          },
        },
      },
    });
    const transport = saved.mcpServers.hq!.transport;
    assert.equal(transport.type, "http");
    assert.notProperty(transport, "oauth");
  }).pipe(Effect.provide(ServerSettings.layerTest())),
);

it.effect("an attachment is retained only for an unchanged definition in its original scope", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const target = { name: McpServerName.make("hq") };
    yield* settings.updateSettings({
      mcpServers: {
        hq: {
          enabled: true,
          transport: { type: "http", url: "https://mcp.example.test/mcp?intent=one", headers: [] },
        },
      },
    });
    const connected = yield* settings.enableMcpOAuth(target);
    const original = connected.mcpServers.hq!;
    assert.property(original.transport, "oauth");
    yield* settings.updateSettings({ mcpServers: { hq: { ...original, enabled: false } } });
    assert.deepEqual((yield* settings.getSettings).mcpServers.hq!.transport, original.transport);
    yield* settings.updateSettings({
      mcpServers: {
        hq: {
          ...original,
          transport: {
            ...original.transport,
            type: "http",
            url: "https://mcp.example.test/mcp?intent=two",
            headers: [],
          },
        },
      },
    });
    assert.notProperty((yield* settings.getSettings).mcpServers.hq!.transport, "oauth");
    yield* settings.updateSettings({ mcpServers: { Hq: original } });
    assert.notProperty((yield* settings.getSettings).mcpServers.Hq!.transport, "oauth");
  }).pipe(Effect.provide(ServerSettings.layerTest())),
);
