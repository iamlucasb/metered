// The admin's only script: the WebAuthn ceremonies (setup, sign-in, passkey
// check, new passkey), a confirmation before destructive forms, and small
// conveniences. Served from the admin's origin; no inline script (CSP).

const ERROR_TEXT = "La vérification a échoué ou a été annulée. Réessayez.";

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

function showError(container, error) {
  const box = container.querySelector('[data-role="error"]');
  if (!box) return;
  box.textContent =
    error && error.message === "rate_limited"
      ? "Trop de tentatives. Réessayez dans une minute."
      : ERROR_TEXT;
  box.hidden = false;
}

function busy(container, on) {
  for (const button of container.querySelectorAll("button")) {
    button.disabled = on;
  }
}

async function run(container, task) {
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
    const start = await postJSON("/setup/options", {
      setupToken: String(data.get("setupToken") || "").trim(),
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
    const response = await createPasskey(start.options);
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
    if (target) {
      navigator.clipboard.writeText(target.textContent || "").then(() => {
        button.textContent = "Copiée";
      });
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
