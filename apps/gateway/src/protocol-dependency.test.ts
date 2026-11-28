import { USAGE_REF_HEADERS } from "@metered/protocol";
import { describe, expect, it } from "vitest";

describe("@metered/protocol dependency", () => {
  it("resolves the shared contracts from the workspace", () => {
    expect(USAGE_REF_HEADERS.copyRef).toBe("X-Copy-Ref");
  });
});
