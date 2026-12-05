import { fixture } from "./harness";

// Development support: a fake OpenAI, Vertex AI (and Google's token
// endpoint) and Mistral on 127.0.0.1 that answer with the synthetic
// fixtures, so a local gateway can relay calls without a provider or a key.
// `PORT`, default 4313. Vertex AI answers at any location, so the gateway's
// regions (`/eu/genai/…`) reach it too; its token endpoint takes any
// assertion.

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

const VERTEX_PATH =
  /^\/vertex\/v1beta1\/projects\/[a-z][a-z0-9-]+\/locations\/[a-z][a-z0-9-]+\/publishers\/google\/models\/[A-Za-z0-9._-]+:(generateContent|streamGenerateContent)$/;

/**
 * Google's answer: a token from the token endpoint, or a fixture on a
 * Vertex AI path; null on any other path.
 */
function fakeGoogle(pathname: string): Response | null {
  if (pathname === "/token") {
    return Response.json({
      access_token: "dev-not-a-real-token",
      expires_in: 3600,
      token_type: "Bearer",
    });
  }
  const method = VERTEX_PATH.exec(pathname)?.[1];
  if (method === undefined) return null;
  return method === "generateContent"
    ? new Response(fixture("gemini-generate-content.json"), {
        headers: { "content-type": "application/json" },
      })
    : new Response(fixture("gemini-stream.sse"), {
        headers: { "content-type": "text/event-stream" },
      });
}

const { PORT } = process.env;
const server = Bun.serve({
  port: Number(PORT || 4313),
  hostname: "127.0.0.1",
  fetch(request) {
    const { pathname } = new URL(request.url);
    const route = ROUTES[pathname];
    const googleAnswer =
      request.method === "POST" ? fakeGoogle(pathname) : null;
    if (googleAnswer !== null) return googleAnswer;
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
