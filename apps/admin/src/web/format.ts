// How the admin shows and reads numbers, amounts and dates: French
// conventions, amounts computed in integers (ADR 0004), days as
// `31/01/2030` and times in the operator's time zone (`OPERATOR_TIME_ZONE`).
// Months of usage and statements stay UTC months.

const NARROW_SPACE = "\u202f";
const NO_BREAK_SPACE = "\u00a0";

/** An integer with its thousands grouped: `1 234 567`. */
export function formatCount(value: number): string {
  return String(Math.trunc(value)).replace(
    /\B(?=(\d{3})+(?!\d))/g,
    NARROW_SPACE,
  );
}

/**
 * A count and its noun, singular under 2 as French has it: `0 appel`,
 * `1 appel`, `2 appels`.
 */
export function formatCountOf(
  count: number,
  singular: string,
  plural: string,
): string {
  return `${formatCount(count)} ${Math.abs(count) < 2 ? singular : plural}`;
}

function dollars(units: number, decimals: number): string {
  const scale = 10 ** decimals;
  const whole = Math.floor(units / scale);
  const fraction = String(units % scale).padStart(decimals, "0");
  return `${formatCount(whole)},${fraction}`;
}

/** Micro-dollars as dollars with four decimals, rounded half up. */
export function formatUsd(microUsd: number): string {
  return dollars(Math.floor((microUsd + 50) / 100), 4);
}

/** Micro-dollars as dollars with all six decimals. */
export function formatUsdExact(microUsd: number): string {
  return dollars(microUsd, 6);
}

/** Micro-dollars as dollars without trailing zeros: `20`, `2,5`, `0,000001`. */
export function formatUsdShort(microUsd: number): string {
  return formatUsdExact(microUsd).replace(/,?0+$/, "");
}

/**
 * A price list amount (USD, at most six decimals) without trailing zeros:
 * `1`, `0,1`, `0,000001`.
 */
export function formatPrice(usd: number): string {
  return formatUsdExact(Math.round(usd * 1_000_000)).replace(/,?0+$/, "");
}

let displayTimeZone = "Europe/Paris";

/** Sets the operator's time zone, set once at start: every time shows in it. */
export function setDisplayTimeZone(timeZone: string): void {
  displayTimeZone = timeZone;
}

/** The operator's time zone, as `Europe/Paris`. */
export function displayTimeZoneName(): string {
  return displayTimeZone;
}

/** The parts of a time in the operator's time zone. */
function zonedParts(timeMs: number) {
  const { year, month, day, hour, minute }: Record<string, string> =
    Object.fromEntries(
      new Intl.DateTimeFormat("en-GB", {
        timeZone: displayTimeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(timeMs)
        .map((part) => [part.type, part.value]),
    );
  return { day: `${year}-${month}-${day}`, time: `${hour}:${minute}` };
}

/** An ISO time as `31/01/2030 09:05`, in the operator's time zone. */
export function formatDateTime(iso: string): string {
  const { day, time } = zonedParts(Date.parse(iso));
  return `${formatDay(day)} ${time}`;
}

/** The operator's day of a time, `YYYY-MM-DD`: today, for a form. */
export function dayIn(timeMs: number): string {
  return zonedParts(timeMs).day;
}

const MONTHS = [
  "janvier",
  "février",
  "mars",
  "avril",
  "mai",
  "juin",
  "juillet",
  "août",
  "septembre",
  "octobre",
  "novembre",
  "décembre",
];

/** `2030-01` as `janvier 2030`. */
export function monthLabel(month: string): string {
  return `${monthName(month)} ${month.slice(0, 4)}`;
}

/** `2030-12` as `décembre`, without its year. */
export function monthName(month: string): string {
  return MONTHS[Number(month.slice(5, 7)) - 1] ?? month;
}

const SHORT_MONTHS = [
  "janv.",
  "févr.",
  "mars",
  "avr.",
  "mai",
  "juin",
  "juil.",
  "août",
  "sept.",
  "oct.",
  "nov.",
  "déc.",
];

/** `2030-02` as `févr.`: tabs and chart axes. */
export function shortMonthLabel(month: string): string {
  return SHORT_MONTHS[Number(month.slice(5, 7)) - 1] ?? month;
}

/** The `count` months up to `month` included, oldest first. */
export function monthsUpTo(month: string, count: number): string[] {
  const last = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
  return Array.from({ length: count }, (_, i) => {
    const index = last - (count - 1) + i;
    return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
  });
}

/** Every day of a month, `YYYY-MM-DD`, in order. */
export function daysOfMonth(month: string): string[] {
  const year = Number(month.slice(0, 4));
  const index = Number(month.slice(5, 7));
  const days = new Date(Date.UTC(year, index, 0)).getUTCDate();
  return Array.from(
    { length: days },
    (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`,
  );
}

/** `part` of `whole` as `5,7 %`, rounded half up; `—` when `whole` is 0. */
export function formatShare(part: number, whole: number): string {
  if (whole === 0) return "—";
  const magnitude = Math.floor((Math.abs(part) * 1000) / whole + 0.5);
  const sign = part < 0 && magnitude > 0 ? "-" : "";
  return `${sign}${Math.floor(magnitude / 10)},${magnitude % 10}${NO_BREAK_SPACE}%`;
}

/** The UTC month of a time, `YYYY-MM`. */
export function monthOf(timeMs: number): string {
  return new Date(timeMs).toISOString().slice(0, 7);
}

/** An integer of `decimals`-scaled units, signed, as `-1 234,56`. */
function scaled(units: number, decimals: number): string {
  const sign = units < 0 ? "-" : "";
  const magnitude = Math.abs(units);
  const scale = 10 ** decimals;
  const fraction = String(magnitude % scale).padStart(decimals, "0");
  return `${sign}${formatCount(Math.floor(magnitude / scale))},${fraction}`;
}

/** Hundredths of a credit as credits: `1 234,56`. */
export function formatCredits(hundredths: number): string {
  return scaled(hundredths, 2);
}

/** Hundredths of a credit with their noun, singular under 2: `0,15 crédit`, `2,00 crédits`. */
export function formatCreditsOf(hundredths: number): string {
  return `${formatCredits(hundredths)} ${Math.abs(hundredths) < 200 ? "crédit" : "crédits"}`;
}

/** Cents as euros: `1 234,56 €`. */
export function formatCents(cents: number): string {
  return `${scaled(cents, 2)}${NO_BREAK_SPACE}€`;
}

/** Micro-euros as euros, rounded half away from zero to the cent. */
export function formatEuros(microEur: number): string {
  const cents =
    Math.sign(microEur) * Math.floor((Math.abs(microEur) + 5_000) / 10_000);
  return formatCents(cents);
}

/** `2030-01-10` as `10/01/2030`. */
export function formatDay(day: string): string {
  return `${day.slice(8, 10)}/${day.slice(5, 7)}/${day.slice(0, 4)}`;
}

/** A cost multiple in thousandths as `× 2,5`. */
export function formatMultiple(thousandths: number): string {
  return `×${NO_BREAK_SPACE}${scaled(thousandths, 3).replace(/,?0+$/, "")}`;
}

/** A rate in micro-euros per dollar, at least two decimals: `0,80`. */
export function formatRate(microEurPerUsd: number): string {
  return scaled(microEurPerUsd, 6).replace(/(,\d\d\d*?)0+$/, "$1");
}

/** A credit price in micro-euros with every decimal it has, at least two: `0,104 €`. */
export function formatCreditPrice(microEur: number): string {
  return `${formatRate(microEur)}${NO_BREAK_SPACE}€`;
}

/**
 * A decimal typed by the operator (`1 234,56`, `12.5`, `-3`) as an integer
 * of `decimals`-scaled units; null when it is not one or has more decimals.
 */
export function parseDecimal(text: string, decimals: number): number | null {
  const match = /^(-?)(\d+)(?:[,.](\d+))?$/.exec(
    text.replace(/[\s\u00a0\u202f]/g, ""),
  );
  if (match === null) return null;
  const [, sign, whole = "", fraction = ""] = match;
  if (fraction.length > decimals) return null;
  const value =
    Number(whole) * 10 ** decimals +
    Number(fraction.padEnd(decimals, "0") || 0);
  if (!Number.isSafeInteger(value)) return null;
  return sign === "-" ? -value : value;
}
