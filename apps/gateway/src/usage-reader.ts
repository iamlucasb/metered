import { z } from "zod";
import type { CallBytes } from "./bytes-in-flight";
import { NO_USAGE, type Usage } from "./pricing";
import type { UpstreamCall } from "./upstream";

/** The model and usage a provider reported for a call. */
export type UsageReading = {
  readonly model: string | null;
  readonly usage: Usage;
  /** False when the response carried no usage the gateway could read. */
  readonly found: boolean;
};

/**
 * Reads the usage of a call from the response bytes as they pass, without
 * changing them: `push` every chunk relayed, then `finish`. Server-sent
 * events are read one event at a time and dropped; a JSON body is kept in
 * memory, up to `maxBytes` and while the gateway's cap on bytes in flight
 * has room for it (`bytes`), only until `finish` parses it; one it cannot
 * keep has no usage read. Nothing read is kept after `finish`.
 */
export type UsageReader = {
  push(chunk: Uint8Array): void;
  finish(): UsageReading;
};

const count = z.number().int().nonnegative();

const openAiResponsesUsage = z.object({
  input_tokens: count,
  input_tokens_details: z.object({ cached_tokens: count.optional() }).nullish(),
  output_tokens: count,
});
const embeddingsUsage = z.object({ prompt_tokens: count });
const geminiUsage = z.object({
  promptTokenCount: count.optional(),
  cachedContentTokenCount: count.optional(),
  candidatesTokenCount: count.optional(),
  thoughtsTokenCount: count.optional(),
  toolUsePromptTokenCount: count.optional(),
});
const mistralOcrUsage = z.object({ pages_processed: count });
const modelSchema = z.string().max(256);

type Found = { model?: string; usage?: Usage };

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function modelIn(value: unknown): string | undefined {
  const parsed = modelSchema.safeParse(field(value, "model"));
  return parsed.success ? parsed.data : undefined;
}

/** The usage in one JSON value of a provider's response, if any. */
function usageIn(call: UpstreamCall, value: unknown): Found {
  switch (call.provider) {
    case "openai": {
      if (call.operation === "embeddings") {
        const usage = embeddingsUsage.safeParse(field(value, "usage"));
        return {
          ...withModel(modelIn(value)),
          ...(usage.success && {
            usage: { ...NO_USAGE, inputTokens: usage.data.prompt_tokens },
          }),
        };
      }
      // A response object, or a stream event that carries one
      // (`response.completed`, `response.incomplete`, `response.failed`).
      const response = field(value, "response") ?? value;
      const usage = openAiResponsesUsage.safeParse(field(response, "usage"));
      return {
        ...withModel(modelIn(response)),
        ...(usage.success && {
          usage: {
            ...NO_USAGE,
            inputTokens: usage.data.input_tokens,
            cachedInputTokens:
              usage.data.input_tokens_details?.cached_tokens ?? 0,
            outputTokens: usage.data.output_tokens,
          },
        }),
      };
    }
    case "gemini": {
      const usage = geminiUsage.safeParse(field(value, "usageMetadata"));
      if (!usage.success || field(value, "usageMetadata") === undefined) {
        return {};
      }
      const u = usage.data;
      return {
        usage: {
          ...NO_USAGE,
          inputTokens:
            (u.promptTokenCount ?? 0) + (u.toolUsePromptTokenCount ?? 0),
          cachedInputTokens: u.cachedContentTokenCount ?? 0,
          outputTokens:
            (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
        },
      };
    }
    case "mistral": {
      if (call.operation === "ocr") {
        const usage = mistralOcrUsage.safeParse(field(value, "usage_info"));
        return {
          ...withModel(modelIn(value)),
          ...(usage.success && {
            usage: { ...NO_USAGE, units: usage.data.pages_processed },
          }),
        };
      }
      const usage = embeddingsUsage.safeParse(field(value, "usage"));
      return {
        ...withModel(modelIn(value)),
        ...(usage.success && {
          usage: { ...NO_USAGE, inputTokens: usage.data.prompt_tokens },
        }),
      };
    }
  }
}

function withModel(model: string | undefined): Found {
  return model === undefined ? {} : { model };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function createUsageReader(
  call: UpstreamCall,
  contentType: string | null,
  maxBytes: number,
  bytes: CallBytes,
): UsageReader {
  let model: string | null = call.model;
  let usage: Usage | null = null;

  function take(value: unknown): void {
    const found = usageIn(call, value);
    // The model of the path is what the app asked for and what is priced.
    if (call.model === null && found.model !== undefined) model = found.model;
    // In a stream, the last usage reported is the total.
    if (found.usage !== undefined) usage = found.usage;
  }

  function reading(): UsageReading {
    return { model, usage: usage ?? NO_USAGE, found: usage !== null };
  }

  if (contentType?.toLowerCase().includes("text/event-stream")) {
    const decoder = new TextDecoder();
    let pending = "";
    const takeEvents = (final: boolean) => {
      const events = pending.split(/\r?\n\r?\n/);
      pending = final ? "" : (events.pop() ?? "");
      for (const event of events) {
        const data = event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data !== "" && data !== "[DONE]") take(parseJson(data));
      }
      // An event larger than the cap is not read.
      if (pending.length > maxBytes) pending = "";
    };
    return {
      push(chunk) {
        pending += decoder.decode(chunk, { stream: true });
        takeEvents(false);
      },
      finish() {
        pending += decoder.decode();
        takeEvents(true);
        return reading();
      },
    };
  }

  let chunks: Uint8Array[] = [];
  let size = 0;
  let kept = true;
  return {
    push(chunk) {
      if (!kept) return;
      size += chunk.byteLength;
      if (size <= maxBytes && bytes.take(chunk.byteLength)) {
        chunks.push(chunk);
        return;
      }
      kept = false;
      chunks = [];
      bytes.give(size - chunk.byteLength);
    },
    finish() {
      if (kept) {
        const value = parseJson(Buffer.concat(chunks).toString("utf8"));
        // A Gemini stream without `alt=sse` is one JSON array of responses.
        for (const item of Array.isArray(value) ? value : [value]) take(item);
      }
      chunks = [];
      return reading();
    },
  };
}
