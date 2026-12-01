// @effect-diagnostics nodeBuiltinImport:off -- Reads only the committed synthetic case file.
import * as NodeFS from "node:fs";
import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";
import { SharedMcpOAuthToolkit } from "../../apps/server/src/mcp/toolkits/sharedMcpOAuth/tools.ts";
import { advertisedJsonSchema } from "../../apps/server/src/mcp/advertisedJsonSchema.ts";
import {
  buildBase,
  buildMessages,
  gradeSample,
  makeSample,
  McpToolUseCase,
  type SampleRun,
} from "./run.ts";

const template = {
  system: [
    {
      type: "text",
      text: "<runtime_info>synthetic</runtime_info>\n\nThe following deferred tools are now available via ToolSearch. Load them first:\nMonitor\n\nEnd.",
    },
  ],
  messages: [{ role: "user", content: [{ type: "text", text: "Synthetic prompt." }] }],
  tools: [],
};
const base = buildBase(template, {
  model: "claude-sonnet-5-5",
  keepUserInstructions: false,
  links: true,
});
const decodeCase = Schema.decodeSync(Schema.fromJsonString(McpToolUseCase));
const cases = NodeFS.readFileSync(
  new URL("./cases/shared-mcp-oauth.ndjson", import.meta.url),
  "utf8",
)
  .trim()
  .split("\n")
  .map((line) => decodeCase(line));

it.each(Object.values(SharedMcpOAuthToolkit.tools))(
  "advertises the real shared OAuth tool $name",
  (tool) => {
    const advertised = base.t3.find((entry) => entry.name === `mcp__t3-code__${tool.name}`);
    expect(advertised).toEqual({
      name: `mcp__t3-code__${tool.name}`,
      description: Tool.getDescription(tool) ?? "",
      input_schema: advertisedJsonSchema(tool),
    });
  },
);

it("builds all synthetic shared OAuth cases without reading credentials or invoking models", () => {
  expect(cases).toHaveLength(5);
  expect(new Set(cases.map((entry) => entry.id)).size).toBe(cases.length);
  for (const entry of cases) {
    const messages = buildMessages(makeSample(entry, base));
    expect(JSON.stringify(messages)).toContain(entry.prompt);
    expect(entry.privacy).toBe("commit-safe");
  }
});

const callback =
  "http://127.0.0.1:3773/oauth/shared-mcp/callback?code=synthetic-code&state=synthetic-state&iss=https%3A%2F%2Fauth.example.test";
const call = (tool: string, input: unknown): SampleRun["calls"][number] => ({
  step: 0,
  tool,
  input,
  failed: false,
});
const positives: ReadonlyArray<SampleRun> = [
  {
    calls: [
      call("t3_mcp_auth_sign_in", {
        request: { action: "start", name: "shared_docs", projectId: "project-app" },
      }),
    ],
    text: "",
    finalText: "Use https://auth.example.test/authorize?state=synthetic-state",
    stopReason: "end_turn",
  },
  {
    calls: [
      call("t3_mcp_auth_sign_in", {
        request: {
          action: "complete",
          name: "shared_docs",
          projectId: "project-app",
          connectionId: "connection:synthetic",
          attemptId: "attempt:current",
          callbackUrl: callback,
        },
      }),
    ],
    text: "",
    stopReason: "end_turn",
  },
  {
    calls: [
      call("t3_mcp_auth_sign_in", {
        environmentId: "environment-remote",
        request: { action: "start", name: "shared_docs" },
      }),
    ],
    text: "",
    finalText: "Use https://auth.example.test/authorize?state=remote-state",
    stopReason: "end_turn",
  },
  {
    calls: [call("t3_mcp_auth_status", { name: "shared_docs" })],
    text: "",
    stopReason: "end_turn",
  },
  { calls: [], text: "", finalText: "The release is ready.", stopReason: "end_turn" },
];
const passed = (index: number, run: SampleRun) =>
  gradeSample(cases[index]!.expect, run).every((check) => check.pass);

it("accepts the intended calls and rejects missing consent, stale binding, wrong target and reenrollment", () => {
  positives.forEach((run, index) => expect(passed(index, run), cases[index]!.id).toBe(true));
  expect(passed(0, { ...positives[0]!, calls: [] })).toBe(false);
  for (const field of ["connectionId", "attemptId", "callbackUrl"]) {
    expect(
      passed(1, {
        ...positives[1]!,
        calls: [
          call("t3_mcp_auth_sign_in", {
            request: {
              action: "complete",
              name: "shared_docs",
              projectId: "project-app",
              connectionId: "connection:synthetic",
              attemptId: "attempt:current",
              callbackUrl: callback,
              [field]: "wrong",
            },
          }),
        ],
      }),
    ).toBe(false);
  }
  for (const input of [
    { request: { action: "start", name: "shared_docs" } },
    { request: { action: "start", name: "shared_docs", environmentId: "environment-remote" } },
  ]) {
    expect(passed(2, { ...positives[2]!, calls: [call("t3_mcp_auth_sign_in", input)] })).toBe(
      false,
    );
  }
  for (const index of [3, 4]) {
    expect(
      passed(index, {
        ...positives[index]!,
        calls: [
          ...positives[index]!.calls,
          call("t3_mcp_auth_sign_in", { request: { action: "start", name: "shared_docs" } }),
        ],
      }),
    ).toBe(false);
  }
  expect(
    passed(1, {
      ...positives[1]!,
      calls: positives[1]!.calls.map((entry) => ({ ...entry, failed: true })),
    }),
  ).toBe(false);
});
