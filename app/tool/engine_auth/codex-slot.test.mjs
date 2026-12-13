import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'

// The adapter resolves the engine package from `process.argv[1]`, so point it at
// the locked install first — the same anchor siwc-provider.test.mjs uses.
const prefix = process.env.DSH_TEST_PREFIX
const entry = process.argv[1]
if (prefix) process.argv[1] = join(prefix, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const { registerCodexSlotProvider } = await import('../../assets/engine/auth/codex-slot-provider.mjs')
if (prefix) process.argv[1] = entry

/** The engine hands back a callable handle with `replace`, not an object. */
function fakeLlm() {
  const calls = { registered: [], released: 0 }
  return {
    calls,
    registerAdapter(providers, adapter) {
      calls.registered.push({ providers, adapter })
      const handle = () => {
        calls.released += 1
      }
      handle.replace = (next) => calls.registered.push({ providers: next, adapter })
      return handle
    },
  }
}

const model = {
  id: 'gpt-6.3-astra',
  name: 'Astra',
  contextWindow: 272000,
  maxTokens: 128000,
  input: ['text'],
}

test('a slot registration can be torn down like the official channels', () => {
  const llm = fakeLlm()
  const registration = registerCodexSlotProvider({
    llm,
    provider: 'openai-codex-2',
    displayName: 'ChatGPT 2',
    models: [model],
  })
  assert.equal(llm.calls.registered[0].providers[0], 'openai-codex-2')
  assert.equal(typeof registration.dispose, 'function')
  registration.dispose()
  assert.equal(llm.calls.released, 1)
  // A second dispose must not be a no-op crash: the caller clears its map once.
  registration.dispose()
  assert.equal(llm.calls.released, 2)
})
