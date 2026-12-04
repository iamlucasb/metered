import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Stack test support (deploy/test/stack-test.ts): a headless Chrome or
// Chromium driven over the DevTools protocol, without a dependency, with a
// virtual WebAuthn authenticator that holds the operator's passkey and
// verifies the user. The browser is the one of the machine: CHROME_PATH, or
// the first one found.

const CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
];

const START_TIMEOUT_MS = 60_000;

/** The last lines of a file, for an error message; empty when unreadable. */
function tail(path: string): string {
  try {
    return readFileSync(path, "utf8").trim().split("\n").slice(-20).join("\n");
  } catch {
    return "";
  }
}

export function findChrome(): string | null {
  const { CHROME_PATH: configured } = process.env;
  if (configured !== undefined && configured !== "") return configured;
  for (const candidate of CANDIDATES) {
    const found = candidate.startsWith("/")
      ? Bun.file(candidate).size > 0
        ? candidate
        : null
      : Bun.which(candidate);
    if (found !== null) return found;
  }
  return null;
}

export type Browser = {
  /** Opens a page and waits for its load event, redirects followed. */
  navigate(url: string): Promise<void>;
  /** Evaluates an expression in the page, promises awaited; its value as JSON. */
  evaluate<T>(expression: string): Promise<T>;
  /** Waits until the expression is truthy in the page. */
  waitFor(expression: string, timeoutMs?: number): Promise<void>;
  close(): void;
};

type Message = {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: {
    result?: { value?: unknown };
    exceptionDetails?: {
      exception?: { description?: string };
      text?: string;
    };
  };
  error?: { message: string };
};

export async function launchBrowser(chrome: string): Promise<Browser> {
  const { CI: ci } = process.env;
  const isCi = ci === "true";
  const profile = mkdtempSync(join(tmpdir(), "metered-stacktest-chrome-"));
  // Chrome's own messages, outside the profile it writes, so that a browser
  // that does not start says why.
  const errors = `${profile}.stderr`;
  const process_ = Bun.spawn(
    [
      chrome,
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--disable-extensions",
      // Runners without user namespaces cannot start Chrome's sandbox.
      ...(isCi ? ["--no-sandbox"] : []),
      "about:blank",
    ],
    { stdout: "ignore", stderr: Bun.file(errors) },
  );
  const close = () => {
    process_.kill();
    rmSync(profile, { recursive: true, force: true });
    rmSync(errors, { force: true });
  };
  try {
    let port = "";
    // A fresh CI runner takes eight to ten seconds and more to start Chrome:
    // the former ten-second limit failed the journey now and then.
    for (
      let i = 0;
      i < START_TIMEOUT_MS / 100 && port === "" && process_.exitCode === null;
      i += 1
    ) {
      await Bun.sleep(100);
      try {
        port =
          readFileSync(join(profile, "DevToolsActivePort"), "utf8").split(
            "\n",
          )[0] ?? "";
      } catch {
        port = "";
      }
    }
    if (port === "") {
      const exit =
        process_.exitCode === null
          ? `no DevTools port after ${START_TIMEOUT_MS / 1000} s`
          : `exited with ${process_.exitCode}`;
      throw new Error(
        `the browser did not start (${exit}): ${tail(errors) || "no output"}`,
      );
    }
    const targets = (await (
      await fetch(`http://127.0.0.1:${port}/json/list`)
    ).json()) as { type: string; webSocketDebuggerUrl: string }[];
    const page = targets.find((target) => target.type === "page");
    if (page === undefined) throw new Error("the browser has no page");
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("no socket")), {
        once: true,
      });
    });

    let nextId = 0;
    const pending = new Map<
      number,
      { resolve: (m: Message) => void; reject: (e: Error) => void }
    >();
    const listeners = new Set<(m: Message) => void>();
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as Message;
      if (message.id !== undefined) {
        const waiting = pending.get(message.id);
        pending.delete(message.id);
        if (message.error !== undefined) {
          waiting?.reject(new Error(message.error.message));
        } else waiting?.resolve(message);
        return;
      }
      for (const listener of listeners) listener(message);
    });
    const send = (method: string, params: Record<string, unknown> = {}) => {
      nextId += 1;
      const id = nextId;
      socket.send(JSON.stringify({ id, method, params }));
      return new Promise<Message>((resolve, reject) =>
        pending.set(id, { resolve, reject }),
      );
    };
    const nextEvent = (method: string, timeoutMs: number) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(listener);
          reject(new Error(`no ${method}`));
        }, timeoutMs);
        const listener = (message: Message) => {
          if (message.method !== method) return;
          clearTimeout(timer);
          listeners.delete(listener);
          resolve();
        };
        listeners.add(listener);
      });
    // Confirmation dialogs are accepted, as the operator would.
    listeners.add((message) => {
      if (message.method === "Page.javascriptDialogOpening") {
        void send("Page.handleJavaScriptDialog", { accept: true });
      }
    });

    await send("Page.enable");
    await send("Runtime.enable");
    await send("WebAuthn.enable", { enableUI: false });
    await send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });

    const evaluate = async <T>(expression: string): Promise<T> => {
      const answer = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      const details = answer.result?.exceptionDetails;
      if (details !== undefined) {
        throw new Error(
          details.exception?.description ?? details.text ?? "page error",
        );
      }
      return answer.result?.result?.value as T;
    };

    return {
      async navigate(url) {
        const loaded = nextEvent("Page.loadEventFired", 20_000);
        await send("Page.navigate", { url });
        await loaded;
      },
      evaluate,
      async waitFor(expression, timeoutMs = 15_000) {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          const value = await evaluate<unknown>(expression).catch(() => false);
          if (value) return;
          if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${expression}`);
          }
          await Bun.sleep(200);
        }
      },
      close() {
        socket.close();
        close();
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
