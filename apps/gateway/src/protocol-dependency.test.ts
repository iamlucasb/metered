import { USAGE_REF_HEADERS } from "@iamlucasb/metered-protocol";
import { describe, expect, it } from "vitest";

describe("@iamlucasb/metered-protocol dependency", () => {
  it("resolves the shared contracts from the workspace", () => {
    expect(USAGE_REF_HEADERS.copyRef).toBe("X-Copy-Ref");
  });
});
