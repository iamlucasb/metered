import { describe, expect, it } from "vitest";
import { regionSchema } from "./region.ts";

describe("regionSchema", () => {
  it.each(["eu", "us", "eu-2"])("accepts the region label %j", (label) => {
    expect(regionSchema.parse(label)).toBe(label);
  });

  it.each([
    ["capitals", "EU"],
    ["one character", "e"],
    ["a first character that is not a letter", "1x"],
    ["more than 31 characters", `e${"u".repeat(31)}`],
    ["a dot", "eu.example"],
    ["nothing", ""],
  ])("refuses a label with %s", (_, label) => {
    expect(regionSchema.safeParse(label).success).toBe(false);
  });
});
