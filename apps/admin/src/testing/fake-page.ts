import { readFileSync } from "node:fs";

// Test support: the admin's script (`web/static/admin.js`) run against a
// page of fake elements, a fake network, a fake clock and a fake
// `navigator.credentials`, without a browser or a DOM library. The fakes
// cover what the script uses, no more: compound selectors (`tag`, `.class`,
// `[attr]`, `[attr="value"]`), events that bubble to the document, timers
// the test moves forward.

const SCRIPT = readFileSync(
  new URL("../web/static/admin.js", import.meta.url),
  "utf8",
);

type Listener = (event: FakeEvent) => void;

export type FakeEvent = {
  readonly type: string;
  readonly target: FakeElement | null;
  defaultPrevented: boolean;
  preventDefault(): void;
};

function kebab(key: string): string {
  return key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

/** One compound selector: `button[data-action="x"].card` and the like. */
function matches(element: FakeElement, selector: string): boolean {
  const parts = selector.match(/^[a-z]+|\.[\w-]+|\[[^\]]+\]/g) ?? [];
  if (parts.join("") !== selector.trim()) {
    throw new Error(`fake page: unsupported selector ${selector}`);
  }
  return parts.every((part) => {
    if (part.startsWith(".")) {
      return (element.getAttribute("class") ?? "")
        .split(/\s+/)
        .includes(part.slice(1));
    }
    if (part.startsWith("[")) {
      const [, name = "", value] =
        /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(part) ?? [];
      return value === undefined
        ? element.hasAttribute(name)
        : element.getAttribute(name) === value;
    }
    return element.tagName === part.toUpperCase();
  });
}

export class FakeElement {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  parent: FakeElement | null = null;
  hidden = false;
  disabled = false;
  textContent = "";
  value = "";
  submitted = 0;
  readonly listeners = new Map<string, Listener[]>();
  readonly dataset: Record<string, string | undefined>;

  constructor(tag: string, attributes: Record<string, string> = {}) {
    this.tagName = tag.toUpperCase();
    for (const [name, value] of Object.entries(attributes)) {
      this.setAttribute(name, value);
    }
    this.dataset = new Proxy(
      {},
      {
        get: (_, key) =>
          typeof key === "string"
            ? (this.getAttribute(`data-${kebab(key)}`) ?? undefined)
            : undefined,
        set: (_, key, value) => {
          this.setAttribute(`data-${kebab(String(key))}`, String(value));
          return true;
        },
        deleteProperty: (_, key) => {
          this.removeAttribute(`data-${kebab(String(key))}`);
          return true;
        },
      },
    );
  }

  get name(): string {
    return this.getAttribute("name") ?? "";
  }

  get content(): string {
    return this.getAttribute("content") ?? "";
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  append(...children: FakeElement[]) {
    for (const child of children) {
      child.parent = this;
      this.children.push(child);
    }
  }

  matches(selector: string): boolean {
    return matches(this, selector);
  }

  closest(selector: string): FakeElement | null {
    for (let at: FakeElement | null = this; at !== null; at = at.parent) {
      if (at.matches(selector)) return at;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = [];
    const walk = (element: FakeElement) => {
      for (const child of element.children) {
        if (child.matches(selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  submit() {
    this.submitted += 1;
  }

  focus() {}

  blur() {}
}

class FakeForm extends FakeElement {}
class FakeInput extends FakeElement {}
class FakeSelect extends FakeElement {}

/** An element of the page, its class as a browser would make it. */
export function el(
  tag: string,
  attributes: Record<string, string> = {},
  ...children: FakeElement[]
): FakeElement {
  const element =
    tag === "form"
      ? new FakeForm(tag, attributes)
      : tag === "input"
        ? new FakeInput(tag, attributes)
        : tag === "select"
          ? new FakeSelect(tag, attributes)
          : new FakeElement(tag, attributes);
  const { value } = attributes;
  if (value !== undefined) element.value = value;
  element.append(...children);
  return element;
}

class FakeFormData {
  readonly #form: FakeElement;
  constructor(form: FakeElement) {
    this.#form = form;
  }
  get(name: string): string | null {
    return this.#form.querySelector(`[name="${name}"]`)?.value ?? null;
  }
}

type PendingRequest = {
  readonly url: string;
  readonly body: unknown;
  readonly csrf: string | undefined;
  settle(status: number, json: unknown): void;
};

type Deferred<T> = {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
};

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** What a page's `navigator.credentials` was asked, and its pending answers. */
export type CredentialCall = {
  readonly kind: "create" | "get";
  readonly publicKey: { challenge: Uint8Array };
  /** The fetches started before this call, page load included. */
  readonly fetchesBefore: number;
  answer(): void;
  refuse(name: string): void;
};

/** A credential as a browser hands it over, with fixed fictitious bytes. */
function fakeCredential(kind: "create" | "get") {
  const bytes = (...values: number[]) => new Uint8Array(values).buffer;
  return {
    id: "Y3JlZA",
    rawId: bytes(99, 114, 101, 100),
    type: "public-key",
    authenticatorAttachment: "platform",
    getClientExtensionResults: () => ({}),
    response:
      kind === "create"
        ? {
            clientDataJSON: bytes(1),
            attestationObject: bytes(2),
            getTransports: () => ["internal"],
          }
        : {
            clientDataJSON: bytes(1),
            authenticatorData: bytes(2),
            signature: bytes(3),
            userHandle: bytes(4),
          },
  };
}

export type FakePage = {
  readonly document: {
    readonly body: FakeElement;
    visibilityState: string;
  };
  /** Requests sent and not answered yet, oldest first. */
  readonly pending: PendingRequest[];
  /** Every request sent, by URL, in order. */
  readonly sent: string[];
  readonly credentialCalls: CredentialCall[];
  readonly assigned: string[];
  /** Answers the oldest pending request to `url`, then lets the page run. */
  answer(url: string, json: unknown, status?: number): Promise<void>;
  /** Fires the event on `target`, bubbling up to the document. */
  fire(type: string, target: FakeElement | null): FakeEvent;
  click(target: FakeElement): FakeEvent;
  submit(form: FakeElement): FakeEvent;
  /** Moves the clock on and fires the timers that come due. */
  advance(ms: number): Promise<void>;
  /** Moves the clock on, timers asleep: a hidden tab's. */
  sleep(ms: number): void;
  /** Lets the page's pending promises run. */
  settle(): Promise<void>;
  errorText(container: FakeElement): string | null;
};

/** The admin's script, run on a page whose `<body>` holds `content`. */
export function openFakePage(
  content: FakeElement[],
  options: { recent?: boolean } = {},
): FakePage {
  const head = el("head", {}, el("meta", { name: "csrf-token", content: "t" }));
  const body = el("body", { "data-recent": options.recent ? "yes" : "no" });
  body.append(...content);
  const root = el("html", {}, head, body);
  const documentListeners = new Map<string, Listener[]>();
  let clock = 1_000_000;
  const timers: { id: number; at: number; run: () => void }[] = [];
  let timerIds = 0;
  const pending: PendingRequest[] = [];
  const sent: string[] = [];
  const credentialCalls: CredentialCall[] = [];
  const assigned: string[] = [];

  const settle = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };

  const document = {
    documentElement: root,
    body,
    visibilityState: "visible",
    activeElement: null,
    addEventListener(type: string, listener: Listener) {
      documentListeners.set(type, [
        ...(documentListeners.get(type) ?? []),
        listener,
      ]);
    },
    querySelector: (selector: string) => root.querySelector(selector),
    querySelectorAll: (selector: string) => root.querySelectorAll(selector),
    getElementById: () => null,
    createElement: (tag: string) => el(tag),
  };

  function fire(type: string, target: FakeElement | null): FakeEvent {
    const event: FakeEvent = {
      type,
      target,
      defaultPrevented: false,
      preventDefault() {
        event.defaultPrevented = true;
      },
    };
    for (let at = target; at !== null; at = at.parent) {
      for (const listener of at.listeners.get(type) ?? []) listener(event);
    }
    for (const listener of documentListeners.get(type) ?? []) listener(event);
    return event;
  }

  function fetch(url: string, init: { body: string; headers: object }) {
    const answer = deferred<{ ok: boolean; json(): Promise<unknown> }>();
    sent.push(url);
    pending.push({
      url,
      body: JSON.parse(init.body),
      csrf: (init.headers as Record<string, string>)["x-csrf-token"],
      settle: (status, json) =>
        answer.resolve({
          ok: status < 400,
          json: async () => json,
        }),
    });
    return answer.promise;
  }

  function credentialCall(kind: "create" | "get") {
    return (request: { publicKey: { challenge: Uint8Array } }) => {
      const result = deferred<unknown>();
      credentialCalls.push({
        kind,
        publicKey: request.publicKey,
        fetchesBefore: sent.length,
        answer: () => result.resolve(fakeCredential(kind)),
        refuse: (name) =>
          result.reject(Object.assign(new Error("refused"), { name })),
      });
      return result.promise;
    };
  }

  const globals: Record<string, unknown> = {
    document,
    window: {
      location: { assign: (url: string) => assigned.push(url) },
      confirm: () => true,
    },
    navigator: {
      credentials: {
        create: credentialCall("create"),
        get: credentialCall("get"),
      },
      clipboard: { writeText: async () => {} },
    },
    fetch,
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLFormElement: FakeForm,
    HTMLInputElement: FakeInput,
    HTMLSelectElement: FakeSelect,
    FormData: FakeFormData,
    CSS: { escape: (value: string) => value },
    Date: { now: () => clock },
    setTimeout: (run: () => void, ms: number) => {
      timerIds += 1;
      timers.push({ id: timerIds, at: clock + ms, run });
      return timerIds;
    },
    clearTimeout: (id: number) => {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
  };
  new Function(...Object.keys(globals), SCRIPT)(...Object.values(globals));

  return {
    document,
    pending,
    sent,
    credentialCalls,
    assigned,
    async answer(url, json, status = 200) {
      const index = pending.findIndex((request) => request.url === url);
      const request = pending[index];
      if (request === undefined) throw new Error(`no request to ${url}`);
      pending.splice(index, 1);
      request.settle(status, json);
      await settle();
    },
    fire,
    click: (target) => fire("click", target),
    submit: (form) => fire("submit", form),
    async advance(ms) {
      clock += ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const due = timers[0];
        if (due === undefined || due.at > clock) break;
        timers.shift();
        due.run();
      }
      await settle();
    },
    sleep(ms) {
      clock += ms;
    },
    settle,
    errorText(container) {
      const box = container.querySelector('[data-role="error"]');
      return box === null || box.hidden ? null : box.textContent;
    },
  };
}
