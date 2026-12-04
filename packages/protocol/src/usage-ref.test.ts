import { describe, expect, it } from "vitest";
import { INTERNAL_USAGE_REF, readUsageRefs } from "./usage-ref.ts";

const copyRef = "c8f2b6d4a1e94f0b9a7d3c5e2f1a0b9c";
const attemptRef = "Zx3_kQ-9mP2rT7vW";

function headers(values: Record<string, string>): Headers {
  return new Headers(values);
}

describe("readUsageRefs", () => {
  it("reads the copy and attempt refs of a call", () => {
    expect(
      readUsageRefs(
        headers({ "X-Copy-Ref": copyRef, "X-Attempt-Ref": attemptRef }),
      ),
    ).toEqual({ ok: true, copyRef, attemptRef });
  });

  it("files a call without refs under the internal ref", () => {
    expect(readUsageRefs(headers({}))).toEqual({
      ok: true,
      copyRef: INTERNAL_USAGE_REF,
      attemptRef: INTERNAL_USAGE_REF,
    });
  });

  it("accepts a UUID as a ref", () => {
    const uuid = "3f1c9a2e-7b4d-4e8a-9c0f-1a2b3c4d5e6f";
    expect(
      readUsageRefs(headers({ "X-Copy-Ref": uuid, "X-Attempt-Ref": uuid })),
    ).toMatchObject({ ok: true, copyRef: uuid });
  });

  it.each([
    ["too short", "abc123"],
    ["too long", "a".repeat(65)],
    ["a space", "learner 42 essay draft"],
    ["a dot", "copy.0000000000000001"],
    ["an email", "someone@example.com-0001"],
    ["the reserved internal ref", INTERNAL_USAGE_REF],
  ])("refuses a ref with %s", (_case, value) => {
    expect(
      readUsageRefs(headers({ "X-Copy-Ref": value, "X-Attempt-Ref": copyRef })),
    ).toEqual({ ok: false, reason: "malformed X-Copy-Ref" });
  });

  it("refuses a copy ref without an attempt ref", () => {
    expect(readUsageRefs(headers({ "X-Copy-Ref": copyRef }))).toEqual({
      ok: false,
      reason: "X-Copy-Ref and X-Attempt-Ref come together",
    });
  });

  it("refuses an attempt ref without a copy ref", () => {
    expect(readUsageRefs(headers({ "X-Attempt-Ref": attemptRef }))).toEqual({
      ok: false,
      reason: "X-Copy-Ref and X-Attempt-Ref come together",
    });
  });

  it("refuses a malformed attempt ref", () => {
    expect(
      readUsageRefs(
        headers({ "X-Copy-Ref": copyRef, "X-Attempt-Ref": "not a ref!" }),
      ),
    ).toEqual({ ok: false, reason: "malformed X-Attempt-Ref" });
  });
});
