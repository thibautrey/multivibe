import React from "react";
import { Skeleton } from "./Skeleton";

type SparkProps = { values: number[] };

/** A quiet end-of-series line: one stroke, one dashed baseline, one end dot. */
function Sparkline({ values }: SparkProps) {
  const points = values.filter((value) => Number.isFinite(value));
  if (points.length < 2) return null;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min;
  const height = 26;
  const inset = 4;
  const step = 100 / (points.length - 1);
  const coords = points.map((value, index) => {
    const ratio = span === 0 ? 0.5 : (value - min) / span;
    const y = inset + (1 - ratio) * (height - inset * 2);
    return [index * step, y] as const;
  });
  const path = coords.map(([x, y], index) => `${index === 0 ? "M" : "L"}${x.toFixed(2)} ${y.toFixed(2)}`).join(" ");
  const lastY = coords[coords.length - 1][1];

  return (
    <span className="stat-spark" style={{ "--dot-y": `${(lastY / height) * 100}%` } as React.CSSProperties} aria-hidden="true">
      <svg viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" focusable="false">
        <line
          x1="0"
          x2="100"
          y1={height - 2}
          y2={height - 2}
          stroke="var(--line-strong)"
          strokeWidth="1"
          strokeDasharray="2 3"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d={path}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    </span>
  );
}

export type StatCellProps = {
  label: string;
  value: string;
  note?: string;
  onClick?: () => void;
  spark?: number[];
  /** Accent rotation for the sparkline, matching the chart palette. */
  accent?: 1 | 2 | 3 | 4;
  loading?: boolean;
};

/**
 * One cell of the workspace summary. Cells share a single hairline grid, so the
 * numbers read as one instrument rather than four competing cards.
 */
export function StatCell({ label, value, note, onClick, spark, accent = 1, loading = false }: StatCellProps) {
  const interactive = Boolean(onClick) && !loading;
  return (
    <button
      type="button"
      className="stat-cell"
      data-accent={accent}
      onClick={interactive ? onClick : undefined}
      aria-busy={loading}
      tabIndex={interactive ? undefined : -1}
      style={interactive ? undefined : { cursor: "default" }}
    >
      <span className="stat-label">{label}</span>
      <span className="stat-value">
        {loading ? <Skeleton width="58%" height="1em" className="stat-skeleton-value" /> : value}
      </span>
      {loading && spark && (
        <span className="stat-spark-placeholder" aria-hidden="true">
          <Skeleton width="100%" height="26px" />
        </span>
      )}
      {!loading && spark && spark.length > 1 && <Sparkline values={spark} />}
      {note && (
        <span className="stat-note">
          {loading ? <Skeleton width="72%" height="1em" className="stat-skeleton-note" /> : note}
        </span>
      )}
    </button>
  );
}
