import {
  METERED_HEADERS,
  type MeteredErrorType,
  readMeteredError,
} from "@iamlucasb/metered-protocol";
import { expect } from "vitest";
import type { LogLine } from "../gateway";

// Test support: what a consuming app reads to tell a metered error from a
// provider's, checked with the protocol package's own reader.

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Checks that a response is the metered error `type` with `status`: its
 * `X-Metered-Error` header, body and status agree, and its
 * `X-Metered-Request-Id` is found in a log line. Returns the body.
 */
export async function expectMeteredError(
  response: Response,
  logs: readonly LogLine[],
  status: number,
  type: MeteredErrorType,
): Promise<unknown> {
  expect(response.status).toBe(status);
  const body: unknown = await response.json();
  expect(readMeteredError(response.status, response.headers, body)).toEqual(
    expect.objectContaining({ type }),
  );
  const requestId = response.headers.get(METERED_HEADERS.requestId) ?? "";
  expect(requestId).toMatch(UUID);
  expect(logs).toContainEqual(expect.objectContaining({ requestId }));
  return body;
}

/** Checks that a response carries none of the metered error's headers. */
export function expectNoMeteredErrorHeaders(response: Response): void {
  expect(response.headers.get(METERED_HEADERS.error)).toBeNull();
  expect(response.headers.get(METERED_HEADERS.requestId)).toBeNull();
}
