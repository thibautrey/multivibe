import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregateModels, filterCatalog, memberCatalog, mergeCloudModelPage, modelLogo, modelsExposedByAccount } from '../../packages/ui/src/lib/modelCatalog.js';
import type { Account } from '../../packages/ui/src/types.js';

const accounts: Account[] = [{ id: 'disabled', provider: 'mistral', enabled: false }, { id: 'working', provider: 'mistral', enabled: true }];
test('catalog pages merge by exact id and newer pages refresh duplicate entries', () => {
  const first = [{ id: 'publisher/a', name: 'A', aliases: [], availability: 'available', network: true }];
  const second = [{ id: 'publisher/b', name: 'B', aliases: [], availability: 'available', network: true },
    { ...first[0], name: 'A updated' }];
  assert.deepEqual(mergeCloudModelPage(first, second).map(model => [model.id, model.name]), [
    ['publisher/a', 'A updated'], ['publisher/b', 'B'],
  ]);
});
test('exact Cloud routes receive catalog pricing without deriving readiness from catalog availability', () => {
  const [model] = aggregateModels([{ id: 'author/model', metadata: { account_ids: ['cloud'], ready: false, priceSummary: 'Unavailable' } }],
    [{ id: 'cloud', enabled: true, multivibeCloud: true }],
    [{ id: 'author/model', name: 'Model', aliases: [], availability: 'available', network: false, ready: true, priceSummary: '$2 / 1M tokens', availabilityLabel: 'Published offer' }], []);
  assert.equal(model.routes.length, 1);
  assert.equal(model.routes[0].priceSummary, '$2 / 1M tokens');
  assert.equal(model.routes[0].availabilityLabel, 'Published offer');
  assert.equal(model.routes[0].ready, false);
});
test('any healthy compatible account grants access, not just the first candidate', () => {
  const [model] = aggregateModels([{ id: 'm', metadata: { provider: 'mistral', account_ids: ['disabled', 'working'] } }], accounts, [], []);
  assert.equal(model.routes.some(route => route.ready), true);
});
test('Cloud aliases aggregate with configured models without granting catalog-only access', () => {
  const result = aggregateModels([{ id: 'm', metadata: { account_ids: ['working'] } }], accounts,
    [{ id: 'hf:m', name: 'M', aliases: ['m'], availability: 'available', network: true }], []);
  assert.equal(result.length, 1);
  assert.equal(result[0].routes.find(route => route.source === 'cloud')?.ready, false);
  assert.equal(result[0].routes.find(route => route.ready)?.modelId, 'm');
});
test('unrelated custom endpoints do not unlock models and expired authentication is not ready', () => {
  const result = aggregateModels([{ id: 'm', metadata: { provider: 'openai-compatible' } }],
    [{ id: 'remote', provider: 'openai-compatible', enabled: true }], [], []);
  assert.equal(result[0].routes.some(route => route.ready), false);
  const blocked = aggregateModels([{ id: 'm', metadata: { account_ids: ['a'] } }],
    [{ id: 'a', enabled: true, state: { needsTokenRefresh: true } }], [], []);
  assert.equal(blocked[0].routes[0].ready, false);
});
test('retired local accounts publish no models and SDK candidates retain namespaced IDs', () => {
  const result = aggregateModels([], [{ id: 'local', enabled: true, localRuntime: { source: 'multivibe-local-discovery', adapter: 'ollama', endpoint: 'http://localhost:11434', authentication: 'none', confirmedModelIds: ['qwen:latest'] } }], [],
    [{ id: 'anthropic', name: 'Anthropic', models: [{ id: 'claude', name: 'Claude' }] }]);
  assert.equal(result.find(model => model.id === 'ollama/qwen:latest'), undefined);
  assert.equal(result.find(model => model.id === 'anthropic/claude')?.routes[0].sdkProvider, 'anthropic');
  assert.equal(result.find(model => model.id === 'anthropic/claude')?.logo, 'anthropic.svg');
});

test('provider display names label models without changing their routable id', () => {
  const [model] = aggregateModels(
    [{ id: 'deepseek/deepseek-flash', name: 'DeepSeek V4.1 Flash', metadata: { account_ids: ['deepseek'] } }],
    [{ id: 'deepseek', provider: 'ai-sdk', sdkProvider: 'deepseek', enabled: true }],
    [], []);
  assert.equal(model.name, 'DeepSeek V4.1 Flash');
  assert.equal(model.id, 'deepseek/deepseek-flash');
  assert.equal(model.routes[0].modelId, 'deepseek/deepseek-flash');
});

test('stale model readiness cannot reactivate a retired local account', () => {
  const result = aggregateModels(
    [{
      id: 'omlx/Qwen3.8-27B-4bit',
      metadata: {
        provider: 'openai-compatible',
        provider_candidates: ['openai-compatible'],
        account_ids: ['local-runtime-omlx'],
        runtime: 'omlx',
        ready: true,
        upstream_model_id: 'Qwen3.8-27B-4bit',
      },
    }],
    [{ id: 'local-runtime-omlx', provider: 'openai-compatible', enabled: true, localRuntime: { source: 'multivibe-local-discovery', adapter: 'omlx', endpoint: 'http://127.0.0.1:8000', authentication: 'none', confirmedModelIds: ['Qwen3.8-27B-4bit'] } }],
    [], []);
  assert.equal(result.length, 1);
  assert.equal(result[0].id, 'omlx/Qwen3.8-27B-4bit');
  assert.equal(result[0].routes.length, 1);
  assert.equal(result[0].routes[0].source, 'local');
  assert.equal(result[0].routes[0].label, 'omlx');
  assert.equal(result[0].routes[0].ready, false);
});

test('model logos use canonical authors, known aliases, and provider metadata with a safe fallback', () => {
  assert.equal(modelLogo('hf:deepseek-ai/deepseek-v3'), 'deepseek-ai.svg');
  assert.equal(modelLogo('openrouter:zai-org/glm-5'), 'zai-org.svg');
  assert.equal(modelLogo('openrouter/google/gemini-2.5'), 'google.svg');
  assert.equal(modelLogo('managed-model', 'Anthropic'), 'anthropic.svg');
  assert.equal(modelLogo('openrouter/unknown-author/model'), undefined);
  assert.equal(modelLogo('unknown-author/model'), undefined);
  assert.equal(modelLogo('__proto__/model'), undefined);
});

test('provider ownership and unnamespaced local model families resolve catalog logos', () => {
  assert.equal(modelLogo('gpt-5.2-codex', 'openai'), 'openai.svg');
  assert.equal(modelLogo('Kokoro-82M-bf16', 'omlx'), 'hexgrad.png');
  assert.equal(modelLogo('Qwen3-TTS-12Hz-0.6B-CustomVoice-bf16', 'omlx'), 'qwen.png');
  assert.equal(modelLogo('Qwen3.8-27B-4bit', 'omlx'), 'qwen.png');
  assert.equal(modelLogo('whisper-large-v3-turbo-asr-4bit', 'omlx'), 'openai.svg');
  assert.equal(modelLogo('community/qwen-fine-tune'), undefined);
});

test('configured provider catalog ownership is used for unnamespaced model IDs', () => {
  const [model] = aggregateModels([{ id: 'gpt-5-codex', owned_by: 'openai', metadata: { provider: 'openai', account_ids: ['openai'] } }],
    [{ id: 'openai', provider: 'openai', enabled: true }], [], []);
  assert.equal(model.author, 'openai');
  assert.equal(model.logo, 'openai.svg');
});

test('Cloud author metadata supplies the model logo without substituting its execution provider', () => {
  const [model] = aggregateModels([], [], [{ id: 'managed-model', name: 'Managed model', author: 'OpenAI', aliases: [], availability: 'available', network: true }], []);
  assert.equal(model.author, 'OpenAI');
  assert.equal(model.logo, 'openai.svg');
});

test('Cloud author metadata enriches an existing connected Cloud route', () => {
  const [model] = aggregateModels([{ id: 'managed-model', metadata: { account_ids: ['multivibe-cloud'] } }],
    [{ id: 'multivibe-cloud', enabled: true }],
    [{ id: 'managed-model', name: 'Managed model', author: 'Anthropic', aliases: [], availability: 'available', network: true }], []);
  assert.equal(model.routes.length, 1);
  assert.equal(model.author, 'Anthropic');
  assert.equal(model.logo, 'anthropic.svg');
});

test('OpenRouter routing namespace resolves explicit Cloud aliases and preserves usable request ID', () => {
  const models = aggregateModels([{ id: 'openrouter/author/model', metadata: { account_ids: ['router'] } }],
    [{ id: 'router', provider: 'ai-sdk', sdkProvider: 'openrouter', enabled: true }],
    [{ id: 'openrouter:author/model', name: 'Model', aliases: ['author/model'], availability: 'available', network: false }],
    [{ id: 'openrouter', name: 'OpenRouter', models: [{ id: 'author/model', name: 'Model' }] }]);
  assert.equal(models.length, 1);
  assert.equal(models[0].routes.find(route => route.ready)?.modelId, 'openrouter/author/model');
});

test('catalog filters constrain availability and actions to the same matching route', async () => {
  const { filterCatalog } = await import('../../packages/ui/src/lib/modelCatalog.js');
  const catalog = aggregateModels([{ id: 'm', metadata: { account_ids: ['working'] } }], accounts,
    [{ id: 'hf:m', name: 'M', aliases: ['m'], availability: 'available', network: true }], []);
  const filters = { query: '', source: 'cloud', provider: 'all', readyOnly: true, sort: 'ready' };
  assert.equal(filterCatalog(catalog, filters).length, 0);
  const cloud = filterCatalog(catalog, { ...filters, readyOnly: false });
  assert.equal(cloud[0].routes.length, 1);
  assert.equal(cloud[0].routes[0].source, 'cloud');
  assert.equal(cloud[0].routes[0].ready, false);
  assert.equal(filterCatalog(catalog, { ...filters, source: 'all', provider: 'mistral' })[0].routes[0].modelId, 'm');
  assert.equal(catalog[0].routes.length, 2);
});

test('catalog search combines terms, sorts deterministically, and handles no matches', async () => {
  const { filterCatalog } = await import('../../packages/ui/src/lib/modelCatalog.js');
  const catalog = aggregateModels([], [], [], [{ id: 'test', name: 'Test Provider', models: [{ id: 'b', name: 'Beta' }, { id: 'a', name: 'Alpha' }] }]);
  const filters = { query: '  ALPHA provider ', source: 'all', provider: 'all', readyOnly: false, sort: 'name' };
  assert.deepEqual(filterCatalog(catalog, filters).map(model => model.name), ['Alpha']);
  assert.deepEqual(filterCatalog(catalog, { ...filters, query: '', sort: 'name-desc' }).map(model => model.name), ['Beta', 'Alpha']);
  assert.deepEqual(filterCatalog(catalog, { ...filters, query: 'missing' }), []);
});

 test('Cloud account identity is recognized without relying on its reserved id', () => {
  const [model] = aggregateModels([{ id: 'cloud-model', metadata: { account_ids: ['cloud-connection'] } }],
    [{ id: 'cloud-connection', enabled: true, multivibeCloud: true }], [], []);
  assert.equal(model.routes[0].source, 'cloud');
  assert.equal(model.routes[0].ready, true);
});

test('per-account listings follow discovery tags and skip accounts without them', () => {
  const models = [
    { id: 'gpt-5-codex', metadata: { provider: 'openai', account_ids: ['sub'] } },
    { id: 'glm-4.6', metadata: { provider: 'zai', account_ids: ['zai-1'] } },
    { id: 'whisper-1', metadata: { provider: 'openai' } },
  ];
  const sub: Account = { id: 'sub', provider: 'openai', enabled: true };
  const zai: Account = { id: 'zai-1', provider: 'zai', enabled: true };
  assert.deepEqual(modelsExposedByAccount(models, sub).map((model) => model.id), ['gpt-5-codex', 'whisper-1']);
  assert.deepEqual(modelsExposedByAccount(models, zai).map((model) => model.id), ['glm-4.6']);
});

test('an account model selection trims its listing to the selected ids', () => {
  const models = [
    { id: 'anthropic/claude-opus', name: 'Claude Opus', metadata: { provider: 'ai-sdk', sdk_provider: 'anthropic', account_ids: ['anthropic-1'] } },
    { id: 'anthropic/claude-haiku', metadata: { provider: 'ai-sdk', sdk_provider: 'anthropic', account_ids: ['anthropic-1'] } },
  ];
  const selected: Account = { id: 'anthropic-1', provider: 'ai-sdk', sdkProvider: 'anthropic', sdkModels: ['claude-opus'], enabled: true };
  assert.deepEqual(modelsExposedByAccount(models, selected).map((model) => model.id), ['anthropic/claude-opus']);
  assert.deepEqual(modelsExposedByAccount(models, { ...selected, sdkModels: ['claude-missing'] }), []);
});

test('member catalog hides Cloud-only models and keeps the member own route for a shared id', () => {
  const catalog = aggregateModels(
    [
      { id: 'gpt-5.4', metadata: { provider: 'openai', account_ids: ['member-account'] } },
      { id: 'cloud-only', metadata: { account_ids: ['multivibe-cloud'] } },
    ],
    [
      { id: 'member-account', provider: 'openai', enabled: true },
      { id: 'multivibe-cloud', multivibeCloud: true, enabled: true },
    ],
    [], [],
  );
  const visible = memberCatalog(catalog, ['cloud-only', 'gpt-5.4']);
  assert.deepEqual(visible.map((model) => model.id), ['gpt-5.4']);
  assert.equal(visible[0].routes.every((route) => route.source !== 'cloud' && Boolean(route.accountId)), true);
});

test('member catalog enforces the allow-list by model id suffix', () => {
  const catalog = aggregateModels(
    [
      { id: 'gpt-5.4', metadata: { provider: 'openai', account_ids: ['member-account'] } },
      { id: 'gpt-5.4-mini', metadata: { provider: 'openai', account_ids: ['member-account'] } },
    ],
    [{ id: 'member-account', provider: 'openai', enabled: true }],
    [], [],
  );
  assert.deepEqual(memberCatalog(catalog, [], ['OPENAI/GPT-5.4']).map((model) => model.id), ['gpt-5.4']);
  assert.deepEqual(memberCatalog(catalog, [], []).map((model) => model.id).sort(), ['gpt-5.4', 'gpt-5.4-mini']);
});

test('member catalog keeps an assigned model even when the operator Cloud exposes the same id', () => {
  const catalog = aggregateModels(
    [
      { id: 'gpt-5.4', metadata: { provider: 'openai' } },
      { id: 'cloud-only', metadata: { provider: 'openai' } },
    ],
    [], [], [],
  );
  // The operator's Cloud account exposes both ids; only the assigned one is a
  // member model.
  const visible = memberCatalog(catalog, ['gpt-5.4', 'cloud-only'], ['gpt-5.4']);
  assert.deepEqual(visible.map((model) => model.id), ['gpt-5.4']);
  assert.deepEqual(memberCatalog(catalog, ['gpt-5.4', 'cloud-only'], []).map((model) => model.id), []);
});

test('member catalog marks edge-listed shared aliases ready without account records', () => {
  // Members never load provider accounts, so the readiness the admin view
  // derives from account health is unavailable. The edge already lists only
  // the models a member may route, aliases included.
  const catalog = aggregateModels(
    [
      { id: 'local-alias', metadata: { provider: 'openai-compatible', provider_candidates: ['openai-compatible'], account_ids: [], is_alias: true, alias_targets: ['deepseek-v4.1-flash'] } },
      { id: 'local-alias-cyber', metadata: { provider: 'ai-sdk', provider_candidates: ['ai-sdk'], account_ids: [], is_alias: true, alias_targets: ['deepseek-v4.1-flash'] } },
    ],
    [], [], [],
  );
  const visible = memberCatalog(catalog, [], ['local-alias', 'local-alias-cyber']);
  assert.deepEqual(visible.map((model) => model.id).sort(), ['local-alias', 'local-alias-cyber']);
  assert.equal(visible.every((model) => model.routes.every((route) => route.ready)), true);
  const readyOnly = filterCatalog(visible, { query: '', source: 'all', provider: 'all', readyOnly: true, sort: 'ready' });
  assert.deepEqual(readyOnly.map((model) => model.id).sort(), ['local-alias', 'local-alias-cyber']);
});
