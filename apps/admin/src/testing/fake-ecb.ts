// Development and stack test support: the ECB's daily reference rates file
// (`eurofxref-daily.xml`), in its shape, with a fictitious dollar rate and
// today's day, served on localhost by `bun run dev` and beside the admin in
// the stack test (ECB_RATES_URL). No network.

/** The file the ECB publishes, with one day and its USD rate only. */
export function ecbDailyFile(day: string, usdPerEur: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
	<gesmes:subject>Reference rates</gesmes:subject>
	<gesmes:Sender>
		<gesmes:name>European Central Bank</gesmes:name>
	</gesmes:Sender>
	<Cube>
		<Cube time='${day}'>
			<Cube currency='USD' rate='${usdPerEur}'/>
		</Cube>
	</Cube>
</gesmes:Envelope>
`;
}

/** The fictitious rate served: 1 EUR = 1.25 USD, so 1 USD = 0.80 EUR. */
export const FAKE_ECB_USD_PER_EUR = "1.25";

/** The ECB's file at `/eurofxref-daily.xml`, dated today (UTC). */
export function createFakeEcb(
  options: { readonly usdPerEur?: string; readonly now?: () => number } = {},
): { fetch(request: Request): Response } {
  const now = options.now ?? Date.now;
  return {
    fetch(request) {
      if (new URL(request.url).pathname !== "/eurofxref-daily.xml") {
        return new Response("Not Found", { status: 404 });
      }
      const day = new Date(now()).toISOString().slice(0, 10);
      return new Response(
        ecbDailyFile(day, options.usdPerEur ?? FAKE_ECB_USD_PER_EUR),
        { headers: { "content-type": "text/xml" } },
      );
    },
  };
}
