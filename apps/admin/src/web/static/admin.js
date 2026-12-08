// The admin's script: the WebAuthn ceremonies (setup, sign-in, passkey
// check, new passkey), a confirmation before destructive forms, the theme
// choice, the command palette and the keyboard shortcuts. Served from the
// admin's origin; the only inline script sets the theme before paint (CSP
// hash, `layout.tsx`).

const ERROR_TEXT = "La vérification a échoué ou a été annulée. Réessayez.";

/** What went wrong, in words, by the error each step throws. */
const ERROR_TEXTS = {
  rate_limited: "Trop de tentatives. Réessayez dans une minute.",
  setup_token:
    "Ce jeton de mise en service n'est pas valable, ou il a expiré : relancez la commande pour en obtenir un nouveau.",
  already_registered:
    "Cette passkey est déjà enregistrée : choisissez-en une autre, d'un autre fournisseur.",
  not_allowed:
    "Le navigateur a refusé ou la demande a expiré : cliquez de nouveau.",
  renewed: "La demande de passkey a été renouvelée : cliquez de nouveau.",
  checked: "Identité confirmée : cliquez de nouveau pour ajouter la passkey.",
  recent_check_required:
    "Votre vérification par passkey a expiré : cliquez de nouveau pour la refaire.",
};

function bytesOf(base64url) {
  const base64 = base64url.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

function base64urlOf(buffer) {
  let binary = "";
  for (const byte of new Uint8Array(buffer))
    binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function withIds(descriptors) {
  return (descriptors || []).map((descriptor) => ({
    ...descriptor,
    id: bytesOf(descriptor.id),
  }));
}

function creationOptions(json) {
  return {
    ...json,
    challenge: bytesOf(json.challenge),
    user: { ...json.user, id: bytesOf(json.user.id) },
    excludeCredentials: withIds(json.excludeCredentials),
  };
}

function requestOptions(json) {
  return {
    ...json,
    challenge: bytesOf(json.challenge),
    allowCredentials: withIds(json.allowCredentials),
  };
}

function registrationJSON(credential) {
  const response = credential.response;
  return {
    id: credential.id,
    rawId: base64urlOf(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: base64urlOf(response.clientDataJSON),
      attestationObject: base64urlOf(response.attestationObject),
      transports: response.getTransports ? response.getTransports() : [],
    },
    clientExtensionResults: credential.getClientExtensionResults(),
    authenticatorAttachment: credential.authenticatorAttachment || undefined,
  };
}

function assertionJSON(credential) {
  const response = credential.response;
  return {
    id: credential.id,
    rawId: base64urlOf(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: base64urlOf(response.clientDataJSON),
      authenticatorData: base64urlOf(response.authenticatorData),
      signature: base64urlOf(response.signature),
      userHandle: response.userHandle
        ? base64urlOf(response.userHandle)
        : undefined,
    },
    clientExtensionResults: credential.getClientExtensionResults(),
    authenticatorAttachment: credential.authenticatorAttachment || undefined,
  };
}

async function postJSON(url, body) {
  const csrf = document.querySelector('meta[name="csrf-token"]');
  const headers = { "content-type": "application/json" };
  if (csrf) headers["x-csrf-token"] = csrf.content;
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body || {}),
    credentials: "same-origin",
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "refused");
  return data;
}

/** Calls WebAuthn at once; the browser's answer comes as JSON. */
async function createPasskey(options) {
  return registrationJSON(
    await navigator.credentials.create({ publicKey: creationOptions(options) }),
  );
}

/** Calls WebAuthn at once; the browser's answer comes as JSON. */
async function usePasskey(options) {
  return assertionJSON(
    await navigator.credentials.get({ publicKey: requestOptions(options) }),
  );
}

function errorBox(container) {
  return container.querySelector('[data-role="error"]');
}

function errorText(error) {
  if (error?.name === "NotAllowedError") return ERROR_TEXTS.not_allowed;
  const text = error && ERROR_TEXTS[error.message];
  if (text) return text;
  // A browser's refusal keeps its name, for the one who reports it.
  return error?.name && error.name !== "Error"
    ? `${ERROR_TEXT} (${error.name})`
    : ERROR_TEXT;
}

function showError(container, error) {
  const box = errorBox(container);
  if (!box) return;
  box.textContent = errorText(error);
  box.hidden = false;
}

function busy(container, on) {
  for (const button of container.querySelectorAll("button")) {
    button.disabled = on;
  }
}

async function run(container, task) {
  const box = errorBox(container);
  if (box) box.hidden = true;
  busy(container, true);
  try {
    await task();
  } catch (error) {
    showError(container, error);
  } finally {
    busy(container, false);
  }
}

// Safari lets a page call WebAuthn only within the operator's click
// (transient activation), which a network round trip after the click can
// outlast on a slow link. So each ceremony's options are fetched before the
// click (on page load, or when the operator heads for a form that needs a
// passkey check), renewed before the server's 5 minutes run out, and the
// click calls WebAuthn before anything else. Without fresh options, the click
// fetches new ones and asks for another: never WebAuthn after a network wait.

const CEREMONY_URLS = {
  setup: "/setup/options",
  "sign-in": "/sign-in/options",
  reauth: "/reauth/options",
  "add-passkey": "/security/passkeys/options",
};

/**
 * The server keeps a ceremony 5 minutes (`CEREMONY_LIFETIME_MS`, `auth.ts`):
 * renewed after 4, which leaves the operator a minute or more in the prompt.
 */
const CEREMONY_FRESH_MS = 4 * 60_000;

/**
 * By purpose, the options fetched ahead of the click: `body`, what they are
 * fetched with; `wanted`, whether the page still needs them; `request`, the
 * fetch under way; `ready`, the server's start and when it came; `renewal`,
 * the timer that renews it.
 */
const prefetches = {};

function prefetchOf(purpose) {
  if (!prefetches[purpose]) prefetches[purpose] = {};
  return prefetches[purpose];
}

function sameBody(a, b) {
  return JSON.stringify(a || {}) === JSON.stringify(b || {});
}

function isFresh(ready) {
  return Boolean(ready) && Date.now() - ready.at < CEREMONY_FRESH_MS;
}

/** Marks the page when a ceremony is ready, for the stack test to wait on. */
function markReady(purpose, on) {
  if (on) document.body.setAttribute(`data-ready-${purpose}`, "yes");
  else document.body.removeAttribute(`data-ready-${purpose}`);
}

function dropPrefetched(purpose) {
  const entry = prefetchOf(purpose);
  clearTimeout(entry.renewal);
  entry.ready = undefined;
  markReady(purpose, false);
}

/** Fetches a ceremony's options ahead of the click, a fetch under way kept. */
function prefetch(purpose, body) {
  const entry = prefetchOf(purpose);
  entry.wanted = true;
  if (entry.request && sameBody(entry.body, body)) return entry.request;
  dropPrefetched(purpose);
  entry.body = body;
  const request = postJSON(CEREMONY_URLS[purpose], body)
    .then(
      (start) => {
        if (entry.request !== request) return;
        entry.ready = { start, at: Date.now() };
        markReady(purpose, true);
        entry.renewal = setTimeout(
          () => prefetchQuietly(purpose, body),
          CEREMONY_FRESH_MS,
        );
      },
      (error) => {
        // The first step of the setup only checks the token.
        if (purpose === "setup" && error.message === "refused") {
          throw new Error("setup_token");
        }
        // The passkey check expired since the page came: it comes first.
        if (error.message === "recent_check_required") {
          document.body.dataset.recent = "no";
          prefetchQuietly("reauth");
        }
        throw error;
      },
    )
    .finally(() => {
      if (entry.request === request) entry.request = undefined;
    });
  entry.request = request;
  return request;
}

/** `prefetch` in the background: a refusal shows on the click. */
function prefetchQuietly(purpose, body) {
  prefetch(purpose, body).catch(() => {});
}

/** Prefetches a ceremony unless it is ready or on its way. */
function want(purpose, body) {
  const entry = prefetchOf(purpose);
  if (entry.request && sameBody(entry.body, body)) return;
  if (isFresh(entry.ready) && sameBody(entry.body, body)) return;
  prefetchQuietly(purpose, body);
}

/** The fresh options of a ceremony, used up; null when none is ready. */
function takePrefetched(purpose, body) {
  const entry = prefetchOf(purpose);
  const ready = entry.ready;
  entry.wanted = false;
  dropPrefetched(purpose);
  return isFresh(ready) && sameBody(entry.body, body) ? ready.start : null;
}

/**
 * A ceremony on the operator's click: `begin` calls WebAuthn at once, within
 * the click, with options fetched ahead; `finish` sends the browser's answer
 * to the server; `after`, once it is accepted, goes on. Without fresh
 * options, new ones come and the operator clicks again.
 */
function runCeremony(container, purpose, body, begin, finish, after) {
  const start = takePrefetched(purpose, body);
  if (start === null) {
    run(container, async () => {
      await prefetch(purpose, body);
      throw new Error("renewed");
    });
    return;
  }
  let answer;
  try {
    answer = begin(start.options);
  } catch (error) {
    answer = Promise.reject(error);
  }
  run(container, async () => {
    let done;
    try {
      done = await finish(start.ceremonyId, await answer);
    } catch (error) {
      // Used up: the next click gets new options.
      prefetchQuietly(purpose, body);
      throw error;
    }
    if (after) await after(done);
  });
}

/** A passkey check for sensitive operations; renews the session cookie. */
function recentCheck(container, after) {
  runCeremony(
    container,
    "reauth",
    undefined,
    usePasskey,
    async (ceremonyId, response) => {
      await postJSON("/reauth/verify", { ceremonyId, response });
      document.body.dataset.recent = "yes";
    },
    after,
  );
}

function setupBody(form) {
  const data = new FormData(form);
  return { setupToken: String(data.get("setupToken") || "").trim() };
}

const SETUP_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The setup token, once typed in full, fetches the ceremony. */
function wantSetup(form) {
  const body = setupBody(form);
  if (SETUP_TOKEN.test(body.setupToken)) want("setup", body);
}

const handlers = {
  setup(form) {
    const passkeyName = String(new FormData(form).get("passkeyName") || "");
    runCeremony(
      form,
      "setup",
      setupBody(form),
      createPasskey,
      async (ceremonyId, response) => {
        const done = await postJSON("/setup/verify", {
          ceremonyId,
          response,
          passkeyName,
        });
        const section = document.querySelector('[data-role="recovery-codes"]');
        const list = section.querySelector('[data-role="codes"]');
        for (const code of done.recoveryCodes) {
          const item = document.createElement("li");
          const text = document.createElement("code");
          text.textContent = code;
          item.append(text);
          list.append(item);
        }
        form.hidden = true;
        section.hidden = false;
      },
    );
  },

  "add-passkey"(form) {
    // Two ceremonies need two clicks: the check, then the new passkey.
    if (document.body.dataset.recent !== "yes") {
      recentCheck(form, async () => {
        await prefetch("add-passkey");
        throw new Error("checked");
      });
      return;
    }
    const name = String(new FormData(form).get("name") || "");
    runCeremony(
      form,
      "add-passkey",
      undefined,
      // The authenticator refuses a passkey it already holds for this admin.
      (options) =>
        createPasskey(options).catch((error) => {
          throw error?.name === "InvalidStateError"
            ? new Error("already_registered")
            : error;
        }),
      async (ceremonyId, response) => {
        const done = await postJSON("/security/passkeys/verify", {
          ceremonyId,
          response,
          name,
        });
        window.location.assign(done.redirect);
      },
    );
  },
};

document.addEventListener("submit", (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  const action = form.dataset.action;
  if (action && handlers[action]) {
    event.preventDefault();
    handlers[action](form);
    return;
  }
  if (form.dataset.confirm && !window.confirm(form.dataset.confirm)) {
    event.preventDefault();
    return;
  }
  if (
    form.dataset.needsRecent === "yes" &&
    document.body.dataset.recent !== "yes"
  ) {
    event.preventDefault();
    recentCheck(form.closest("main") || form, async () => {
      form.submit();
    });
  }
});

document.addEventListener("click", (event) => {
  const button =
    event.target instanceof Element
      ? event.target.closest("button[data-action]")
      : null;
  if (!button) return;
  const container = button.closest(".card") || document.body;
  if (button.dataset.action === "sign-in") {
    runCeremony(
      container,
      "sign-in",
      undefined,
      usePasskey,
      async (ceremonyId, response) => {
        const done = await postJSON("/sign-in/verify", {
          ceremonyId,
          response,
        });
        window.location.assign(done.redirect);
      },
    );
  } else if (button.dataset.action === "reauth") {
    recentCheck(container, async () => {
      // A path of this origin only: `//host` would leave it.
      const next = button.dataset.next || "/";
      window.location.assign(/^\/(?![/\\])/.test(next) ? next : "/");
    });
  } else if (button.dataset.action === "copy") {
    const target = document.getElementById(button.dataset.target || "");
    const text = button.dataset.copy || target?.textContent || "";
    if (text) {
      const label = button.textContent;
      navigator.clipboard.writeText(text).then(
        () => {
          button.textContent = "Copié";
        },
        () => {
          button.textContent = "Copie impossible : sélectionnez le texte";
        },
      );
      setTimeout(() => {
        button.textContent = label;
      }, 4000);
    }
  }
});

// The ceremonies this page may need, fetched ahead.

const setupForm = document.querySelector('form[data-action="setup"]');
if (setupForm) {
  setupForm.addEventListener("input", () => wantSetup(setupForm));
  wantSetup(setupForm);
}
if (document.querySelector('button[data-action="sign-in"]')) want("sign-in");
if (document.querySelector('button[data-action="reauth"]')) want("reauth");
if (document.querySelector('form[data-action="add-passkey"]')) {
  want(document.body.dataset.recent === "yes" ? "add-passkey" : "reauth");
}

/** A form that needs a passkey check: fetched when the operator heads for it. */
function headingForCheck(event) {
  if (
    document.body.dataset.recent !== "yes" &&
    event.target instanceof Element &&
    event.target.closest('form[data-needs-recent="yes"]')
  ) {
    want("reauth");
  }
}
document.addEventListener("pointerover", headingForCheck);
document.addEventListener("focusin", headingForCheck);

// A hidden tab's timers may sleep past the renewal: renewed on its return.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  for (const [purpose, entry] of Object.entries(prefetches)) {
    if (entry.wanted && !entry.request && !isFresh(entry.ready)) {
      prefetchQuietly(purpose, entry.body);
    }
  }
});

document.addEventListener("change", (event) => {
  const select = event.target;
  if (
    select instanceof HTMLSelectElement &&
    select.dataset.autosubmit === "yes"
  ) {
    select.form?.submit();
  }
});

// The invoice dialog: its credits follow the amount before tax ÷ the credit
// price, half up to the hundredth, until the operator types his own; the
// server computes them the same way when they are left empty.

/** A decimal as typed (`50`, `0,5`), in units of 10^-decimals, or null. */
function decimalUnits(text, decimals) {
  const match = new RegExp(`^(\\d{1,9})(?:[.,](\\d{0,${decimals}}))?$`).exec(
    text.replace(/[\s\u00a0\u202f]/g, ""),
  );
  if (!match) return null;
  const fraction = (match[2] || "").padEnd(decimals, "0");
  return Number(match[1]) * 10 ** decimals + Number(fraction);
}

document.addEventListener("input", (event) => {
  const field = event.target;
  const form =
    field instanceof Element
      ? field.closest('form[data-credits-from-amount="yes"]')
      : null;
  if (!form) return;
  const credits = form.querySelector('[name="credits"]');
  if (!credits) return;
  if (field === credits) {
    credits.dataset.typed = credits.value.trim() === "" ? "no" : "yes";
    return;
  }
  if (credits.dataset.typed === "yes") return;
  const amountCents = decimalUnits(
    form.querySelector('[name="amount"]')?.value ?? "",
    2,
  );
  const priceMicroEur = decimalUnits(
    form.querySelector('[name="creditPrice"]')?.value ?? "",
    6,
  );
  if (amountCents === null || !priceMicroEur) {
    credits.value = "";
    return;
  }
  const hundredths = Math.floor(
    (2 * amountCents * 1_000_000 + priceMicroEur) / (2 * priceMicroEur),
  );
  credits.value = `${Math.floor(hundredths / 100)},${String(hundredths % 100).padStart(2, "0")}`;
});

// On a phone, the sidebar folds into a menu that this button opens.

document.addEventListener("click", (event) => {
  const toggle =
    event.target instanceof Element
      ? event.target.closest("[data-menu-toggle]")
      : null;
  if (!toggle) return;
  const open = toggle.getAttribute("aria-expanded") !== "true";
  toggle.setAttribute("aria-expanded", open ? "true" : "false");
  toggle.textContent = open ? "Fermer" : "Menu";
  document.body.dataset.menu = open ? "open" : "closed";
});

// Theme: Auto follows the system; Clair and Sombre are kept in localStorage.

const THEME_KEY = "metered-theme";

function storedTheme() {
  try {
    const theme = localStorage.getItem(THEME_KEY);
    return theme === "light" || theme === "dark" ? theme : "auto";
  } catch {
    return "auto";
  }
}

function applyTheme(choice) {
  if (choice === "light" || choice === "dark") {
    document.documentElement.dataset.theme = choice;
  } else {
    delete document.documentElement.dataset.theme;
  }
  for (const button of document.querySelectorAll("[data-theme-choice]")) {
    button.setAttribute(
      "aria-pressed",
      button.dataset.themeChoice === choice ? "true" : "false",
    );
  }
}

applyTheme(storedTheme());

document.addEventListener("click", (event) => {
  const button =
    event.target instanceof Element
      ? event.target.closest("[data-theme-choice]")
      : null;
  if (!button) return;
  const choice = button.dataset.themeChoice;
  try {
    if (choice === "auto") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, choice);
  } catch {
    // Private browsing: the choice lasts for this page only.
  }
  applyTheme(choice);
});

// Overlays: the command palette and the shortcuts help.

const palette = document.querySelector("[data-palette]");
const help = document.querySelector("[data-help]");
let lastFocus = null;

function openOverlay(overlay) {
  if (!overlay) return;
  for (const other of [palette, help]) {
    if (other && other !== overlay) other.hidden = true;
  }
  if (overlay.hidden) lastFocus = document.activeElement;
  overlay.hidden = false;
  const input = overlay.querySelector("input");
  if (input) {
    input.value = "";
    input.focus();
    searchPalette("");
  } else {
    overlay.querySelector("[role=dialog]")?.setAttribute("tabindex", "-1");
    overlay.querySelector("[role=dialog]")?.focus();
  }
}

function closeOverlays() {
  let closed = false;
  for (const overlay of [palette, help]) {
    if (overlay && !overlay.hidden) {
      // Hidden, the field would keep the focus until the next frame.
      if (overlay.contains(document.activeElement))
        document.activeElement.blur();
      overlay.hidden = true;
      closed = true;
    }
  }
  if (closed && lastFocus instanceof HTMLElement) lastFocus.focus();
  return closed;
}

const KIND_LABELS = {
  screen: "Écran",
  client: "Client",
  "app-key": "Clé d'app",
  copy: "Copie",
};

let paletteItems = [];
let paletteActive = 0;
let paletteRequest = 0;
let paletteTimer = null;

function renderPalette() {
  const list = palette.querySelector("[role=listbox]");
  const input = palette.querySelector("input");
  list.replaceChildren();
  paletteItems.forEach((item, index) => {
    const option = document.createElement("div");
    option.id = `palette-option-${index}`;
    option.setAttribute("role", "option");
    option.setAttribute(
      "aria-selected",
      index === paletteActive ? "true" : "false",
    );
    const link = document.createElement("a");
    link.href = item.href;
    link.tabIndex = -1;
    const kind = document.createElement("span");
    kind.className = "palette-kind";
    kind.textContent = KIND_LABELS[item.kind] || "";
    const label = document.createElement("span");
    label.className =
      item.kind === "copy" || item.kind === "app-key"
        ? "palette-label mono"
        : "palette-label";
    label.textContent = item.label;
    const hint = document.createElement("kbd");
    hint.textContent = item.hint;
    link.append(kind, label, hint);
    option.append(link);
    list.append(option);
  });
  if (paletteItems.length === 0) {
    const empty = document.createElement("p");
    empty.className = "palette-empty";
    empty.textContent = "Aucun résultat.";
    list.append(empty);
  }
  if (paletteItems.length > 0) {
    input.setAttribute(
      "aria-activedescendant",
      `palette-option-${paletteActive}`,
    );
    document
      .getElementById(`palette-option-${paletteActive}`)
      ?.scrollIntoView({ block: "nearest" });
  } else {
    input.removeAttribute("aria-activedescendant");
  }
}

async function searchPalette(query) {
  const request = ++paletteRequest;
  try {
    const response = await fetch(`/palette?q=${encodeURIComponent(query)}`, {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    });
    if (!response.ok) return;
    const data = await response.json();
    if (request !== paletteRequest) return;
    paletteItems = Array.isArray(data.items) ? data.items : [];
    paletteActive = 0;
    renderPalette();
  } catch {
    // The admin is unreachable: the palette stays as it was.
  }
}

if (palette) {
  palette.addEventListener("input", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement)) return;
    clearTimeout(paletteTimer);
    paletteTimer = setTimeout(() => searchPalette(input.value), 120);
  });
  palette.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (paletteItems.length === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      paletteActive =
        (paletteActive + step + paletteItems.length) % paletteItems.length;
      renderPalette();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const item = paletteItems[paletteActive];
      if (item) window.location.assign(item.href);
    }
  });
}

for (const overlay of [palette, help]) {
  overlay?.addEventListener("click", (event) => {
    if (event.target === overlay) closeOverlays();
  });
}

document.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest("[data-palette-open]")) openOverlay(palette);
  else if (target?.closest("[data-help-open]")) openOverlay(help);
});

// Shortcuts: ⌘K or Ctrl+K, `g` then a letter, `?`, Esc. Not while typing.

function typing(target) {
  return (
    target instanceof HTMLElement &&
    target.closest("input, textarea, select, [contenteditable]") !== null
  );
}

let goPending = false;
let goTimer = null;

document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    if (!palette) return;
    event.preventDefault();
    if (palette.hidden) openOverlay(palette);
    else closeOverlays();
    return;
  }
  if (event.key === "Escape") {
    if (closeOverlays()) event.preventDefault();
    return;
  }
  if (typing(event.target) || event.metaKey || event.ctrlKey || event.altKey) {
    return;
  }
  if (
    (palette && !palette.hidden) ||
    (help && !help.hidden && event.key !== "?")
  ) {
    return;
  }
  if (goPending) {
    goPending = false;
    clearTimeout(goTimer);
    const link = document.querySelector(`[data-go="${CSS.escape(event.key)}"]`);
    if (link) {
      event.preventDefault();
      window.location.assign(link.getAttribute("href"));
    }
    return;
  }
  if (event.key === "g" && document.querySelector("[data-go]")) {
    goPending = true;
    goTimer = setTimeout(() => {
      goPending = false;
    }, 1500);
    return;
  }
  if (event.key === "?" && help) {
    event.preventDefault();
    if (help.hidden) openOverlay(help);
    else closeOverlays();
  }
});
