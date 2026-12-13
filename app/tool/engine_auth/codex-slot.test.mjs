import assert from 'node:assert/strict'
import test from 'node:test'

import { registerCodexSlotProvider } from '../../assets/engine/auth/codex-slot-provider.mjs'

/** A stock adapter as `llm-pi-ai` registers it: its class and its options. */
class StockAdapter {
  constructor(config) {
    this.config = config
  }
}

/** The catalog's Codex provider, as `openaiCodexProvider()` builds it for an account. */
const catalogProvider = {
  id: 'openai-codex',
  name: 'ChatGPT',
  baseUrl: 'https://chatgpt.com/backend-api',
  auth: { oauth: { name: 'OpenAI (ChatGPT Plus/Pro)' } },
  getModels: () => [{ id: 'gpt-6.3-astra', provider: 'openai-codex', contextWindow: 272000 }],
}

/** The main route's resolved profile, with its own settings baked into its models. */
const mainProfile = {
  provider: 'openai-codex',
  displayName: 'ChatGPT',
  retryPolicy: { mode: 'normal', maxRetries: 2 },
  modelErrors: new Map([['gpt-6.3-astra', 'main set something invalid']]),
  piProvider: {
    ...catalogProvider,
    getModels: () => [{ id: 'gpt-6.3-astra', provider: 'openai-codex', contextWindow: 100000 }],
  },
}

/** The llm service with the main route registered, as the host keeps it. */
function fakeLlm() {
  const calls = { registered: [], released: 0 }
  let current = mainProfile
  const resolveApiKey = async () => undefined
  const auth = { credentials: { slot: true }, authContext: {} }
  const adapters = new Map([['openai-codex', {
    provider: { id: 'openai-codex' },
    adapter: new StockAdapter({
      profiles: () => new Map([['openai-codex', current]]),
      resolveApiKey,
      auth,
    }),
  }]])
  return {
    calls,
    adapters,
    mainConfig: adapters.get('openai-codex').adapter.config,
    resolve: (profile) => { current = profile },
    registerAdapter(providers, adapter) {
      calls.registered.push({ providers, adapter })
      return () => { calls.released += 1 }
    },
  }
}

/** Registers one account whose own settings are `overrides` (the bridge's in-memory value). */
function register(llm, overrides = {}) {
  return registerCodexSlotProvider({
    llm,
    provider: 'openai-codex-2',
    displayName: 'ChatGPT 2',
    models: catalogProvider,
    overrides: () => overrides,
  })
}

test('an extra account runs on the stock adapter, over its own provider and settings', () => {
  const llm = fakeLlm()
  const registration = register(llm, { 'gpt-6.3-astra': { contextWindow: 50000 } })
  const { providers, adapter } = llm.calls.registered[0]
  assert.deepEqual(providers, ['openai-codex-2'])
  assert.ok(adapter instanceof StockAdapter)
  // The same options as the main route, so the same code paths serve the request.
  assert.equal(adapter.config.resolveApiKey, llm.mainConfig.resolveApiKey)
  assert.equal(adapter.config.auth, llm.mainConfig.auth)

  const profile = adapter.config.profiles().get('openai-codex-2')
  assert.equal(profile.provider, 'openai-codex-2')
  assert.equal(profile.displayName, 'ChatGPT 2')
  assert.equal(profile.retryPolicy, mainProfile.retryPolicy)
  assert.equal(profile.piProvider.id, 'openai-codex-2')
  assert.equal(profile.piProvider.name, 'ChatGPT 2')
  assert.equal(profile.piProvider.baseUrl, catalogProvider.baseUrl)
  assert.equal(profile.piProvider.auth, catalogProvider.auth)
  // The catalog's own model, on the account's route, with the account's setting.
  assert.deepEqual(profile.piProvider.getModels(), [
    { id: 'gpt-6.3-astra', provider: 'openai-codex-2', contextWindow: 50000 },
  ])
  // Main's settings are main's: neither its override nor its errors reach the account.
  assert.equal(mainProfile.piProvider.getModels()[0].contextWindow, 100000)
  assert.equal(profile.modelErrors.size, 0)

  registration.dispose()
  assert.equal(llm.calls.released, 1)
})

test('an account answers with the catalog figure when it has no override of its own', () => {
  const llm = fakeLlm()
  register(llm)
  const profile = llm.calls.registered[0].adapter.config.profiles().get('openai-codex-2')
  assert.deepEqual(profile.piProvider.getModels(), [
    { id: 'gpt-6.3-astra', provider: 'openai-codex-2', contextWindow: 272000 },
  ])
})

test('an account follows the main route profile and its own edits, not the main route models', () => {
  const llm = fakeLlm()
  let overrides = { 'gpt-6.3-astra': { contextWindow: 50000 } }
  registerCodexSlotProvider({
    llm,
    provider: 'openai-codex-2',
    displayName: 'ChatGPT 2',
    models: catalogProvider,
    overrides: () => overrides,
  })
  const { adapter } = llm.calls.registered[0]
  const before = adapter.config.profiles()
  // The stock adapter compares the map's identity to know when to rebuild.
  assert.equal(adapter.config.profiles(), before)

  // Main narrows its models and renames itself: the account keeps its own models.
  llm.resolve({
    ...mainProfile,
    displayName: 'ChatGPT (work)',
    piProvider: { ...mainProfile.piProvider, getModels: () => [] },
  })
  const afterMain = adapter.config.profiles()
  assert.notEqual(afterMain, before)
  assert.equal(afterMain.get('openai-codex-2').retryPolicy, mainProfile.retryPolicy)
  assert.deepEqual(afterMain.get('openai-codex-2').piProvider.getModels(), [
    { id: 'gpt-6.3-astra', provider: 'openai-codex-2', contextWindow: 50000 },
  ])

  // The app writes an edit for the account: the next listing carries it.
  overrides = { 'gpt-6.3-astra': { contextWindow: 64000, maxTokens: 16000 } }
  const afterEdit = adapter.config.profiles()
  assert.notEqual(afterEdit, afterMain)
  assert.deepEqual(afterEdit.get('openai-codex-2').piProvider.getModels(), [
    { id: 'gpt-6.3-astra', provider: 'openai-codex-2', contextWindow: 64000, maxTokens: 16000 },
  ])
})

test('registration fails loudly when the main route is not there to copy', () => {
  const llm = fakeLlm()
  llm.adapters.clear()
  assert.throws(() => register(llm), /not registered/)

  const bare = fakeLlm()
  bare.resolve(undefined)
  assert.throws(() => register(bare), /no resolved profile/)
})
