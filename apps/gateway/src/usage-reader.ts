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
 * events are read one event at a time and dropped, the event under way
 * kept up to `maxBytes`; a JSON body is kept, up to `maxBytes`, only until
 * `finish` parses it. Both count against the gateway's cap on bytes in
 * flight (`bytes`); an event or a body that passes either cap stops the
 * reading, and the call's usage is unknown. Nothing read is kept after
 * `finish`.
 */
export type UsageReader = {
  push(chunk: Uint8Array): void;
  finish(): UsageReading;
};

const count = z.number().int().nonnegative();
/** A counter a provider may leave out or send as null: none of its tokens. */
const optionalCount = count.nullish();

const openAiResponsesUsage = z.object({
  input_tokens: count,
  // Both counters are part of `input_tokens`.
  input_tokens_details: z
    .object({
      cached_tokens: optionalCount,
      cache_write_tokens: optionalCount,
    })
    .nullish(),
  output_tokens: count,
});
const embeddingsUsage = z.object({ prompt_tokens: count });
const geminiUsage = z.object({
  // Never null: a call has a prompt, so its usage would be unknown, not 0.
  promptTokenCount: count.optional(),
  cachedContentTokenCount: optionalCount,
  candidatesTokenCount: optionalCount,
  thoughtsTokenCount: optionalCount,
  toolUsePromptTokenCount: optionalCount,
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
            cacheWriteTokens:
              usage.data.input_tokens_details?.cache_write_tokens ?? 0,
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

/** The slice of a stream chunk read at a time, in bytes. */
const SSE_PIECE = 1024;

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
    // The text of the event under way, and the bytes it holds, taken from
    // the gateway's cap on bytes in flight.
    let pending = "";
    let held = 0;
    let stopped = false;
    const boundary = /\r?\n\r?\n/g;
    const readEvent = (event: string) => {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data !== "" && data !== "[DONE]") take(parseJson(data));
    };
    /** Reads the events `pending` completes, searching from `from` on. */
    const readEvents = (from: number) => {
      boundary.lastIndex = from;
      for (;;) {
        const end = boundary.exec(pending);
        if (end === null) return;
        const event = pending.slice(0, end.index);
        const read = end.index + end[0].length;
        const freed = Buffer.byteLength(pending.slice(0, read));
        pending = pending.slice(read);
        bytes.give(Math.min(freed, held));
        held -= Math.min(freed, held);
        readEvent(event);
        boundary.lastIndex = 0;
      }
    };
    // An event larger than the cap, or without room in the bytes in
    // flight, is never assembled: the usage is no longer read, and the
    // call's usage is unknown, its counters read so far a lower bound.
    const dropPending = () => {
      pending = "";
      bytes.give(held);
      held = 0;
    };
    const stop = () => {
      stopped = true;
      dropPending();
    };
    return {
      push(chunk) {
        // In pieces: a chunk of many small events needs no room for all.
        for (let at = 0; at < chunk.byteLength && !stopped; at += SSE_PIECE) {
          const piece = chunk.subarray(at, at + SSE_PIECE);
          if (
            held + piece.byteLength > maxBytes ||
            !bytes.take(piece.byteLength)
          ) {
            stop();
            return;
          }
          held += piece.byteLength;
          // A boundary may start up to three characters back.
          const from = Math.max(0, pending.length - 3);
          pending += decoder.decode(piece, { stream: true });
          readEvents(from);
        }
      },
      finish() {
        if (stopped) return { ...reading(), found: false };
        pending += decoder.decode();
        readEvents(0);
        if (pending !== "") readEvent(pending);
        dropPending();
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
