import type { CarbonComparisonProfile, CarbonComparisonSettings } from "../types.js";
import { normalizeCarbonCountry } from "./countries.js";

export const MAX_COMPARISON_PROFILES = 20;
export const MAX_COMPARISON_MODELS = 200;
const MAX_WH_PER_THOUSAND_TOKENS = 1_000;

export type ParseComparisonsResult =
  | { ok: true; value: CarbonComparisonSettings | undefined }
  | { ok: false; error: string };

function slug(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/**
 * Validate the administrator's reference providers.
 *
 * A comparison is only meaningful when it is complete: a profile needs a label,
 * a European grid and an energy per 1k tokens, and a model mapping must point at
 * an existing profile. Anything incomplete is refused rather than silently
 * dropped, because a half-configured comparison would print a wrong number in
 * every member's email.
 */
export function parseCarbonComparisons(value: unknown): ParseComparisonsResult {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: "comparisons must be an object" };
  }
  const input = value as { profiles?: unknown; models?: unknown };
  const rawProfiles = Array.isArray(input.profiles) ? input.profiles : [];
  if (rawProfiles.length > MAX_COMPARISON_PROFILES) {
    return { ok: false, error: `at most ${MAX_COMPARISON_PROFILES} reference profiles` };
  }
  const profiles: CarbonComparisonProfile[] = [];
  const seen = new Set<string>();
  for (const raw of rawProfiles) {
    if (!raw || typeof raw !== "object") return { ok: false, error: "each profile must be an object" };
    const entry = raw as Record<string, unknown>;
    const id = slug(entry.id ?? entry.label);
    if (!id) return { ok: false, error: "each profile needs an id or a label" };
    if (seen.has(id)) return { ok: false, error: `duplicate profile id ${id}` };
    const label = String(entry.label ?? "").replace(/\s+/g, " ").trim();
    if (!label) return { ok: false, error: `profile ${id} needs a label` };
    if (label.length > 80) return { ok: false, error: `profile ${id} label is too long` };
    const country = normalizeCarbonCountry(entry.country);
    if (!country) return { ok: false, error: `profile ${id} needs a supported country` };
    const whPerThousandTokens = Number(entry.whPerThousandTokens);
    if (
      !Number.isFinite(whPerThousandTokens) ||
      whPerThousandTokens <= 0 ||
      whPerThousandTokens > MAX_WH_PER_THOUSAND_TOKENS
    ) {
      return { ok: false, error: `profile ${id} needs Wh per 1k tokens between 0 and ${MAX_WH_PER_THOUSAND_TOKENS}` };
    }
    seen.add(id);
    profiles.push({
      id,
      label,
      country,
      whPerThousandTokens: Math.round(whPerThousandTokens * 10_000) / 10_000,
    });
  }

  const models: Record<string, string> = {};
  const rawModels = input.models && typeof input.models === "object" && !Array.isArray(input.models)
    ? (input.models as Record<string, unknown>)
    : {};
  const entries = Object.entries(rawModels);
  if (entries.length > MAX_COMPARISON_MODELS) {
    return { ok: false, error: `at most ${MAX_COMPARISON_MODELS} model mappings` };
  }
  for (const [model, profileId] of entries) {
    const modelId = model.trim();
    if (!modelId || modelId.length > 200) return { ok: false, error: "invalid model id" };
    const target = slug(profileId);
    if (!seen.has(target)) {
      return { ok: false, error: `model ${modelId} points at an unknown profile` };
    }
    models[modelId] = target;
  }

  if (profiles.length === 0) return { ok: true, value: undefined };
  return { ok: true, value: { profiles, models } };
}
