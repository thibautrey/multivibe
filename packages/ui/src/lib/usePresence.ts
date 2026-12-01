import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

export type PresencePhase = "present" | "entering" | "exiting";

export type PresenceRow<T> = {
  item: T;
  key: string;
  phase: PresencePhase;
  /** Visual position in the rendered list, used for the enter stagger. */
  index: number;
};

type ExitingEntry<T> = {
  item: T;
  key: string;
  previousIndex: number;
};

const ENTER_MS = 700;
const EXIT_MS = 200;
const MAX_STAGGER = 8;

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Keeps removed rows mounted for a short exit animation while new rows are
 * marked for an enter animation. Mirrors the AnimatePresence behaviour without
 * pulling a motion library into the dashboard bundle.
 */
export function usePresence<T>(
  items: T[],
  keyOf: (item: T) => string,
  options: { enterMs?: number; exitMs?: number; maxStagger?: number } = {},
): PresenceRow<T>[] {
  const enterMs = options.enterMs ?? ENTER_MS;
  const exitMs = options.exitMs ?? EXIT_MS;
  const maxStagger = options.maxStagger ?? MAX_STAGGER;
  const keyOfRef = useRef(keyOf);
  keyOfRef.current = keyOf;

  const [entering, setEntering] = useState<ReadonlySet<string>>(() => new Set());
  const [exiting, setExiting] = useState<ExitingEntry<T>[]>([]);
  const previousItemsRef = useRef<T[]>([]);
  const timersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  useEffect(() => () => {
    timersRef.current.forEach((timer) => clearTimeout(timer));
    timersRef.current.clear();
  }, []);

  // Layout effect so new rows get their enter class before the first paint:
  // a plain effect would briefly show them fully opaque and then restart them.
  useLayoutEffect(() => {
    const key = keyOfRef.current;
    const previousItems = previousItemsRef.current;
    previousItemsRef.current = items;

    const previousIndexByKey = new Map(previousItems.map((item, index) => [key(item), index]));
    const nextKeys = new Set(items.map(key));

    if (prefersReducedMotion()) {
      setEntering((current) => (current.size ? new Set() : current));
      setExiting((current) => (current.length ? [] : current));
      return;
    }

    const schedule = (slot: string, delay: number, run: () => void) => {
      const pending = timersRef.current.get(slot);
      if (pending) clearTimeout(pending);
      timersRef.current.set(slot, setTimeout(() => {
        timersRef.current.delete(slot);
        run();
      }, delay));
    };

    const addedKeys = items.map(key).filter((itemKey) => !previousIndexByKey.has(itemKey));
    if (addedKeys.length) {
      setEntering((current) => {
        const next = new Set(current);
        addedKeys.forEach((itemKey) => next.add(itemKey));
        return next;
      });
      addedKeys.forEach((itemKey) => {
        schedule(`enter:${itemKey}`, enterMs, () => {
          setEntering((current) => {
            if (!current.has(itemKey)) return current;
            const next = new Set(current);
            next.delete(itemKey);
            return next;
          });
        });
      });
    }

    const removed = previousItems
      .map((item, index) => ({ item, key: key(item), previousIndex: index }))
      .filter((entry) => !nextKeys.has(entry.key));

    if (!removed.length) return;

    // A wholesale change (page, range or filter swap) should not stack two
    // full tables: let the new rows enter on their own instead.
    if (removed.length >= previousItems.length) {
      setExiting((current) => (current.length ? [] : current));
      return;
    }

    setExiting((current) => [
      ...current.filter((entry) => !nextKeys.has(entry.key) && !removed.some((next) => next.key === entry.key)),
      ...removed,
    ]);
    removed.forEach(({ key: itemKey }) => {
      schedule(`exit:${itemKey}`, exitMs, () => {
        setExiting((current) => current.filter((entry) => entry.key !== itemKey));
      });
    });
  }, [items, enterMs, exitMs]);

  return useMemo(() => {
    const key = keyOfRef.current;
    const rows: PresenceRow<T>[] = items.map((item, index) => {
      const itemKey = key(item);
      return {
        item,
        key: itemKey,
        phase: entering.has(itemKey) ? "entering" : "present",
        index: Math.min(index, maxStagger),
      };
    });
    const nextKeys = new Set(rows.map((row) => row.key));
    [...exiting]
      .filter((entry) => !nextKeys.has(entry.key))
      .sort((left, right) => left.previousIndex - right.previousIndex)
      .forEach((entry) => {
        const at = Math.min(entry.previousIndex, rows.length);
        rows.splice(at, 0, {
          item: entry.item,
          key: entry.key,
          phase: "exiting",
          index: Math.min(at, maxStagger),
        });
      });
    return rows;
  }, [items, entering, exiting, maxStagger]);
}
