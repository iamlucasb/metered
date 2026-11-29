/** @jsxImportSource hono/jsx */
import type { Child } from "hono/jsx";

// The admin's few charts: inline SVG drawn on the server, coloured by the
// theme's CSS through classes (no inline style, CSP), each with a title for
// screen readers and its numbers in a table below. Amounts stay integers;
// only the drawing coordinates are fractions.

/** The drawing's width, near the width it shows at, so its text stays small. */
const DEFAULT_WIDTH = 640;
const PAD = { top: 10, right: 10, bottom: 22, left: 64 };

/**
 * A rounded step for about `ticks` gridlines over `span`: a whole number of
 * the values' integer units, never a fraction of one.
 */
function niceStep(span: number, ticks: number): number {
  if (span <= 0) return 1;
  const raw = span / ticks;
  const power = 10 ** Math.floor(Math.log10(raw));
  const steps = power >= 10 ? [1, 2, 2.5, 5, 10] : [1, 2, 5, 10];
  const step = steps.find((m) => m * power >= raw) ?? 10;
  return Math.max(1, step * power);
}

/** The value range drawn, zero included, and its gridlines. */
function scale(values: readonly number[], height: number) {
  const top = Math.max(0, ...values);
  const bottom = Math.min(0, ...values);
  const step = niceStep(top - bottom || 1, 3);
  const max = Math.ceil(top / step) * step || step;
  const min = Math.floor(bottom / step) * step;
  const plot = height - PAD.top - PAD.bottom;
  const y = (value: number) => PAD.top + ((max - value) / (max - min)) * plot;
  const ticks: number[] = [];
  for (let tick = min; tick <= max + step / 2; tick += step) ticks.push(tick);
  return { y, ticks };
}

function Gridlines(props: {
  width: number;
  ticks: readonly number[];
  y: (value: number) => number;
  formatTick: (value: number) => string;
}) {
  return (
    <g class="chart-grid">
      {props.ticks.map((tick) => (
        <>
          <line
            x1={PAD.left}
            x2={props.width - PAD.right}
            y1={props.y(tick)}
            y2={props.y(tick)}
            class={tick === 0 ? "chart-zero" : undefined}
          />
          <text x={PAD.left - 6} y={props.y(tick) + 3.5} text-anchor="end">
            {props.formatTick(tick)}
          </text>
        </>
      ))}
    </g>
  );
}

/** A series of a chart: its name and the class that colours it. */
export type ChartSeries = {
  readonly name: string;
  /** `series-1`, `series-2`… or a meaning: `series-ok`, `series-warn`, `series-error`. */
  readonly tone: string;
  readonly values: readonly number[];
};

function Legend(props: { series: readonly { name: string; tone: string }[] }) {
  return (
    <ul class="legend" aria-hidden="true">
      {props.series.map((s) => (
        <li>
          <span class={`swatch ${s.tone}`} />
          {s.name}
        </li>
      ))}
    </ul>
  );
}

/** The chart's numbers, for screen readers and for reading exact values. */
function DataTable(props: {
  head: string;
  categories: readonly string[];
  series: readonly ChartSeries[];
  format: (value: number) => string;
}) {
  return (
    <details class="chart-data">
      <summary>Voir les données</summary>
      <table>
        <thead>
          <tr>
            <th>{props.head}</th>
            {props.series.map((s) => (
              <th class="num">{s.name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {props.categories.map((category, i) => (
            <tr>
              <td>{category}</td>
              {props.series.map((s) => (
                <td class="num">{props.format(s.values[i] ?? 0)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

/**
 * Columns side by side per category (a month, a day), negative values below
 * the zero line.
 */
export function ColumnChart(props: {
  /** Unique on the page: names the SVG's title. */
  id: string;
  title: string;
  /** One sentence that says what the chart shows. */
  summary: string;
  /** The categories' full names, for the table and the tooltips. */
  categories: readonly string[];
  /** The categories' short names under the axis; "" leaves one out. */
  axisLabels: readonly string[];
  /** The first column of the table. */
  head: string;
  series: readonly ChartSeries[];
  format: (value: number) => string;
  formatTick: (value: number) => string;
  width?: number;
  height?: number;
}) {
  const width = props.width ?? DEFAULT_WIDTH;
  const height = props.height ?? 170;
  const { y, ticks } = scale(
    props.series.flatMap((s) => s.values),
    height,
  );
  const slot = (width - PAD.left - PAD.right) / props.categories.length;
  const group = Math.min(slot * 0.72, 22 * props.series.length);
  const bar = group / props.series.length;
  return (
    <figure class="chart">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-labelledby={`${props.id}-title ${props.id}-desc`}
      >
        <title id={`${props.id}-title`}>{props.title}</title>
        <desc id={`${props.id}-desc`}>{props.summary}</desc>
        <Gridlines
          width={width}
          ticks={ticks}
          y={y}
          formatTick={props.formatTick}
        />
        {props.categories.map((category, i) => {
          const left = PAD.left + i * slot + (slot - group) / 2;
          return (
            <g>
              {props.series.map((s, k) => {
                const value = s.values[i] ?? 0;
                const top = Math.min(y(value), y(0));
                return (
                  <rect
                    class={`bar ${s.tone}`}
                    x={left + k * bar}
                    y={top}
                    width={Math.max(bar - 1, 1)}
                    height={Math.max(Math.abs(y(value) - y(0)), 0.5)}
                  >
                    <title>{`${category}, ${s.name} : ${props.format(value)}`}</title>
                  </rect>
                );
              })}
              {props.axisLabels[i] !== "" && (
                <text
                  class="chart-axis"
                  x={PAD.left + i * slot + slot / 2}
                  y={height - 6}
                  text-anchor="middle"
                >
                  {props.axisLabels[i]}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <figcaption>
        <Legend series={props.series} />
      </figcaption>
      <DataTable
        head={props.head}
        categories={props.categories}
        series={props.series}
        format={props.format}
      />
    </figure>
  );
}

/**
 * A line over days, and where it heads: a dashed line from the last day to
 * the projected value at the end of the drawn range.
 */
export function TrendChart(props: {
  id: string;
  title: string;
  summary: string;
  /** Every drawn day, oldest first; past days have a value. */
  days: readonly string[];
  /** The past: one value per day up to today, today included. */
  values: readonly number[];
  /** Where the dashed line ends: an index of `days`, and its value. */
  projection: { readonly index: number; readonly value: number } | null;
  /** A short label at the projection's end, such as the day of zero. */
  projectionLabel?: string;
  axisLabels: readonly string[];
  format: (value: number) => string;
  formatTick: (value: number) => string;
  /** The rows of the table: the days worth listing. */
  table: Child;
  width?: number;
  height?: number;
}) {
  const width = props.width ?? DEFAULT_WIDTH;
  const height = props.height ?? 170;
  const { y, ticks } = scale(
    [...props.values, props.projection?.value ?? 0],
    height,
  );
  const step =
    (width - PAD.left - PAD.right) / Math.max(props.days.length - 1, 1);
  const x = (index: number) => PAD.left + index * step;
  const line = props.values
    .map(
      (value, i) =>
        `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(value).toFixed(1)}`,
    )
    .join(" ");
  const today = props.values.length - 1;
  const last = props.values[today] ?? 0;
  return (
    <figure class="chart">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-labelledby={`${props.id}-title ${props.id}-desc`}
      >
        <title id={`${props.id}-title`}>{props.title}</title>
        <desc id={`${props.id}-desc`}>{props.summary}</desc>
        <Gridlines
          width={width}
          ticks={ticks}
          y={y}
          formatTick={props.formatTick}
        />
        <line
          class="chart-today"
          x1={x(today)}
          x2={x(today)}
          y1={PAD.top}
          y2={height - PAD.bottom}
        />
        <path class="trend" d={line} />
        {props.projection !== null && (
          <>
            <path
              class="trend-projection"
              d={`M${x(today).toFixed(1)},${y(last).toFixed(1)} L${x(props.projection.index).toFixed(1)},${y(props.projection.value).toFixed(1)}`}
            />
            <circle
              class="trend-end"
              cx={x(props.projection.index)}
              cy={y(props.projection.value)}
              r={3}
            />
            {props.projectionLabel !== undefined && (
              <text
                class="chart-note"
                x={x(props.projection.index) - 6}
                y={y(props.projection.value) - 7}
                text-anchor="end"
              >
                {props.projectionLabel}
              </text>
            )}
          </>
        )}
        {props.axisLabels.map(
          (label, i) =>
            label !== "" && (
              <text
                class="chart-axis"
                x={x(i)}
                y={height - 6}
                text-anchor="middle"
              >
                {label}
              </text>
            ),
        )}
      </svg>
      <details class="chart-data">
        <summary>Voir les données</summary>
        {props.table}
      </details>
    </figure>
  );
}
