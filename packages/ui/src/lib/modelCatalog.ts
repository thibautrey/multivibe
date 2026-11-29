import type { Account, ExposedModel } from '../types';
import type { CloudProvider, SetupProvider } from '../components/ProviderPicker';
import { t } from '../i18n/core';

export type CloudModel = { id: string; name: string; author?: string; aliases: string[]; availability: string; network: boolean; accessSource?: 'cloud'|'personal'|'team'; priceSummary?: string; availabilityLabel?: string; ready?: boolean };
export type ModelRoute = { source: 'provider' | 'local' | 'cloud'; label: string; modelId: string; ready: boolean; accountId?: string; provider?: SetupProvider; sdkProvider?: string; accessSource?: 'cloud'|'personal'|'team'; priceSummary?: string; availabilityLabel?: string };
export type CatalogEntry = { id: string; name: string; author?: string; routes: ModelRoute[]; logo?: string };

export function mergeCloudModelPage(current: CloudModel[], page: CloudModel[]): CloudModel[] {
  const merged = new Map(current.map(model => [model.id, model]));
  for (const model of page) merged.set(model.id, model);
  return [...merged.values()];
}

const MODEL_OWNER_ICONS: Record<string, string> = {
  'aion-labs': 'aion-labs.png', alibaba: 'alibaba.png', amazon: 'amazon.png',
  'anthracite-org': 'anthracite-org.png', anthropic: 'anthropic.svg', 'arcee-ai': 'arcee-ai.png',
  baai: 'baai.png', baidu: 'baidu.png', 'black-forest-labs': 'black-forest-labs.png',
  bytedance: 'bytedance.png', 'bytedance-seed': 'bytedance-seed.png', canopylabs: 'canopylabs.png',
  cohere: 'cohere.png', deepgram: 'deepgram.png', deepseek: 'deepseek.png',
  'deepseek-ai': 'deepseek-ai.svg', 'dots-studio': 'dots-studio.png', 'fish-audio': 'fish-audio.png',
  google: 'google.svg', gryphe: 'gryphe.png', hexgrad: 'hexgrad.png', heygen: 'heygen.png',
  'ibm-granite': 'ibm-granite.svg', inception: 'inception.svg', inclusionai: 'inclusionai.png',
  intfloat: 'intfloat.png', krea: 'krea.png', kwaipilot: 'kwaipilot.png', kwaivgi: 'kwaivgi.png',
  liquid: 'liquid.png', mancer: 'mancer.png', meituan: 'meituan.png', meta: 'meta.png',
  'meta-llama': 'meta-llama.png', microsoft: 'microsoft.svg', minimax: 'minimax.png',
  mistralai: 'mistralai.png', moonshotai: 'moonshotai.png', morph: 'morph.png', 'nex-agi': 'nex-agi.png',
  nousresearch: 'nousresearch.png', nvidia: 'nvidia.png', openai: 'openai.svg', openrouter: 'openrouter.svg',
  perceptron: 'perceptron.png', perplexity: 'perplexity.png', poolside: 'poolside.svg', qwen: 'qwen.png',
  recraft: 'recraft.svg', rekaai: 'rekaai.png', relace: 'relace.png', runway: 'runway.png',
  sakana: 'sakana.png', sao10k: 'sao10k.png', 'sentence-transformers': 'sentence-transformers.png',
  sesame: 'sesame.png', sourceful: 'sourceful.png', stepfun: 'stepfun.png', tencent: 'tencent.png',
  thedrummer: 'thedrummer.png', thenlper: 'thenlper.png', thinkingmachines: 'thinkingmachines.png',
  undi95: 'undi95.png', upstage: 'upstage.png', venice: 'venice.png', voyageai: 'voyageai.png',
  writer: 'writer.png', 'x-ai': 'x-ai.png', xiaomi: 'xiaomi.png', 'z-ai': 'z-ai.png',
  'zai-org': 'zai-org.svg',
};

const MODEL_OWNER_ALIASES: Record<string, string> = {
  'google deepmind': 'google', 'meta ai': 'meta', mistral: 'mistralai', 'mistral ai': 'mistralai',
  xai: 'x-ai', 'x.ai': 'x-ai', zai: 'zai-org', 'z.ai': 'zai-org',
};

const LOCAL_MODEL_FAMILIES: Array<[RegExp, string]> = [
  [/^(?:gpt-|chatgpt-|o[134](?:-|$)|codex(?:-|$)|whisper(?:-|$)|text-embedding-|dall-e(?:-|$)|sora(?:-|$))/, 'openai'],
  [/^claude(?:-|$)/, 'anthropic'],
  [/^(?:gemini|gemma)(?:-|\.|$)/, 'google'],
  [/^qwen(?:-|\.|\d|$)/, 'qwen'],
  [/^deepseek(?:-|$)/, 'deepseek-ai'],
  [/^(?:llama|code-llama)(?:-|\.|\d|$)/, 'meta-llama'],
  [/^(?:mistral|mixtral|codestral|ministral|pixtral)(?:-|\.|\d|$)/, 'mistralai'],
  [/^grok(?:-|\.|\d|$)/, 'x-ai'],
  [/^(?:glm|chatglm|codegeex)(?:-|\.|\d|$)/, 'zai-org'],
  [/^(?:command-r|aya)(?:-|\.|$)/, 'cohere'],
  [/^(?:phi|wizardlm)(?:-|\.|\d|$)/, 'microsoft'],
  [/^kokoro(?:-|\.|\d|$)/, 'hexgrad'],
  [/^(?:flux|flux\.1)(?:-|\.|$)/, 'black-forest-labs'],
  [/^(?:kimi|moonshot)(?:-|\.|\d|$)/, 'moonshotai'],
  [/^(?:nemotron|nvidia)(?:-|\.|\d|$)/, 'nvidia'],
  [/^granite(?:-|\.|\d|$)/, 'ibm-granite'],
];

function knownOwner(value?: string) {
  const normalized = value?.trim().toLowerCase() ?? '';
  const owner = MODEL_OWNER_ALIASES[normalized] ?? normalized;
  return Object.prototype.hasOwnProperty.call(MODEL_OWNER_ICONS, owner) ? owner : undefined;
}

function modelOwner(id: string) {
  const normalized = id.toLowerCase().replace(/^(?:hf|openrouter):/, '');
  const parts = normalized.split('/');
  // Unaliased routed model IDs have an extra source namespace before their author.
  if ((parts[0] === 'openrouter' || parts[0] === 'hf') && parts.length > 2) return parts[1];
  return parts.length > 1 ? parts[0] : normalized.split(':')[0];
}

export function modelLogo(id: string, ...authorHints: Array<string | undefined>) {
  const owner = knownOwner(modelOwner(id)) ?? authorHints.map(knownOwner).find(Boolean);
  if (owner) return MODEL_OWNER_ICONS[owner];

  // A namespaced ID names its publisher. Do not replace an unknown publisher
  // with the logo of a model family mentioned in its fine-tune name.
  const normalized = id.toLowerCase().replace(/^(?:hf|openrouter):/, '');
  if (normalized.includes('/')) return undefined;
  const familyOwner = LOCAL_MODEL_FAMILIES.find(([pattern]) => pattern.test(normalized))?.[1];
  return familyOwner ? MODEL_OWNER_ICONS[familyOwner] : undefined;
}

// The router tags every discovered model with the accounts it was listed from.
// Provider identity is the fallback for catalog entries published without
// discovery metadata: proxy models, aliases and local runtimes.
function modelMatchesAccount(model: ExposedModel, account: Account) {
  if (model.metadata?.account_ids?.length) return model.metadata.account_ids.includes(account.id);
  const candidates = model.metadata?.provider_candidates ?? (model.metadata?.provider ? [model.metadata.provider] : []);
  return candidates.includes(account.provider ?? 'openai')
    && (account.provider !== 'ai-sdk' || account.sdkProvider === model.metadata?.sdk_provider)
    && (account.provider !== 'openai-compatible' || account.localRuntime?.confirmedModelIds.includes(model.metadata?.upstream_model_id ?? model.id));
}

/** The models one connected account exposes, trimmed to the allow-list it declares.
 * An empty selection means the whole provider listing, matching the account editor. */
export function modelsExposedByAccount(models: ExposedModel[], account: Account): ExposedModel[] {
  const selection = account.sdkModels?.length ? new Set(account.sdkModels) : undefined;
  const prefix = account.sdkProvider ? `${account.sdkProvider}/` : '';
  const listed = (model: ExposedModel) => {
    if (!selection) return true;
    const id = prefix && model.id.startsWith(prefix) ? model.id.slice(prefix.length) : model.id;
    return selection.has(model.id) || selection.has(id);
  };
  return models.filter(model => modelMatchesAccount(model, account) && listed(model));
}

export function aggregateModels(models: ExposedModel[], accounts: Account[], cloud: CloudModel[], providers: CloudProvider[], now = Date.now()): CatalogEntry[] {
  const entries = new Map<string, CatalogEntry>();
  const aliases = new Map<string, string>();
  // Only merge identities explicitly declared by the catalog, never fuzzy model names.
  for (const model of cloud) {
    aliases.set(model.id, model.id);
    for (const alias of model.aliases) {
      if (!aliases.has(alias)) aliases.set(alias, model.id);
    }
  }
  // OpenRouter SDK IDs add a routing namespace to the exact upstream alias.
  for (const provider of providers.filter(provider => provider.id === 'openrouter')) {
    for (const model of provider.models) {
      const canonical = aliases.get(model.id);
      if (canonical) aliases.set(`openrouter/${model.id}`, canonical);
    }
  }
  const add = (id: string, name: string, route: ModelRoute, author?: string) => {
    const key = aliases.get(id) ?? id;
    const entry = entries.get(key) ?? { id: key, name, routes: [], ...(author ? { author } : {}), logo: modelLogo(key, author) };
    if (!entry.author && author) entry.author = author;
    entry.logo ??= modelLogo(key, entry.author);
    if (!entry.routes.some(item => item.source === route.source && item.accountId === route.accountId && item.modelId === route.modelId && item.sdkProvider === route.sdkProvider)) entry.routes.push(route);
    entries.set(key, entry);
  };
  const healthy = (account: Account, modelId: string) => !account.localRuntime && account.enabled && !account.state?.needsTokenRefresh
    && !(Number(account.state?.authBlockedUntil) > now) && !(Number(account.state?.modelBlocks?.[modelId]?.until) > now);
  for (const model of models) {
    const candidates = model.metadata?.provider_candidates ?? (model.metadata?.provider ? [model.metadata.provider] : []);
    const authorHints = [model.metadata?.model_author, model.owned_by, ...candidates];
    const label = model.name?.trim() || model.id;
    const matching = accounts.filter(account => modelMatchesAccount(model, account));
    for (const account of matching) {
      const source = (account.multivibeCloud || account.id === 'multivibe-cloud') ? 'cloud' : account.localRuntime || account.location === 'local' ? 'local' : 'provider';
      add(model.id, label, { source, label: source === 'cloud' ? 'MultiVibe Cloud' : account.localRuntime?.adapter ?? account.sdkProvider ?? account.provider ?? 'OpenAI',
        modelId: model.id, ready: !account.localRuntime && (model.metadata?.ready ?? healthy(account, model.id)), accessSource: model.metadata?.accessSource ?? account.accessSource, priceSummary: model.metadata?.priceSummary, availabilityLabel: model.metadata?.availabilityLabel, accountId: account.id, provider: account.provider ?? 'openai', sdkProvider: account.sdkProvider },
        authorHints.find(hint => knownOwner(hint)));
    }
    if (!matching.length) add(model.id, label, { source: 'provider', label: model.metadata?.is_alias ? t('Routing alias') : candidates.join(' · ') || t('Provider'), modelId: model.id, ready: model.metadata?.ready ?? false, accessSource: model.metadata?.accessSource, priceSummary: model.metadata?.priceSummary, availabilityLabel: model.metadata?.availabilityLabel, provider: candidates[0] },
      authorHints.find(hint => knownOwner(hint)));
  }
  for (const provider of providers) for (const model of provider.models) {
    const id = `${provider.id}/${model.id}`;
    const key = aliases.get(id) ?? id;
    if (entries.get(key)?.routes.some(route => route.modelId === id && route.sdkProvider === provider.id)) continue;
    add(id, model.name, { source: 'provider', label: provider.name, modelId: id, ready: false, provider: 'ai-sdk', sdkProvider: provider.id });
  }
  for (const model of cloud) {
    const entry = entries.get(model.id);
    if (entry) {
      entry.name = model.name;
      if (!entry.author && model.author) entry.author = model.author;
      entry.logo ??= modelLogo(model.id, entry.author);
      for (const route of entry.routes.filter(route => route.source === 'cloud' && route.modelId === model.id)) {
        if (model.priceSummary) route.priceSummary = model.priceSummary;
        if (model.availabilityLabel) route.availabilityLabel = model.availabilityLabel;
      }
    }
    if (entry?.routes.some(route => route.source === 'cloud')) continue;
    add(model.id, model.name, { source: 'cloud', label: model.network ? t('MultiVibe Cloud network') : t('MultiVibe Cloud catalog'), modelId: model.id, ready: model.ready ?? false, accessSource: model.accessSource, priceSummary: model.priceSummary, availabilityLabel: model.availabilityLabel }, model.author);
  }
  return [...entries.values()].sort((a, b) => Number(b.routes.some(route => route.ready)) - Number(a.routes.some(route => route.ready)) || a.name.localeCompare(b.name));
}

// Keep only matching routes so availability and actions respect the selected filters.
export function filterCatalog(catalog: CatalogEntry[], filters: { query: string; source: string; provider: string; readyOnly: boolean; sort: string }): CatalogEntry[] {
  const terms = filters.query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return catalog.map(model => ({ ...model, routes: model.routes.filter(route =>
    (filters.source === 'all' || route.source === filters.source || route.accessSource === filters.source)
    && (filters.provider === 'all' || route.label === filters.provider)
    && (!filters.readyOnly || route.ready)) }))
    .filter(model => model.routes.length && terms.every(term => `${model.name} ${model.id} ${model.routes.map(route => route.label).join(' ')}`.toLowerCase().includes(term)))
    .sort((a, b) => (filters.sort === 'ready' ? Number(b.routes.some(route => route.ready)) - Number(a.routes.some(route => route.ready)) : 0)
      || (filters.sort === 'name-desc' ? -1 : 1) * (a.name.localeCompare(b.name, 'en') || a.id.localeCompare(b.id, 'en')));
}

/** Mirrors the edge's allow-list matching: compare the last id segment only. */
export function modelKey(id: string): string {
  const value = id.trim().toLowerCase();
  return value.slice(value.lastIndexOf('/') + 1);
}

/**
 * Member view of the catalog: only the member's allow-list, and never the
 * instance operator's MultiVibe Cloud models. A route backed by one of the
 * member's own accounts stays visible even when Cloud exposes the same id, and
 * so does a model the administrator assigned explicitly: the grant wins over
 * the operator's Cloud catalog, even when both expose the same id.
 *
 * Members never load provider accounts, so account health cannot mark a route
 * ready here. The edge only lists the models a member may route, so every
 * surviving route is usable.
 */
export function memberCatalog(catalog: CatalogEntry[], cloudModelIds: string[], allowedModels?: string[]): CatalogEntry[] {
  const allowed = (allowedModels ?? []).map(modelKey).filter(Boolean);
  const allowedKeys = allowed.length ? new Set(allowed) : null;
  const cloudKeys = new Set(cloudModelIds.map(modelKey).filter(Boolean));
  const assigned = (modelId: string) => Boolean(allowedKeys?.has(modelKey(modelId)));
  return catalog
    .map((model) => ({
      ...model,
      routes: model.routes
        .filter((route) => {
          // A granted model stays available even when the operator's Cloud
          // account exposes the same id; only an ungranted Cloud route is the
          // operator's and must not leak into a member's catalog.
          const granted = assigned(model.id) || assigned(route.modelId);
          if ((route.source === 'cloud' || route.accessSource === 'cloud') && !granted) return false;
          if (!route.accountId && cloudKeys.has(modelKey(route.modelId)) && !granted) return false;
          return !allowedKeys || granted;
        })
        .map((route) => route.ready ? route : { ...route, ready: true }),
    }))
    .filter((model) => model.routes.length > 0);
}
