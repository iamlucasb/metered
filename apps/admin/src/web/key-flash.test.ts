import { describe, expect, it } from "vitest";
import { createKeyFlash } from "./key-flash";

const created = { id: 7, app: "sample-app-prod", key: `mtr_${"k".repeat(43)}` };
const preprod = {
  id: 8,
  app: "sample-app-preprod",
  key: `mtr_${"p".repeat(43)}`,
};

describe("createKeyFlash", () => {
  it("gives new keys back once, to the session and the client they were made for", () => {
    const now = 0;
    const flash = createKeyFlash({ now: () => now });
    flash.put(1, 3, [created, preprod]);
    expect(flash.take(2, 3)).toEqual([]);
    expect(flash.take(1, 4)).toEqual([]);
    expect(flash.take(1, 3)).toEqual([created, preprod]);
    expect(flash.take(1, 3)).toEqual([]);
  });

  it("forgets keys not shown within five minutes", () => {
    let now = 0;
    const flash = createKeyFlash({ now: () => now });
    flash.put(1, 3, [created]);
    now += 5 * 60_000 + 1;
    expect(flash.take(1, 3)).toEqual([]);
  });
});
