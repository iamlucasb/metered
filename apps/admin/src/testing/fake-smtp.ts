import type { Socket } from "bun";

// Test and development support: a tiny SMTP server on 127.0.0.1 that
// accepts every mail and keeps it in memory, so no test or local run ever
// reaches a real mail server. Plain SMTP, no TLS, no authentication.

/** A mail the fake server received. */
export type ReceivedMail = {
  readonly from: string;
  readonly to: string[];
  /** The message as sent: headers, a blank line, the body. */
  readonly data: string;
};

export type FakeSmtp = {
  readonly port: number;
  readonly received: ReceivedMail[];
  /** Refuse every message with a 554 while true. */
  refuse: boolean;
  /** Called on each mail, after it is kept. */
  onMail?: (mail: ReceivedMail) => void;
  stop(): void;
};

type Session = {
  buffer: string;
  from: string;
  to: string[];
  data: string[] | null;
};

export function startFakeSmtp(port = 0): FakeSmtp {
  const fake: FakeSmtp = {
    port: 0,
    received: [],
    refuse: false,
    stop: () => {},
  };
  const sessions = new Map<Socket<undefined>, Session>();
  const reply = (socket: Socket<undefined>, line: string) =>
    socket.write(`${line}\r\n`);

  function onLine(socket: Socket<undefined>, session: Session, line: string) {
    if (session.data !== null) {
      if (line === ".") {
        const mail = {
          from: session.from,
          to: session.to,
          data: session.data.join("\r\n"),
        };
        session.data = null;
        session.to = [];
        if (fake.refuse) {
          reply(socket, "554 refused by the fake server");
          return;
        }
        fake.received.push(mail);
        fake.onMail?.(mail);
        reply(socket, "250 kept");
        return;
      }
      session.data.push(line.startsWith("..") ? line.slice(1) : line);
      return;
    }
    const command = line.slice(0, 4).toUpperCase();
    if (command === "EHLO" || command === "HELO") {
      reply(socket, "250-fake-smtp");
      reply(socket, "250 8BITMIME");
    } else if (command === "MAIL") {
      session.from = /<([^>]*)>/.exec(line)?.[1] ?? "";
      reply(socket, "250 ok");
    } else if (command === "RCPT") {
      session.to.push(/<([^>]*)>/.exec(line)?.[1] ?? "");
      reply(socket, "250 ok");
    } else if (command === "DATA") {
      session.data = [];
      reply(socket, "354 go on");
    } else if (command === "QUIT") {
      reply(socket, "221 bye");
      socket.end();
    } else {
      reply(socket, "250 ok");
    }
  }

  const server = Bun.listen<undefined>({
    hostname: "127.0.0.1",
    port,
    socket: {
      open(socket) {
        sessions.set(socket, { buffer: "", from: "", to: [], data: null });
        reply(socket, "220 fake-smtp ready");
      },
      data(socket, chunk) {
        const session = sessions.get(socket);
        if (session === undefined) return;
        session.buffer += chunk.toString("utf8");
        let end = session.buffer.indexOf("\r\n");
        while (end !== -1) {
          const line = session.buffer.slice(0, end);
          session.buffer = session.buffer.slice(end + 2);
          onLine(socket, session, line);
          end = session.buffer.indexOf("\r\n");
        }
      },
      close(socket) {
        sessions.delete(socket);
      },
    },
  });
  return Object.assign(fake, {
    port: server.port,
    stop: () => server.stop(true),
  });
}
