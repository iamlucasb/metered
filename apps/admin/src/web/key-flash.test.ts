import { describe, expect, it } from "vitest";
import { createKeyFlash } from "./key-flash";

const created = { id: 7, app: "sample-app-prod", key: `mtr_${"k".repeat(43)}` };

describe("createKeyFlash", () => {
  it("gives a new key back once, to the session and the client it was made for", () => {
    const now = 0;
    const flash = createKeyFlash({ now: () => now });
    flash.put(1, 3, created);
    expect(flash.take(2, 3)).toBeNull();
    expect(flash.take(1, 4)).toBeNull();
    expect(flash.take(1, 3)).toEqual(created);
    expect(flash.take(1, 3)).toBeNull();
  });

  it("forgets a key not shown within five minutes", () => {
    let now = 0;
    const flash = createKeyFlash({ now: () => now });
    flash.put(1, 3, created);
    now += 5 * 60_000 + 1;
    expect(flash.take(1, 3)).toBeNull();
  });
});
