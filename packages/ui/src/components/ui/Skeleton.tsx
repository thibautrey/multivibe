import React from "react";

type Props = {
  /** CSS width of the placeholder; defaults to filling its container. */
  width?: string;
  /** CSS height of the placeholder; defaults to one line of text. */
  height?: string;
  /** Use a pill radius instead of the text radius, for badges and avatars. */
  round?: boolean;
  className?: string;
};

/**
 * One pulsing placeholder bar. Screens keep their final layout while data
 * loads, so the page does not jump when the real values arrive.
 */
export function Skeleton({ width, height, round = false, className }: Props) {
  return (
    <span
      className={`skeleton${round ? " skeleton-round" : ""}${className ? ` ${className}` : ""}`}
      style={{ width, height }}
      aria-hidden="true"
    />
  );
}
