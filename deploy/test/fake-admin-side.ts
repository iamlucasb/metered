import {
  DEV_CATALOG_COMMIT,
  DEV_CATALOG_FILES,
} from "../../apps/admin/src/testing/dev-catalog";
import { createFakeEcb } from "../../apps/admin/src/testing/fake-ecb";
import { createFakeModelsDev } from "../../apps/admin/src/testing/fake-models-dev";
import { startFakeSmtp } from "../../apps/admin/src/testing/fake-smtp";

// Stack test support (deploy/test/stack-test.ts), never deployed. It runs in
// the admin container's network namespace, so the admin reaches it on its
// own loopback, as its settings require for these: a local copy of
// models.dev with the fictitious development catalog (MODELS_DEV_MIRROR_URL,
// 127.0.0.1:4315), the ECB's daily rates file with a fictitious dollar
// rate (ECB_RATES_URL, 127.0.0.1:4317) and an SMTP server that keeps every mail
// (127.0.0.1:2525). GET 127.0.0.1:4316/mails lists the mails received:
// recipients and subject.

/** A header's MIME encoded words (`=?UTF-8?Q?…?=`, `=?UTF-8?B?…?=`) as text. */
function decodeHeader(value: string): string {
  return value
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(
      /=\?utf-8\?([BQ])\?([^?]*)\?=/gi,
      (_all, kind: string, text: string) =>
        kind.toUpperCase() === "B"
          ? Buffer.from(text, "base64").toString("utf8")
          : Buffer.from(
              text
                .replace(/_/g, " ")
                .replace(/=([0-9A-F]{2})/gi, (_m, hex: string) =>
                  String.fromCharCode(Number.parseInt(hex, 16)),
                ),
              "latin1",
            ).toString("utf8"),
    );
}

const smtp = startFakeSmtp(2525);

const modelsDev = Bun.serve({
  port: 4315,
  hostname: "127.0.0.1",
  fetch: createFakeModelsDev(DEV_CATALOG_FILES, DEV_CATALOG_COMMIT).fetch,
});

const ecb = Bun.serve({
  port: 4317,
  hostname: "127.0.0.1",
  fetch: createFakeEcb().fetch,
});

const control = Bun.serve({
  port: 4316,
  hostname: "127.0.0.1",
  fetch: () =>
    Response.json(
      smtp.received.map((mail) => ({
        to: mail.to,
        subject: decodeHeader(
          (
            /^Subject: (.*(?:\r\n[ \t].*)*)/m.exec(mail.data)?.[1] ?? ""
          ).replace(/\r\n[ \t]/g, " "),
        ),
      })),
    ),
});

console.log(
  JSON.stringify({
    msg: "fake models.dev, ECB and SMTP started",
    smtp: smtp.port,
    modelsDev: modelsDev.port,
    ecb: ecb.port,
    control: control.port,
  }),
);
