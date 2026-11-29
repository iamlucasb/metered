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

async function createPasskey(options) {
  return registrationJSON(
    await navigator.credentials.create({ publicKey: creationOptions(options) }),
  );
}

async function usePasskey(options) {
  return assertionJSON(
    await navigator.credentials.get({ publicKey: requestOptions(options) }),
  );
}

/** A passkey check for sensitive operations; renews the session cookie. */
async function recentCheck() {
  const start = await postJSON("/reauth/options");
  const response = await usePasskey(start.options);
  await postJSON("/reauth/verify", { ceremonyId: start.ceremonyId, response });
  document.body.dataset.recent = "yes";
}

function errorBox(container) {
  return container.querySelector('[data-role="error"]');
}

function showError(container, error) {
  const box = errorBox(container);
  if (!box) return;
  box.textContent = (error && ERROR_TEXTS[error.message]) || ERROR_TEXT;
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

const handlers = {
  async setup(form) {
    const data = new FormData(form);
    // The first step only checks the token: its refusal is the token's.
    const start = await postJSON("/setup/options", {
      setupToken: String(data.get("setupToken") || "").trim(),
    }).catch((error) => {
      throw error.message === "refused" ? new Error("setup_token") : error;
    });
    const response = await createPasskey(start.options);
    const done = await postJSON("/setup/verify", {
      ceremonyId: start.ceremonyId,
      response,
      passkeyName: String(data.get("passkeyName") || ""),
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

  async "add-passkey"(form) {
    const name = String(new FormData(form).get("name") || "");
    if (document.body.dataset.recent !== "yes") await recentCheck();
    const start = await postJSON("/security/passkeys/options");
    // The authenticator refuses a passkey it already holds for this admin.
    const response = await createPasskey(start.options).catch((error) => {
      throw error?.name === "InvalidStateError"
        ? new Error("already_registered")
        : error;
    });
    const done = await postJSON("/security/passkeys/verify", {
      ceremonyId: start.ceremonyId,
      response,
      name,
    });
    window.location.assign(done.redirect);
  },
};

document.addEventListener("submit", (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  const action = form.dataset.action;
  if (action && handlers[action]) {
    event.preventDefault();
    run(form, () => handlers[action](form));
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
    run(form.closest("main") || form, async () => {
      await recentCheck();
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
    run(container, async () => {
      const start = await postJSON("/sign-in/options");
      const response = await usePasskey(start.options);
      const done = await postJSON("/sign-in/verify", {
        ceremonyId: start.ceremonyId,
        response,
      });
      window.location.assign(done.redirect);
    });
  } else if (button.dataset.action === "reauth") {
    run(container, async () => {
      await recentCheck();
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

document.addEventListener("change", (event) => {
  const select = event.target;
  if (
    select instanceof HTMLSelectElement &&
    select.dataset.autosubmit === "yes"
  ) {
    select.form?.submit();
  }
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
