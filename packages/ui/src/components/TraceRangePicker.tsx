import { useState } from "react";
import type { TraceRange, TraceRangePreset } from "../types";
import { getRangeBounds, localDateValue } from "../lib/trace-range";
import { useT } from "../i18n";

const PRESETS: Array<{ id: TraceRangePreset; label: string }> = [
  { id: "24h", label: "24h" },
  { id: "7d", label: "7d" },
  { id: "30d", label: "30d" },
  { id: "all", label: "all" },
];

export function TraceRangePicker({ range, onChange, hideLabel = false }: { range: TraceRange; onChange: (range: TraceRange) => void; hideLabel?: boolean }) {
  const t = useT();
  const [custom, setCustom] = useState(typeof range === "object");
  const [startDate, setStartDate] = useState(() => typeof range === "object" ? range.startDate : localDateValue(new Date(getRangeBounds(range).sinceMs ?? Date.now())));
  const [endDate, setEndDate] = useState(() => typeof range === "object" ? range.endDate : localDateValue(new Date()));
  let error = "";
  try { getRangeBounds({ startDate, endDate }); } catch (cause) { error = (cause as Error).message; }

  const presetLabel = (id: TraceRangePreset) =>
    id === "24h" ? t("24h") : id === "7d" ? t("7d") : id === "30d" ? t("30d") : t("All");
  const presetTitle = (id: TraceRangePreset) =>
    id === "24h" ? t("Last 24 hours") : id === "7d" ? t("Last 7 days") : id === "30d" ? t("Last 30 days") : t("All time");
  const presetValue = custom ? "" : typeof range === "string" ? range : "";

  return (
    <div className="range-control">
      <div className="range-row">
        {!hideLabel && <span className="range-label">{t("Time range")}</span>}
        <div className="segmented" role="group" aria-label={t("Trace time range")}>
          {PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              aria-pressed={presetValue === preset.id}
              title={presetTitle(preset.id)}
              onClick={() => {
                setCustom(false);
                onChange(preset.id);
              }}
            >
              {presetLabel(preset.id)}
            </button>
          ))}
          <button
            type="button"
            className="segmented-custom"
            aria-pressed={custom}
            aria-label={t("Custom date range")}
            title={t("Custom date range")}
            onClick={() => setCustom(true)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="16" rx="3" /><path d="M8 3v4M16 3v4M3.5 10h17" /></svg>
          </button>
        </div>
      </div>
      {custom && <form className="trace-custom-range" onSubmit={(event) => {
        event.preventDefault();
        if (!error) onChange({ startDate, endDate });
      }}>
        <label className="trace-range-field"><span>{t("Start date")}</span>
          <input type="date" required value={startDate} max={endDate || undefined} onChange={(event) => setStartDate(event.target.value)} aria-describedby="trace-date-help" />
        </label>
        <label className="trace-range-field"><span>{t("End date")}</span>
          <input type="date" required value={endDate} min={startDate || undefined} onChange={(event) => setEndDate(event.target.value)} aria-describedby="trace-date-help" />
        </label>
        <button type="submit" className="btn secondary" disabled={!!error}>{t("Apply")}</button>
        <small id="trace-date-help" className="muted" aria-live="polite">{error || t("Includes both dates · local time")}</small>
      </form>}
    </div>
  );
}
