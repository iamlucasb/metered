import { describe, expect, it } from "vitest";
import { USAGE_REF_HEADERS } from "./usage-ref-headers.ts";

describe("USAGE_REF_HEADERS", () => {
  it("names the copy and attempt reference headers of the gateway contract", () => {
    expect(USAGE_REF_HEADERS).toEqual({
      copyRef: "X-Copy-Ref",
      attemptRef: "X-Attempt-Ref",
    });
  });
});
