/**
 * Mirrors the server's billed-rate lookup (`billedEntryFor`) so the dashboard
 * can tell which used models still have no configured price.
 *
 * A provider-qualified id may use a rate configured on its bare id, and a dated
 * snapshot or `:variant` next to a configured id inherits that rate. A sibling
 * such as `gpt-5.4-mini` does not inherit `gpt-5.4`.
 */
const BILLING_VARIANT_SUFFIX =
  /^(?:-(?:\d{4}(?:-\d{2}(?:-\d{2})?)?|latest)|:[a-z0-9][a-z0-9._-]*)$/i;

export function hasBilledRate(model: string, billing: Iterable<string>): boolean {
  const key = model.trim();
  if (!key) return false;
  const keys = new Set(billing);
  if (keys.has(key)) return true;
  const slash = key.indexOf("/");
  if (slash !== -1 && keys.has(key.slice(slash + 1))) return true;
  for (const billed of keys) {
    if (!billed || !key.startsWith(billed)) continue;
    if (BILLING_VARIANT_SUFFIX.test(key.slice(billed.length))) return true;
  }
  return false;
}

/**
 * Which model id a price is saved under. An alias is billed through the model
 * it serves, so its own id would never apply to routed traffic.
 */
export function billingTargetFor(
  model: string,
  suggestion?: { model: string; viaAlias: boolean; resolvedModel: string } | null,
): string {
  const requested = model.trim();
  if (!suggestion || suggestion.model !== requested || !suggestion.viaAlias) return requested;
  return suggestion.resolvedModel;
}
