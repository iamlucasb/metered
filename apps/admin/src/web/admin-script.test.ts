import { describe, expect, it } from "vitest";
import { el, type FakePage, openFakePage } from "../testing/fake-page";

// The admin's script and its WebAuthn ceremonies. Safari lets a page call
// WebAuthn only within the operator's click: the options come before the
// click, and the click calls WebAuthn before any network wait.

const MINUTE = 60_000;

/** A server's start of a ceremony, with fictitious bytes. */
function start(ceremonyId: string, challenge: string) {
  return {
    ceremonyId,
    options: {
      challenge,
      user: { id: "dXNlcg", name: "operator", displayName: "Operator" },
      excludeCredentials: [],
      allowCredentials: [],
    },
  };
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function errorBox() {
  return el("p", { "data-role": "error" });
}

function signInPage() {
  const button = el("button", { type: "button", "data-action": "sign-in" });
  const card = el("div", { class: "card" }, button, errorBox());
  return { page: openFakePage([card]), button, card };
}

function reauthPage() {
  const button = el("button", {
    type: "button",
    "data-action": "reauth",
    "data-next": "/keys",
  });
  const card = el("div", { class: "card" }, button, errorBox());
  return { page: openFakePage([el("main", {}, card)]), button, card };
}

function securityPage(recent: boolean) {
  const form = el(
    "form",
    { "data-action": "add-passkey" },
    el("input", { name: "name", value: "Téléphone" }),
    el("button", { type: "submit" }),
    errorBox(),
  );
  return { page: openFakePage([el("main", {}, form)], { recent }), form };
}

function setupPage() {
  const token = el("input", { name: "setupToken" });
  const form = el(
    "form",
    { "data-action": "setup", class: "card" },
    token,
    el("input", { name: "passkeyName", value: "Passkey principale" }),
    el("button", { type: "submit" }),
    errorBox(),
  );
  const codes = el("ol", { "data-role": "codes" });
  const section = el("section", { "data-role": "recovery-codes" }, codes);
  section.hidden = true;
  return { page: openFakePage([form, section]), form, token, codes, section };
}

function sensitivePage() {
  const button = el("button", { type: "submit" });
  const form = el(
    "form",
    { method: "post", action: "/keys/1/revoke", "data-needs-recent": "yes" },
    button,
  );
  const main = el("main", {}, form, errorBox());
  return { page: openFakePage([main]), form, button, main };
}

function lastCall(page: FakePage) {
  const call = page.credentialCalls.at(-1);
  if (call === undefined) throw new Error("no WebAuthn call");
  return call;
}

describe("the sign-in ceremony", () => {
  it("fetches its options on page load and calls WebAuthn within the click, before any request", async () => {
    const { page, button } = signInPage();
    expect(page.sent).toEqual(["/sign-in/options"]);
    await page.answer("/sign-in/options", start("c1", "Y2hhbA"));

    page.click(button);

    // No await between the click and this line: the call is synchronous.
    expect(page.credentialCalls).toHaveLength(1);
    const call = lastCall(page);
    expect(call.kind).toBe("get");
    expect(text(call.publicKey.challenge)).toBe("chal");
    expect(call.fetchesBefore).toBe(1);
    expect(page.pending).toHaveLength(0);

    call.answer();
    await page.settle();
    const verify = page.pending[0];
    expect(verify?.url).toBe("/sign-in/verify");
    expect(verify?.body).toMatchObject({ ceremonyId: "c1" });
    await page.answer("/sign-in/verify", { redirect: "/" });
    expect(page.assigned).toEqual(["/"]);
  });

  it("clicked before its options came, waits for them and asks for another click, without WebAuthn", async () => {
    const { page, button, card } = signInPage();

    page.click(button);
    expect(page.credentialCalls).toHaveLength(0);
    // The fetch under way is kept, not started anew.
    expect(page.sent).toEqual(["/sign-in/options"]);
    await page.answer("/sign-in/options", start("c1", "Y2hhbA"));
    expect(page.credentialCalls).toHaveLength(0);
    expect(page.errorText(card)).toBe(
      "La demande de passkey a été renouvelée : cliquez de nouveau.",
    );

    page.click(button);
    expect(lastCall(page).kind).toBe("get");
    expect(page.errorText(card)).toBeNull();
  });

  it("renews its options before the server's five minutes run out", async () => {
    const { page } = signInPage();
    await page.answer("/sign-in/options", start("c1", "Y2hhbA"));
    await page.advance(3 * MINUTE);
    expect(page.sent).toEqual(["/sign-in/options"]);
    await page.advance(1 * MINUTE);
    expect(page.sent).toEqual(["/sign-in/options", "/sign-in/options"]);
  });

  it("with options grown stale behind a sleeping tab, fetches new ones on the click and asks for another", async () => {
    const { page, button, card } = signInPage();
    await page.answer("/sign-in/options", start("c1", "Y2hhbA"));
    page.sleep(4 * MINUTE + 1);

    page.click(button);
    expect(page.credentialCalls).toHaveLength(0);
    expect(page.sent).toEqual(["/sign-in/options", "/sign-in/options"]);
    await page.answer("/sign-in/options", start("c2", "bmV3"));
    expect(page.errorText(card)).toBe(
      "La demande de passkey a été renouvelée : cliquez de nouveau.",
    );
    page.click(button);
    expect(text(lastCall(page).publicKey.challenge)).toBe("new");
  });

  it("renews stale options when the tab shows again", async () => {
    const { page } = signInPage();
    await page.answer("/sign-in/options", start("c1", "Y2hhbA"));
    page.sleep(2 * MINUTE);
    page.fire("visibilitychange", null);
    expect(page.sent).toEqual(["/sign-in/options"]);
    page.sleep(3 * MINUTE);
    page.document.visibilityState = "hidden";
    page.fire("visibilitychange", null);
    expect(page.sent).toEqual(["/sign-in/options"]);
    page.document.visibilityState = "visible";
    page.fire("visibilitychange", null);
    expect(page.sent).toEqual(["/sign-in/options", "/sign-in/options"]);
  });

  it("when the tab shows again, fetches options whose renewal failed", async () => {
    const { page } = signInPage();
    await page.answer("/sign-in/options", start("c1", "Y2hhbA"));
    await page.advance(4 * MINUTE);
    await page.answer("/sign-in/options", { error: "rate_limited" }, 429);
    expect(page.sent).toHaveLength(2);
    page.fire("visibilitychange", null);
    expect(page.sent).toHaveLength(3);
  });

  it("names a browser's refusal, and has new options ready for the next click", async () => {
    const { page, button, card } = signInPage();
    await page.answer("/sign-in/options", start("c1", "Y2hhbA"));
    page.click(button);
    lastCall(page).refuse("NotAllowedError");
    await page.settle();
    expect(page.errorText(card)).toBe(
      "Le navigateur a refusé ou la demande a expiré : cliquez de nouveau.",
    );
    expect(page.sent).toEqual(["/sign-in/options", "/sign-in/options"]);
    await page.answer("/sign-in/options", start("c2", "bmV3"));
    page.click(button);
    expect(text(lastCall(page).publicKey.challenge)).toBe("new");
  });

  it("keeps the name of another refusal of the browser", async () => {
    const { page, button, card } = signInPage();
    await page.answer("/sign-in/options", start("c1", "Y2hhbA"));
    page.click(button);
    lastCall(page).refuse("SecurityError");
    await page.settle();
    expect(page.errorText(card)).toBe(
      "La vérification a échoué ou a été annulée. Réessayez. (SecurityError)",
    );
  });
});

describe("the passkey check (reauth)", () => {
  it("on its page, fetches its options on load and calls WebAuthn within the click", async () => {
    const { page, button } = reauthPage();
    expect(page.sent).toEqual(["/reauth/options"]);
    await page.answer("/reauth/options", start("r1", "Y2hhbA"));

    page.click(button);
    expect(lastCall(page)).toMatchObject({ kind: "get", fetchesBefore: 1 });

    lastCall(page).answer();
    await page.settle();
    expect(page.pending[0]?.body).toMatchObject({ ceremonyId: "r1" });
    expect(page.pending[0]?.csrf).toBe("t");
    await page.answer("/reauth/verify", { ok: true });
    expect(page.assigned).toEqual(["/keys"]);
  });

  it("before a form that needs it, is fetched when the operator heads for the form, then runs within the submit", async () => {
    const { page, form, button } = sensitivePage();
    expect(page.sent).toEqual([]);
    page.fire("pointerover", button);
    page.fire("focusin", button);
    expect(page.sent).toEqual(["/reauth/options"]);
    await page.answer("/reauth/options", start("r1", "Y2hhbA"));

    const event = page.submit(form);
    expect(event.defaultPrevented).toBe(true);
    expect(lastCall(page)).toMatchObject({ kind: "get", fetchesBefore: 1 });

    lastCall(page).answer();
    await page.settle();
    await page.answer("/reauth/verify", { ok: true });
    expect(form.submitted).toBe(1);
    expect(page.document.body.getAttribute("data-recent")).toBe("yes");
  });

  it("before a form that needs it, submitted before its options came, asks for another submit", async () => {
    const { page, form, main } = sensitivePage();
    page.submit(form);
    expect(page.credentialCalls).toHaveLength(0);
    await page.answer("/reauth/options", start("r1", "Y2hhbA"));
    expect(page.errorText(main)).toBe(
      "La demande de passkey a été renouvelée : cliquez de nouveau.",
    );
    expect(form.submitted).toBe(0);
    page.submit(form);
    expect(lastCall(page).kind).toBe("get");
  });

  it("is not fetched when the last check is recent", () => {
    const button = el("button", { type: "submit" });
    const form = el("form", { "data-needs-recent": "yes" }, button);
    const page = openFakePage([el("main", {}, form)], { recent: true });
    page.fire("pointerover", button);
    const event = page.submit(form);
    expect(page.sent).toEqual([]);
    expect(event.defaultPrevented).toBe(false);
  });
});

describe("adding a passkey", () => {
  it("with a recent check, fetches its options on load and calls WebAuthn within the submit", async () => {
    const { page, form } = securityPage(true);
    expect(page.sent).toEqual(["/security/passkeys/options"]);
    await page.answer("/security/passkeys/options", start("a1", "Y2hhbA"));

    page.submit(form);
    expect(lastCall(page)).toMatchObject({ kind: "create", fetchesBefore: 1 });

    lastCall(page).answer();
    await page.settle();
    expect(page.pending[0]?.body).toMatchObject({
      ceremonyId: "a1",
      name: "Téléphone",
    });
    await page.answer("/security/passkeys/verify", {
      redirect: "/security?added=1",
    });
    expect(page.assigned).toEqual(["/security?added=1"]);
  });

  it("names a passkey the authenticator already holds", async () => {
    const { page, form } = securityPage(true);
    await page.answer("/security/passkeys/options", start("a1", "Y2hhbA"));
    page.submit(form);
    lastCall(page).refuse("InvalidStateError");
    await page.settle();
    expect(page.errorText(form)).toBe(
      "Cette passkey est déjà enregistrée : choisissez-en une autre, d'un autre fournisseur.",
    );
  });

  it("without a recent check, checks first within the submit, then asks for another submit to create it", async () => {
    const { page, form } = securityPage(false);
    expect(page.sent).toEqual(["/reauth/options"]);
    await page.answer("/reauth/options", start("r1", "Y2hhbA"));

    page.submit(form);
    expect(lastCall(page)).toMatchObject({ kind: "get", fetchesBefore: 1 });
    lastCall(page).answer();
    await page.settle();
    await page.answer("/reauth/verify", { ok: true });
    expect(page.credentialCalls).toHaveLength(1);
    await page.answer("/security/passkeys/options", start("a1", "bmV3"));
    // The check went through: no other one is fetched.
    expect(page.sent).toEqual([
      "/reauth/options",
      "/reauth/verify",
      "/security/passkeys/options",
    ]);
    expect(page.errorText(form)).toBe(
      "Identité confirmée : cliquez de nouveau pour ajouter la passkey.",
    );

    page.submit(form);
    expect(lastCall(page).kind).toBe("create");
    expect(text(lastCall(page).publicKey.challenge)).toBe("new");
  });

  it("when the check expired since the page came, turns to the check", async () => {
    const { page, form } = securityPage(true);
    await page.answer(
      "/security/passkeys/options",
      { error: "recent_check_required" },
      403,
    );
    expect(page.document.body.getAttribute("data-recent")).toBe("no");
    await page.answer("/reauth/options", start("r1", "Y2hhbA"));
    page.submit(form);
    expect(lastCall(page).kind).toBe("get");
  });
});

describe("the first passkey (setup)", () => {
  const TOKEN = "T".repeat(43);

  it("fetches its options once the token is typed in full, and calls WebAuthn within the submit", async () => {
    const { page, form, token, codes, section } = setupPage();
    token.value = TOKEN.slice(0, 20);
    page.fire("input", token);
    expect(page.sent).toEqual([]);
    token.value = TOKEN;
    page.fire("input", token);
    expect(page.pending[0]?.body).toEqual({ setupToken: TOKEN });
    await page.answer("/setup/options", start("s1", "Y2hhbA"));
    expect(page.document.body.getAttribute("data-ready-setup")).toBe("yes");

    page.submit(form);
    expect(lastCall(page)).toMatchObject({ kind: "create", fetchesBefore: 1 });
    lastCall(page).answer();
    await page.settle();
    expect(page.pending[0]?.body).toMatchObject({
      ceremonyId: "s1",
      passkeyName: "Passkey principale",
    });
    await page.answer("/setup/verify", {
      recoveryCodes: ["AAAA-BBBB-CCCC-DDDD"],
      redirect: "/",
    });
    expect(codes.children).toHaveLength(1);
    expect(section.hidden).toBe(false);
    expect(form.hidden).toBe(true);
  });

  it("names a refused token as the token", async () => {
    const { page, form, token } = setupPage();
    token.value = TOKEN;
    page.fire("input", token);
    await page.answer("/setup/options", { error: "refused" }, 400);
    page.submit(form);
    expect(page.credentialCalls).toHaveLength(0);
    await page.answer("/setup/options", { error: "refused" }, 400);
    expect(page.errorText(form)).toContain("jeton");
  });

  it("with another token than the one fetched for, fetches anew and asks for another submit", async () => {
    const { page, form, token } = setupPage();
    token.value = TOKEN;
    page.fire("input", token);
    await page.answer("/setup/options", start("s1", "Y2hhbA"));
    token.value = "U".repeat(43);
    page.submit(form);
    expect(page.credentialCalls).toHaveLength(0);
    expect(page.pending[0]?.body).toEqual({ setupToken: "U".repeat(43) });
  });
});

describe("the invoice dialog", () => {
  function invoiceForm() {
    const amount = el("input", { name: "amount" });
    const creditPrice = el("input", { name: "creditPrice", value: "0,50" });
    const credits = el("input", { name: "credits" });
    const form = el(
      "form",
      { "data-credits-from-amount": "yes" },
      amount,
      creditPrice,
      credits,
    );
    return { page: openFakePage([form]), amount, creditPrice, credits };
  }

  it("fills the credits with the amount before tax ÷ the credit price, as typed", () => {
    const { page, amount, creditPrice, credits } = invoiceForm();
    amount.value = "50";
    page.fire("input", amount);
    expect(credits.value).toBe("100,00");
    creditPrice.value = "0,3";
    page.fire("input", creditPrice);
    expect(credits.value).toBe("166,67");
    amount.value = "pas un montant";
    page.fire("input", amount);
    expect(credits.value).toBe("");
  });

  it("leaves credits the operator typed alone", () => {
    const { page, amount, credits } = invoiceForm();
    credits.value = "95";
    page.fire("input", credits);
    amount.value = "50";
    page.fire("input", amount);
    expect(credits.value).toBe("95");
    // Emptied, they follow the amount again.
    credits.value = "";
    page.fire("input", credits);
    page.fire("input", amount);
    expect(credits.value).toBe("100,00");
  });
});
