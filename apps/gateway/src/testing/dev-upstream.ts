import { fixture } from "./harness";

// Development support: a fake OpenAI and Mistral on 127.0.0.1 that answer
// with the synthetic fixtures, so a local gateway can relay calls without a
// provider or a key. `PORT`, default 4313. Gemini is left out: it needs a
// service account.

const ROUTES: Record<string, { file: string; type: string }> = {
  "/openai/v1/responses": {
    file: "openai-responses.json",
    type: "application/json",
  },
  "/openai/v1/embeddings": {
    file: "openai-embeddings.json",
    type: "application/json",
  },
  "/mistral/v1/ocr": { file: "mistral-ocr.json", type: "application/json" },
  "/mistral/v1/embeddings": {
    file: "mistral-embeddings.json",
    type: "application/json",
  },
};

const { PORT } = process.env;
const server = Bun.serve({
  port: Number(PORT || 4313),
  hostname: "127.0.0.1",
  fetch(request) {
    const route = ROUTES[new URL(request.url).pathname];
    if (request.method !== "POST" || route === undefined) {
      return new Response("not found", { status: 404 });
    }
    return new Response(fixture(route.file), {
      headers: { "content-type": route.type },
    });
  },
});

console.log(
  JSON.stringify({
    level: "info",
    msg: "fake upstream started",
    port: server.port ?? null,
  }),
);
