import type { Operation, UpstreamCall } from "./upstream";

// What the gateway refuses before sending a call (ADR 0022): anything that
// would hide the usage from the response it reads, run the call where it
// cannot meter it, or add a cost its price list does not hold. It refuses;
// it never rewrites (ADR 0003). The messages name the rule, never a value
// the app sent.

/** Why a call is refused, with a 400 and nothing forwarded. */
export type CallRefusal = {
  readonly type:
    | "unsupported_query"
    | "unsupported_header"
    | "unsupported_body"
    | "unsupported_option"
    | "unsupported_tool"
    | "missing_model";
  readonly message: string;
};

/** A body checked: refused, or accepted with the model the call asks for. */
export type BodyCheck =
  | { readonly kind: "refused"; readonly refusal: CallRefusal }
  | { readonly kind: "accepted"; readonly model: string };

/**
 * The query each operation accepts. Google's APIs read system parameters
 * (`fields`, `alt`, `$fields`, `prettyPrint`…) that strip or re-encode the
 * response; a Gemini stream may only ask for server-sent events, as the
 * client library does. The other providers' routes take no query.
 */
function queryAccepted(operation: Operation, search: string): boolean {
  const params = [...new URLSearchParams(search)];
  if (params.length === 0) return true;
  if (operation !== "streamGenerateContent" || params.length !== 1) {
    return false;
  }
  const [name, value] = params[0] ?? [];
  return name === "alt" && value === "sse";
}

/** A field mask header strips fields, the usage included, from Google's responses. */
const REFUSED_HEADERS = ["x-goog-fieldmask"];

/** The JSON content types; any other encoding of the body is refused. */
const JSON_CONTENT_TYPE = /^application\/json\s*(;.*)?$/i;

/** Checks made before reading the body: the query and the headers. */
export function refusalBeforeBody(
  call: UpstreamCall,
  search: string,
  headers: Headers,
): CallRefusal | null {
  if (!queryAccepted(call.operation, search)) {
    return {
      type: "unsupported_query",
      message:
        "This route takes no query parameter, except alt=sse on a Gemini stream.",
    };
  }
  for (const name of REFUSED_HEADERS) {
    if (headers.has(name)) {
      return {
        type: "unsupported_header",
        message: `${name} is not accepted: the gateway reads the usage of every response.`,
      };
    }
  }
  const contentType = headers.get("content-type");
  if (contentType !== null && !JSON_CONTENT_TYPE.test(contentType)) {
    return {
      type: "unsupported_header",
      message: "The body must be sent as application/json.",
    };
  }
  return null;
}

type JsonObject = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** OpenAI tools billed as tokens; the hosted ones are billed apart. */
const OPENAI_TOOL_TYPES = new Set(["function", "custom"]);
/** OpenAI service tiers billed at the standard price. */
const OPENAI_STANDARD_TIERS = new Set(["auto", "default"]);
/** Gemini tools billed as tokens; grounding and search are billed apart. */
const GEMINI_TOOL_FIELDS = new Set(["functionDeclarations", "codeExecution"]);

/** The fields of each body the checks read; the rest is not looked at. */
type OpenAiResponsesFields = {
  readonly background?: unknown;
  readonly service_tier?: unknown;
  readonly prompt?: unknown;
  readonly tools?: unknown;
};
type OpenAiToolFields = { readonly type?: unknown };
type GeminiFields = { readonly tools?: unknown };
type MistralOcrFields = {
  readonly document_annotation_format?: unknown;
  readonly bbox_annotation_format?: unknown;
};

function isOpenAiTool(tool: unknown): boolean {
  if (!isObject(tool)) return false;
  const { type }: OpenAiToolFields = tool;
  return typeof type === "string" && OPENAI_TOOL_TYPES.has(type);
}

function openAiResponsesRefusal(
  body: OpenAiResponsesFields,
): CallRefusal | null {
  if (present(body.background) && body.background !== false) {
    return {
      type: "unsupported_option",
      message:
        "background is not accepted: the gateway meters only the calls it relays to the end.",
    };
  }
  if (present(body.service_tier)) {
    const tier = body.service_tier;
    if (typeof tier !== "string" || !OPENAI_STANDARD_TIERS.has(tier)) {
      return {
        type: "unsupported_option",
        message:
          "service_tier is not accepted, except auto and default: other tiers have no price on the gateway.",
      };
    }
  }
  if (present(body.prompt)) {
    return {
      type: "unsupported_option",
      message:
        "prompt is not accepted: a stored prompt may add tools the gateway cannot price.",
    };
  }
  const tools = body.tools;
  if (present(tools)) {
    if (!Array.isArray(tools) || !tools.every(isOpenAiTool)) {
      return {
        type: "unsupported_tool",
        message:
          "Only function and custom tools are accepted: hosted tools are billed apart and have no price on the gateway.",
      };
    }
  }
  return null;
}

function geminiRefusal(body: GeminiFields): CallRefusal | null {
  const tools = body.tools;
  if (!present(tools)) return null;
  const accepted =
    Array.isArray(tools) &&
    tools.every(
      (tool) =>
        isObject(tool) &&
        Object.keys(tool).every((field) => GEMINI_TOOL_FIELDS.has(field)),
    );
  if (accepted) return null;
  return {
    type: "unsupported_tool",
    message:
      "Only functionDeclarations and codeExecution tools are accepted: grounding and search are billed apart and have no price on the gateway.",
  };
}

function mistralOcrRefusal(body: MistralOcrFields): CallRefusal | null {
  if (
    present(body.document_annotation_format) ||
    present(body.bbox_annotation_format)
  ) {
    return {
      type: "unsupported_option",
      message:
        "Annotations are not accepted: they are priced apart and have no price on the gateway.",
    };
  }
  return null;
}

function optionRefusal(
  call: UpstreamCall,
  value: JsonObject,
): CallRefusal | null {
  switch (call.operation) {
    case "responses":
      return openAiResponsesRefusal(value);
    case "generateContent":
    case "streamGenerateContent":
      return geminiRefusal(value);
    case "ocr":
      return mistralOcrRefusal(value);
    case "embeddings":
      return null;
  }
}

type ModelField = { readonly model?: unknown };

/**
 * Checks made on the body, read but never changed: it must be a JSON
 * object, without the options and tools that run or bill the call outside
 * what the gateway meters, and name its model, unless its path does
 * (Gemini), so that the key's limits and the price list can be checked
 * before the call is sent.
 */
export function checkBody(call: UpstreamCall, body: Uint8Array): BodyCheck {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(body));
  } catch {
    value = undefined;
  }
  if (!isObject(value)) {
    return {
      kind: "refused",
      refusal: {
        type: "unsupported_body",
        message: "The body must be a JSON object.",
      },
    };
  }
  const refusal = optionRefusal(call, value);
  if (refusal !== null) return { kind: "refused", refusal };
  const { model }: ModelField = value;
  const named = call.model ?? (typeof model === "string" ? model : "");
  if (named === "") {
    return {
      kind: "refused",
      refusal: {
        type: "missing_model",
        message: "The body must name the model.",
      },
    };
  }
  return { kind: "accepted", model: named };
}
