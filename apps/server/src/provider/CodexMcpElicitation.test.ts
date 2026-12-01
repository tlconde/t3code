import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

import {
  describeMcpElicitation,
  describeMcpElicitationForm,
  mcpElicitationFormResponse,
  toMcpElicitationResponse,
} from "./CodexMcpElicitation.ts";

describe("MCP semantic forms", () => {
  const approval = {
    mode: "form",
    message: "Review this synthetic plan.",
    requestedSchema: {
      type: "object",
      properties: {
        decision: {
          type: "string",
          oneOf: [
            { const: "approve", title: "Approve plan" },
            { const: "reject", title: "Reject plan" },
            { const: "request_changes", title: "Request changes" },
          ],
          default: "approve",
        },
        feedback: { type: "string", title: "Feedback", maxLength: 20 },
      },
      required: ["decision"],
      additionalProperties: false,
    },
  };

  it("presents semantic values and optional text without selecting a default", () => {
    const form = describeMcpElicitationForm(approval);
    NodeAssert.equal(form.kind, "form");
    if (form.kind !== "form") return;
    NodeAssert.deepStrictEqual(
      form.questions[0]?.options.map((option) => [option.label, option.value]),
      [
        ["Approve plan", "approve"],
        ["Reject plan", "reject"],
        ["Request changes", "request_changes"],
      ],
    );
    NodeAssert.equal(form.questions[0]?.initialAnswer, undefined);
    NodeAssert.equal(form.questions[0]?.required, true);
    NodeAssert.match(form.questions[0]!.question, /Review this synthetic plan\./);
    NodeAssert.equal(form.questions[1]?.required, false);
    NodeAssert.equal(form.questions[1]?.allowCustomAnswer, true);
    NodeAssert.equal(form.questions[1]?.initialAnswer, "");
    for (const decision of ["approve", "reject", "request_changes"]) {
      NodeAssert.deepStrictEqual(
        mcpElicitationFormResponse(form, { decision, feedback: "Exact feedback." }),
        {
          action: "accept",
          content: { decision, feedback: "Exact feedback." },
        },
      );
    }
    NodeAssert.deepStrictEqual(
      mcpElicitationFormResponse(form, { decision: "reject", feedback: "" }),
      {
        action: "accept",
        content: { decision: "reject" },
      },
    );
    for (const answers of [
      {},
      { decision: "unknown" },
      { decision: ["reject"] },
      { decision: 1 },
      { decision: "reject", extra: "unseen" },
      { decision: "reject", feedback: "x".repeat(21) },
    ]) {
      NodeAssert.equal(mcpElicitationFormResponse(form, answers), undefined);
    }
  });

  it("validates Unicode string bounds and refuses unsupported constraints", () => {
    const form = describeMcpElicitationForm({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          feedback: { type: "string", minLength: 1, maxLength: 2 },
        },
        required: ["feedback"],
      },
    });
    NodeAssert.equal(form.kind, "form");
    if (form.kind !== "form") return;
    NodeAssert.deepStrictEqual(mcpElicitationFormResponse(form, { feedback: "😀😀" }), {
      action: "accept",
      content: { feedback: "😀😀" },
    });
    NodeAssert.equal(mcpElicitationFormResponse(form, { feedback: "" }), undefined);
    NodeAssert.equal(mcpElicitationFormResponse(form, { feedback: "😀😀😀" }), undefined);
    for (const field of [
      { type: "string", enum: ["delete", "delete"] },
      { type: "string", enum: [] },
      { type: "string", enum: ["delete"], oneOf: [{ const: "keep" }] },
      { type: "string", minLength: 3, maxLength: 2 },
      { type: "number", enum: ["once", "always"] },
    ])
      NodeAssert.equal(
        describeMcpElicitationForm({
          mode: "form",
          requestedSchema: { type: "object", properties: { decision: field } },
        }).kind,
        "unsupported",
      );
  });

  it.each(["frequency", "approval", "permission", "scope"])(
    "requires explicit %s string choices even with access-like values",
    (key) => {
      const form = describeMcpElicitationForm({
        mode: "form",
        message: "Synthetic explicit selection.",
        requestedSchema: {
          type: "object",
          properties: {
            [key]: { type: "string", enum: ["once", "session", "always"], default: "once" },
          },
          required: [key],
        },
      });
      NodeAssert.equal(form.kind, "form");
      if (form.kind !== "form") return;
      NodeAssert.equal(form.questions[0]?.initialAnswer, undefined);
      NodeAssert.deepStrictEqual(
        form.questions[0]?.options.map((option) => option.value),
        ["once", "session", "always"],
      );
      NodeAssert.equal(mcpElicitationFormResponse(form, {}), undefined);
      NodeAssert.deepStrictEqual(mcpElicitationFormResponse(form, { [key]: "always" }), {
        action: "accept",
        content: { [key]: "always" },
      });
    },
  );

  it("retains boolean-only persistence prompts without treating a boolean choice schema as consent", () => {
    const payload = {
      mode: "form",
      requestedSchema: { type: "object", properties: { persist: { type: "boolean" } } },
    };
    NodeAssert.equal(describeMcpElicitationForm(payload).kind, "permission");
    NodeAssert.equal(
      describeMcpElicitationForm({
        ...payload,
        requestedSchema: {
          type: "object",
          properties: { persist: { type: "boolean", enum: ["once", "always"] } },
        },
      }).kind,
      "unsupported",
    );
  });

  it("keeps deletion choices distinct from cancellation and permission grants", () => {
    const form = describeMcpElicitationForm({
      ...approval,
      requestedSchema: {
        type: "object",
        properties: { decision: { type: "string", enum: ["delete", "keep"] } },
        required: ["decision"],
      },
    });
    NodeAssert.equal(form.kind, "form");
    if (form.kind !== "form") return;
    for (const decision of ["delete", "keep"])
      NodeAssert.deepStrictEqual(mcpElicitationFormResponse(form, { decision }), {
        action: "accept",
        content: { decision },
      });
    NodeAssert.equal(
      describeMcpElicitationForm({ mode: "form", requestedSchema: { properties: {} } }).kind,
      "permission",
    );
    NodeAssert.equal(
      describeMcpElicitationForm({
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: { approval: { type: "string", enum: ["once", "always"] } },
          required: ["approval"],
        },
      }).kind,
      "form",
    );
    for (const requestedSchema of [
      { type: "object", properties: { decision: { type: "string", pattern: "^approve$" } } },
      { type: "object", properties: {}, required: ["missing"] },
      { type: "object", properties: { decision: { type: "number", default: 1 } } },
    ])
      NodeAssert.equal(
        describeMcpElicitationForm({ ...approval, requestedSchema }).kind,
        "unsupported",
      );
  });
});

describe("Codex MCP elicitation approvals", () => {
  const request = {
    mode: "form",
    message: "Allow ChatGPT to use Safari?",
    serverName: "computer-use",
    threadId: "provider-thread-1",
    turnId: "turn-1",
    _meta: {
      app_name: "Safari",
      persist: ["session", "always"],
    },
    requestedSchema: {
      type: "object",
      properties: {
        approval: {
          type: "string",
          oneOf: [
            { const: "once", title: "Allow once" },
            { const: "session", title: "Allow for this session" },
            { const: "always", title: "Always allow Safari" },
          ],
        },
      },
      required: ["approval"],
    },
  } satisfies EffectCodexSchema.McpServerElicitationRequestParams;

  it("preserves the app name and advertised persistence choices", () => {
    NodeAssert.deepStrictEqual(describeMcpElicitation(request), {
      appName: "Safari",
      options: [
        { decision: "cancel", label: "Cancel" },
        { decision: "decline", label: "Decline" },
        { decision: "acceptForSession", label: "Allow for this session" },
        { decision: "acceptAlways", label: "Always allow Safari" },
        { decision: "accept", label: "Approve" },
      ],
    });
  });

  it("returns the accepted form option to Codex", () => {
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(request, "accept"), {
      action: "accept",
      content: { approval: "once" },
    });
  });

  it("returns session-scoped approval in the MCP response", () => {
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(request, "acceptForSession"), {
      action: "accept",
      _meta: { persist: "session" },
      content: { approval: "session" },
    });
  });

  // regression: #8058 show Codex app access approval prompts
  it("returns persistent approval in the MCP response", () => {
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(request, "acceptAlways"), {
      action: "accept",
      _meta: { persist: "always" },
      content: { approval: "always" },
    });
  });

  it("supports boolean permanent-approval fields", () => {
    const booleanRequest = {
      ...request,
      _meta: { app_name: "Safari" },
      requestedSchema: {
        type: "object",
        properties: {
          always: { type: "boolean", title: "Always allow Safari" },
        },
      },
    } satisfies EffectCodexSchema.McpServerElicitationRequestParams;

    NodeAssert.ok(
      describeMcpElicitation(booleanRequest).options.some(
        (option) => option.decision === "acceptAlways",
      ),
    );
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(booleanRequest, "acceptAlways"), {
      action: "accept",
      _meta: { persist: "always" },
      content: { always: true },
    });
  });

  it("preserves valid nullable MCP form fields and persistence choices", () => {
    const nullableRequest = {
      ...request,
      _meta: {
        app_name: null,
        appName: "Safari",
        connector_name: null,
        persist: null,
        target: null,
        tool_params: null,
      },
      requestedSchema: {
        type: "object",
        properties: {
          approval: {
            type: "string",
            title: null,
            description: null,
            default: null,
            enum: ["once", "always"],
            enumNames: null,
          },
        },
        required: ["approval"],
      },
    } satisfies EffectCodexSchema.McpServerElicitationRequestParams;

    NodeAssert.equal(describeMcpElicitation(nullableRequest).appName, "Safari");
    NodeAssert.ok(
      describeMcpElicitation(nullableRequest).options.some(
        (option) => option.decision === "acceptAlways",
      ),
    );
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(nullableRequest, "acceptAlways"), {
      action: "accept",
      _meta: { persist: "always" },
      content: { approval: "always" },
    });
  });

  it("declines required form fields that an approval prompt cannot collect", () => {
    const inputRequest = {
      ...request,
      requestedSchema: {
        type: "object",
        properties: {
          email: { type: "string", format: "email" },
        },
        required: ["email"],
      },
    } satisfies EffectCodexSchema.McpServerElicitationRequestParams;

    NodeAssert.deepStrictEqual(toMcpElicitationResponse(inputRequest, "accept"), {
      action: "cancel",
    });
  });

  it("does not approve URL elicitations without opening their requested URL", () => {
    const urlRequest = {
      mode: "url",
      message: "Finish signing in to continue.",
      serverName: "computer-use",
      threadId: "provider-thread-1",
      turnId: "turn-1",
      elicitationId: "sign-in-1",
      url: "https://example.com/authorize",
    } satisfies EffectCodexSchema.McpServerElicitationRequestParams;

    NodeAssert.deepStrictEqual(toMcpElicitationResponse(urlRequest, "accept"), {
      action: "cancel",
    });
  });

  it("omits persistence choices that cannot satisfy required form fields", () => {
    const onceOnlyRequest = {
      ...request,
      _meta: { app_name: "Safari", persist: ["session", "always"] },
      requestedSchema: {
        type: "object",
        properties: {
          approval: {
            type: "string",
            enum: ["once"],
          },
        },
        required: ["approval"],
      },
    } satisfies EffectCodexSchema.McpServerElicitationRequestParams;

    NodeAssert.deepStrictEqual(describeMcpElicitation(onceOnlyRequest).options, [
      { decision: "cancel", label: "Cancel" },
      { decision: "decline", label: "Decline" },
      { decision: "accept", label: "Approve" },
    ]);
  });
});
