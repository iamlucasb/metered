// How the admin shows numbers, amounts and dates: French conventions,
// amounts computed in integers from micro-dollars (ADR 0004), times in UTC.

const NARROW_SPACE = "\u202f";

/** An integer with its thousands grouped: `1 234 567`. */
export function formatCount(value: number): string {
  return String(Math.trunc(value)).replace(
    /\B(?=(\d{3})+(?!\d))/g,
    NARROW_SPACE,
  );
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

/**
 * A price list amount (USD, at most six decimals) without trailing zeros:
 * `1`, `0,1`, `0,000001`.
 */
export function formatPrice(usd: number): string {
  return formatUsdExact(Math.round(usd * 1_000_000)).replace(/,?0+$/, "");
}

/** An ISO time as `YYYY-MM-DD HH:MM UTC`. */
export function formatDateTime(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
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
  return `${MONTHS[Number(month.slice(5, 7)) - 1] ?? month} ${month.slice(0, 4)}`;
}

/** The UTC month of a time, `YYYY-MM`. */
export function monthOf(timeMs: number): string {
  return new Date(timeMs).toISOString().slice(0, 7);
}
