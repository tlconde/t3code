import type {
  OrchestrationV2UserInputQuestion,
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderUserInputAnswers,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

const NullableMcpElicitationString = Schema.NullOr(Schema.String);
const McpElicitationMetadata = Schema.Struct({
  app: Schema.optionalKey(NullableMcpElicitationString),
  app_name: Schema.optionalKey(NullableMcpElicitationString),
  appName: Schema.optionalKey(NullableMcpElicitationString),
  connector_name: Schema.optionalKey(NullableMcpElicitationString),
  connectorName: Schema.optionalKey(NullableMcpElicitationString),
  allowPersistentApproval: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  persist: Schema.optionalKey(
    Schema.NullOr(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  ),
  target: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        app: Schema.optionalKey(NullableMcpElicitationString),
        name: Schema.optionalKey(NullableMcpElicitationString),
      }),
    ),
  ),
  tool_params: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        app: Schema.optionalKey(NullableMcpElicitationString),
        app_name: Schema.optionalKey(NullableMcpElicitationString),
      }),
    ),
  ),
});
const McpElicitationFormField = Schema.Struct({
  type: Schema.optionalKey(NullableMcpElicitationString),
  title: Schema.optionalKey(NullableMcpElicitationString),
  description: Schema.optionalKey(NullableMcpElicitationString),
  default: Schema.optionalKey(Schema.Json),
  enum: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  enumNames: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  oneOf: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          const: Schema.String,
          title: Schema.optionalKey(NullableMcpElicitationString),
        }),
      ),
    ),
  ),
});
const McpElicitationForm = Schema.Struct({
  properties: Schema.optionalKey(Schema.Record(Schema.String, McpElicitationFormField)),
  required: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
});
const isMcpElicitationMetadata = Schema.is(McpElicitationMetadata);
const isMcpElicitationForm = Schema.is(McpElicitationForm);

type McpElicitationPersistenceDecision = Extract<
  ProviderApprovalDecision,
  "acceptForSession" | "acceptAlways"
>;

function mcpElicitationPersistenceDecision(
  value: string,
): McpElicitationPersistenceDecision | null {
  const normalized = value.toLowerCase();
  if (normalized.includes("session")) return "acceptForSession";
  if (
    normalized.includes("always") ||
    normalized.includes("permanent") ||
    normalized.includes("forever") ||
    normalized.includes("persistent")
  ) {
    return "acceptAlways";
  }
  return null;
}

// Claude hands over the same MCP request with its own envelope; these are the
// only fields the response is built from.
type McpElicitationResponseInput = {
  readonly mode: string;
  readonly message?: string;
  readonly requestedSchema?: unknown;
};

const SemanticStringField = Schema.Struct({
  type: Schema.Literal("string"),
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  default: Schema.optionalKey(Schema.Json),
  enum: Schema.optionalKey(Schema.Array(Schema.String)),
  enumNames: Schema.optionalKey(Schema.Array(Schema.String)),
  oneOf: Schema.optionalKey(
    Schema.Array(Schema.Struct({ const: Schema.String, title: Schema.optionalKey(Schema.String) })),
  ),
  minLength: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  maxLength: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
const SemanticFormSchema = Schema.Struct({
  type: Schema.Literal("object"),
  properties: Schema.Record(Schema.String, SemanticStringField),
  required: Schema.optionalKey(Schema.Array(Schema.String)),
});
const isSemanticFormSchema = Schema.is(SemanticFormSchema);
const formKeys = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "title",
  "description",
  "$schema",
]);
const fieldKeys = new Set([
  "type",
  "title",
  "description",
  "default",
  "enum",
  "enumNames",
  "oneOf",
  "minLength",
  "maxLength",
]);
const permissionValues = new Set([
  "once",
  "session",
  "always",
  "permanent",
  "forever",
  "persistent",
  "allow",
  "allowonce",
  "allowonceonly",
  "allowthistime",
  "allowforsession",
  "allowalways",
  "accept",
  "acceptonce",
  "approve",
  "approveonce",
  "disallow",
  "deny",
  "reject",
  "decline",
  "cancel",
]);

export type McpSemanticForm = {
  readonly kind: "form";
  readonly fields: typeof SemanticFormSchema.Type;
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
};

/** Access grants and business choices share a wire format, but only access grants can be inferred from consent. */
export function describeMcpElicitationForm(
  payload: McpElicitationResponseInput,
): { readonly kind: "permission" | "unsupported" } | McpSemanticForm {
  const form = mcpElicitationFormFields(payload);
  if (
    payload.mode !== "form" ||
    !form ||
    !Object.keys(form).every((key) => formKeys.has(key)) ||
    (Object.hasOwn(form, "additionalProperties") &&
      typeof Reflect.get(form, "additionalProperties") !== "boolean") ||
    (Object.hasOwn(form, "type") && Reflect.get(form, "type") !== "object")
  )
    return { kind: "unsupported" };
  const entries = Object.entries(form.properties ?? {});
  const required = form.required ?? [];
  if (required.some((key) => !Object.hasOwn(form.properties ?? {}, key)))
    return { kind: "unsupported" };
  const permission = entries.every(([key, field]) => {
    if (
      !Object.keys(field).every(
        (key) => fieldKeys.has(key) && key !== "minLength" && key !== "maxLength",
      ) ||
      (field.enum != null && field.oneOf != null) ||
      field.oneOf?.some((option) =>
        Object.keys(option).some((key) => key !== "const" && key !== "title"),
      )
    )
      return false;
    if (field.type === "boolean") return isMcpElicitationPersistenceField(key, field);
    if (field.type !== undefined && field.type !== null && field.type !== "string") return false;
    const values = mcpElicitationFieldOptions(field).map((option) =>
      option.value.toLowerCase().replace(/[\s_-]/g, ""),
    );
    return (
      values.length > 0 &&
      values.every((value) => permissionValues.has(value)) &&
      values.some((value) => /once|session|always|permanent|forever|persistent/.test(value))
    );
  });
  if (permission) return { kind: "permission" };
  if (!isSemanticFormSchema(payload.requestedSchema)) return { kind: "unsupported" };
  const fields = payload.requestedSchema;
  const questions: OrchestrationV2UserInputQuestion[] = [];
  for (const [key, field] of Object.entries(fields.properties)) {
    if (
      !key.trim() ||
      key !== key.trim() ||
      !Object.keys(field).every((key) => fieldKeys.has(key)) ||
      (field.enum !== undefined && field.oneOf !== undefined) ||
      (field.minLength !== undefined &&
        field.maxLength !== undefined &&
        field.minLength > field.maxLength) ||
      field.oneOf?.some((option) =>
        Object.keys(option).some((key) => key !== "const" && key !== "title"),
      )
    ) {
      return { kind: "unsupported" };
    }
    const options = mcpElicitationFieldOptions(field);
    if (
      (field.enum !== undefined || field.oneOf !== undefined) &&
      (options.length === 0 ||
        options.some((option) => option.value.length === 0) ||
        new Set(options.map((option) => option.value)).size !== options.length)
    ) {
      return { kind: "unsupported" };
    }
    const label = field.title?.trim() || key;
    questions.push({
      id: key,
      header: label,
      question: [
        questions.length === 0 ? payload.message : undefined,
        field.description?.trim() || label,
      ]
        .filter(Boolean)
        .join("\n\n"),
      options: options.map((option) => ({
        value: option.value,
        label: option.label?.trim() || option.value.trim() || JSON.stringify(option.value),
        description: option.label?.trim() || option.value.trim() || JSON.stringify(option.value),
      })),
      allowCustomAnswer: options.length === 0,
      // An empty text seed uses native verbatim editing without selecting an enum or schema default.
      ...(options.length === 0 ? { initialAnswer: "" } : {}),
      required: required.includes(key),
      ...(field.minLength === undefined ? {} : { minLength: field.minLength }),
      ...(field.maxLength === undefined ? {} : { maxLength: field.maxLength }),
    });
  }
  return { kind: "form", fields, questions };
}

/** A missing, malformed or unseen answer never becomes an inferred decision. */
export function mcpElicitationFormResponse(
  form: McpSemanticForm,
  answers: ProviderUserInputAnswers,
): { readonly action: "accept"; readonly content: Record<string, string> } | undefined {
  if (Object.keys(answers).some((key) => !Object.hasOwn(form.fields.properties, key)))
    return undefined;
  const content: Array<[string, string]> = [];
  for (const [key, field] of Object.entries(form.fields.properties)) {
    const required = form.fields.required?.includes(key) === true;
    const value = Object.hasOwn(answers, key) ? answers[key] : undefined;
    if (value === undefined || (!required && value === "")) {
      if (required) return undefined;
      continue;
    }
    if (
      typeof value !== "string" ||
      (field.minLength !== undefined && Array.from(value).length < field.minLength) ||
      (field.maxLength !== undefined && Array.from(value).length > field.maxLength)
    )
      return undefined;
    const options = mcpElicitationFieldOptions(field);
    if (options.length > 0 && !options.some((option) => option.value === value)) return undefined;
    content.push([key, value]);
  }
  return { action: "accept", content: Object.fromEntries(content) };
}

function mcpElicitationFormFields(payload: McpElicitationResponseInput) {
  if (payload.mode === "url" || !isMcpElicitationForm(payload.requestedSchema)) {
    return undefined;
  }
  return payload.requestedSchema;
}

function mcpElicitationFieldOptions(field: typeof McpElicitationFormField.Type) {
  if (field.oneOf) {
    return field.oneOf.map((option) => ({ value: option.const, label: option.title }));
  }
  return (field.enum ?? []).map((value, index) => ({
    value,
    label: field.enumNames?.[index],
  }));
}

function isMcpElicitationPersistenceField(
  key: string,
  field: typeof McpElicitationFormField.Type,
): boolean {
  return (
    mcpElicitationPersistenceDecision(key) !== null ||
    key.toLowerCase() === "persist" ||
    mcpElicitationPersistenceDecision(field.title ?? "") !== null ||
    mcpElicitationPersistenceDecision(field.description ?? "") !== null
  );
}

export function describeMcpElicitation(
  payload: EffectCodexSchema.McpServerElicitationRequestParams,
): { readonly appName: string; readonly options: ReadonlyArray<ProviderApprovalOption> } {
  const metadata = isMcpElicitationMetadata(payload._meta) ? payload._meta : undefined;
  const appName =
    metadata?.app_name ??
    metadata?.appName ??
    metadata?.app ??
    metadata?.target?.app ??
    metadata?.target?.name ??
    metadata?.tool_params?.app_name ??
    metadata?.tool_params?.app ??
    payload.message.match(/^Allow ChatGPT to use (.+?)\?$/i)?.[1] ??
    metadata?.connector_name ??
    metadata?.connectorName ??
    payload.serverName;
  const persistenceOptions = new Map<McpElicitationPersistenceDecision, string>();
  const persist = metadata?.persist;
  for (const value of typeof persist === "string" ? [persist] : (persist ?? [])) {
    const decision = mcpElicitationPersistenceDecision(value);
    if (decision) persistenceOptions.set(decision, "");
  }
  if (metadata?.allowPersistentApproval) {
    persistenceOptions.set("acceptAlways", "");
  }

  const form = mcpElicitationFormFields(payload);
  for (const [key, field] of Object.entries(form?.properties ?? {})) {
    for (const option of mcpElicitationFieldOptions(field)) {
      const decision = mcpElicitationPersistenceDecision(option.value);
      if (decision) persistenceOptions.set(decision, option.label ?? "");
    }
    if (field.type === "boolean" && isMcpElicitationPersistenceField(key, field)) {
      persistenceOptions.set("acceptAlways", field.title ?? "");
    }
  }

  return {
    appName,
    options: [
      { decision: "cancel", label: "Cancel" },
      { decision: "decline", label: "Decline" },
      ...(persistenceOptions.has("acceptForSession") &&
      toMcpElicitationResponse(payload, "acceptForSession").action === "accept"
        ? [
            {
              decision: "acceptForSession" as const,
              label: persistenceOptions.get("acceptForSession") || "Always allow this session",
            },
          ]
        : []),
      ...(persistenceOptions.has("acceptAlways") &&
      toMcpElicitationResponse(payload, "acceptAlways").action === "accept"
        ? [
            {
              decision: "acceptAlways" as const,
              label: persistenceOptions.get("acceptAlways") || "Always allow",
            },
          ]
        : []),
      { decision: "accept", label: "Approve" },
    ],
  };
}

export function toMcpElicitationResponse(
  payload: McpElicitationResponseInput,
  decision: ProviderApprovalDecision,
): EffectCodexSchema.McpServerElicitationRequestResponse {
  if (decision === "decline" || decision === "cancel") {
    return { action: decision };
  }

  // T3 cannot answer these itself. `decline` reads as the user's refusal, and Codex's browser
  // plugin saves it as a thread-wide site denial; `cancel` leaves no saved decision.
  if (payload.mode === "url") {
    return { action: "cancel" };
  }

  const persist =
    decision === "acceptForSession"
      ? "session"
      : decision === "acceptAlways"
        ? "always"
        : undefined;
  const form = mcpElicitationFormFields(payload);
  const content: Record<string, Schema.Json> = {};

  for (const [key, field] of Object.entries(form?.properties ?? {})) {
    const options = mcpElicitationFieldOptions(field);
    const chosenOption = options.find((option) =>
      persist
        ? mcpElicitationPersistenceDecision(option.value) === decision
        : /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i.test(
            option.value.trim(),
          ) && mcpElicitationPersistenceDecision(option.value) === null,
    );
    if (chosenOption) {
      content[key] = chosenOption.value;
    } else if (field.type === "boolean" && isMcpElicitationPersistenceField(key, field)) {
      content[key] = decision === "acceptAlways";
    } else if (field.default !== undefined && field.default !== null) {
      content[key] = field.default;
    }
  }

  if (form?.required?.some((key) => !Object.hasOwn(content, key))) {
    return { action: "cancel" };
  }

  return {
    action: "accept",
    ...(persist ? { _meta: { persist } } : {}),
    ...(form ? { content } : {}),
  };
}
