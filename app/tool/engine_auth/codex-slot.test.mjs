import assert from 'node:assert/strict'
import test from 'node:test'

import { registerCodexSlotProvider } from '../../assets/engine/auth/codex-slot-provider.mjs'

/** A stock adapter as `llm-pi-ai` registers it: its class and its options. */
class StockAdapter {
  constructor(config) {
    this.config = config
  }
}

const mainProfile = {
  provider: 'openai-codex',
  displayName: 'ChatGPT',
  retryPolicy: { mode: 'normal', maxRetries: 2 },
  piProvider: {
    id: 'openai-codex',
    name: 'ChatGPT',
    baseUrl: 'https://chatgpt.com/backend-api',
    auth: { oauth: { name: 'OpenAI (ChatGPT Plus/Pro)' } },
    getModels: () => [{ id: 'gpt-6.3-astra', provider: 'openai-codex', contextWindow: 272000 }],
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

test('an extra account runs on the stock adapter, configured like the main route', () => {
  const llm = fakeLlm()
  const registration = registerCodexSlotProvider({ llm, provider: 'openai-codex-2', displayName: 'ChatGPT 2' })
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
  assert.equal(profile.piProvider.baseUrl, mainProfile.piProvider.baseUrl)
  assert.equal(profile.piProvider.auth, mainProfile.piProvider.auth)
  assert.deepEqual(profile.piProvider.getModels(), [
    { id: 'gpt-6.3-astra', provider: 'openai-codex-2', contextWindow: 272000 },
  ])
  // The main route's own models keep its id.
  assert.equal(mainProfile.piProvider.getModels()[0].provider, 'openai-codex')

  registration.dispose()
  assert.equal(llm.calls.released, 1)
})

test('an account follows the main route when its profile is re-resolved', () => {
  const llm = fakeLlm()
  registerCodexSlotProvider({ llm, provider: 'openai-codex-2', displayName: 'ChatGPT 2' })
  const { adapter } = llm.calls.registered[0]
  const before = adapter.config.profiles()
  // The stock adapter compares the map's identity to know when to rebuild.
  assert.equal(adapter.config.profiles(), before)

  const narrowed = { ...mainProfile, piProvider: { ...mainProfile.piProvider, getModels: () => [] } }
  llm.resolve(narrowed)
  const after = adapter.config.profiles()
  assert.notEqual(after, before)
  assert.deepEqual(after.get('openai-codex-2').piProvider.getModels(), [])
})

test('registration fails loudly when the main route is not there to copy', () => {
  const llm = fakeLlm()
  llm.adapters.clear()
  assert.throws(
    () => registerCodexSlotProvider({ llm, provider: 'openai-codex-2', displayName: 'ChatGPT 2' }),
    /not registered/,
  )

  const bare = fakeLlm()
  bare.resolve({ ...mainProfile, piProvider: undefined })
  assert.throws(
    () => registerCodexSlotProvider({ llm: bare, provider: 'openai-codex-2', displayName: 'ChatGPT 2' }),
    /resolves no provider/,
  )
})
