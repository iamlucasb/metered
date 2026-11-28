# Provider fixtures

Synthetic provider responses, written by hand from the providers' documented
response shapes (OpenAI Responses and Embeddings, Gemini `generateContent`
on Vertex AI, Mistral OCR and Embeddings). Nothing here was captured from real
traffic (ADR 0005); every text is invented, every model id is an example.
The marker `SYNTHETIC-OUTPUT-MARKER` lets the tests prove that no output
reaches the logs or the usage store.
