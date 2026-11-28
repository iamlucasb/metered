import { describe, expect, it } from "vitest";
import { runSetupCommand } from "./setup-command";

describe("admin:setup", () => {
  it("shows a setup token once, with the page to open", () => {
    const result = runSetupCommand({
      hasOperator: () => false,
      issueSetupToken: () => "a".repeat(43),
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("/setup");
    expect(result.output).toContain("a".repeat(43));
  });

  it("refuses once the admin has an operator", () => {
    const result = runSetupCommand({
      hasOperator: () => true,
      issueSetupToken: () => {
        throw new Error("not expected");
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("already set up");
  });
});
