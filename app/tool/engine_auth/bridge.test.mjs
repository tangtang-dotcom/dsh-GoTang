// SPDX-License-Identifier: MIT
//
// Unit tests for the engine-side auth bridge (app/assets/engine/auth/), against
// a fake DSH context: an authorization seam that runs scripted flows shaped like
// pi-ai's logins as llm-pi-ai relays them, a credential store and a settings
// service.
//
//   node --test app/tool/engine_auth/bridge.test.mjs      (Node 22+)
//
// The plugin shell test (index.mjs) also needs a DSH install; it is skipped
// when DSH_INSTALL (default: ~/.dsh-runtime's global npm install) is missing.

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp } from 'node:fs/promises'
import { test } from 'node:test'

import { AuthBridge, BridgeError, COPY, ERRORS, accountOf, describeFailure, redact } from '../../assets/engine/auth/bridge.mjs'

// ── fakes ──────────────────────────────────────────────────────────────────

class FakeCredentials {
  records = new Map()
  async readRecord(key) {
    return this.records.get(key)
  }
  async deleteRecord(key) {
    this.records.delete(key)
  }
  async listRecords() {
    return [...this.records].map(([key, record]) => ({ key, kind: record.kind }))
  }
}

/** `settings` over one namespace: a base layer plus the user layer mutate() edits. */
class FakeSettings {
  constructor(ns = 'llm-pi-ai', base = {}) {
    this.ns = ns
    this.base = base
    this.user = {}
    this.mutations = []
  }
  describe() {
    const value = { providers: { ...this.base, ...(this.user.providers ?? {}) } }
    return [{ ns: this.ns, value, user: structuredClone(this.user), base: { providers: { ...this.base } }, revision: this.mutations.length }]
  }
  async mutate(ns, ops) {
    assert.equal(ns, this.ns)
    this.mutations.push(structuredClone(ops))
    for (const op of ops) {
      const [head, key] = op.path
      assert.equal(head, 'providers')
      this.user.providers ??= {}
      if (op.op === 'set') this.user.providers[key] = structuredClone(op.value)
      else delete this.user.providers[key]
    }
  }
}

/**
 * The parts of `ctx.authorization` the bridge uses, with the seam's semantics:
 * one flow per key, `begin` resolves `authorized` after the flow committed and
 * `cancelled` when the request signal withdraws it.
 */
class FakeAuthorization {
  constructor(credentials) {
    this.credentials = credentials
    this.flows = new Map()
    this.requests = []
  }
  register(key, run) {
    this.flows.set(key, run)
  }
  describe(key) {
    return this.flows.has(key) ? { key, label: key, methods: [{ id: 'oauth', label: 'OAuth' }], inFlight: false } : undefined
  }
  async begin({ key, method, signal, interaction }) {
    const run = this.flows.get(key)
    if (run === undefined) throw Object.assign(new Error(`no authorization flow is registered for "${key}"`), { code: 'NO_FLOW' })
    this.requests.push({ key, method })
    if (signal?.aborted) return { status: 'cancelled' }
    let committed = false
    const withdrawn = new Promise((resolve) => signal.addEventListener('abort', () => resolve('withdrawn'), { once: true }))
    const running = run({
      signal,
      notify: (notice) => interaction.notify(notice),
      prompt: (prompt) => interaction.prompt(prompt),
      commit: async (record) => {
        signal.throwIfAborted()
        this.credentials.records.set(key, record)
        committed = true
      },
    })
    try {
      if ((await Promise.race([running.then(() => 'ran'), withdrawn])) === 'withdrawn') {
        running.catch(() => {})
        return { status: 'cancelled' }
      }
    } catch (error) {
      if (signal.aborted) return { status: 'cancelled' }
      throw error
    }
    if (!committed) throw Object.assign(new Error('resolved without committing'), { code: 'NOT_COMMITTED' })
    return { status: 'authorized' }
  }
}

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
const fakeCodexToken = (claims) => `${b64({ alg: 'none' })}.${b64(claims)}.sig`
const CODEX_TOKEN = fakeCodexToken({
  'https://api.openai.com/profile': { email: 'tester@example.invalid' },
  'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_account_id: 'acct' },
})

/**
 * A pi-ai browser login as llm-pi-ai relays it: pick a method (select), show
 * the authorize page (notice with url), then race the loopback callback
 * against a pasted code / redirect URL (text prompt with its own signal).
 * [callback] resolves with a code, rejects like pi-ai's callback server, or
 * stays pending; null means the server could not start (paste only).
 */
function browserLogin({ provider, state = 'state-1', callback, progress = false }) {
  const calls = { methods: [], pastes: [] }
  const run = async ({ signal, notify, prompt, commit }) => {
    const method = await prompt({
      kind: 'select',
      message: 'Select login method:',
      options: [
        { id: 'browser', label: 'Browser login (default)' },
        { id: provider === 'anthropic' ? 'copy_code' : 'device_code', label: 'Headless' },
      ],
    })
    calls.methods.push(method)
    if (method !== 'browser') throw new Error(`unexpected method ${method}`)
    const host = provider === 'anthropic' ? 'https://claude.ai/oauth/authorize' : 'https://auth.openai.com/oauth/authorize'
    const redirect = provider === 'anthropic' ? 'http://localhost:53692/callback' : 'http://localhost:1455/auth/callback'
    notify({ message: 'A browser window should open. Complete login to finish.', url: `${host}?state=${state}` })
    const manualAbort = new AbortController()
    let manualError
    const manual = prompt({ kind: 'text', message: 'Complete login in your browser, or paste…', placeholder: redirect, signal: manualAbort.signal }).then(
      (input) => ({ input }),
      (error) => {
        manualError = error
        return undefined
      },
    )
    let code
    try {
      const fromCallback = callback === null ? undefined : await Promise.race([callback, manual.then(() => undefined)])
      if (fromCallback !== undefined) code = fromCallback
      else {
        const pasted = await manual
        if (manualError) throw manualError
        calls.pastes.push(pasted.input)
        const url = new URL(pasted.input)
        if (url.searchParams.get('state') !== state) throw new Error('State mismatch')
        code = url.searchParams.get('code')
      }
    } finally {
      manualAbort.abort()
    }
    if (!code) throw new Error('Missing authorization code')
    if (progress) notify({ message: 'Exchanging authorization code for tokens...' })
    signal.throwIfAborted()
    await commit({ kind: 'grant', payload: { type: 'oauth', access: provider === 'anthropic' ? 'sk-ant-oat-fake' : CODEX_TOKEN, refresh: 'r', expires: Date.now() + 3600e3 } })
  }
  return { run, calls }
}

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function setup({ ttlMs, portFree = true, settingsBase, withSettings = true, siwc, overridesFile, offerFlow } = {}) {
  const credentials = new FakeCredentials()
  const authorization = new FakeAuthorization(credentials)
  const settings = withSettings ? new FakeSettings('llm-pi-ai', settingsBase) : undefined
  const logs = []
  const offered = []
  const services = { credentials, authorization, settings }
  const bridge = new AuthBridge({
    get: (name) => services[name],
    log: (line) => logs.push(line),
    // The bridge keys capabilities by slot; these tests exercise slot 0 only.
    siwc: siwc && (() => { const value = siwc(); return value && { 'openai-siwc': value } }),
    offerFlow: offerFlow ?? ((route) => offered.push(route)),
    probePort: async () => portFree,
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(overridesFile === undefined ? {} : { overridesFile }),
  })
  return { bridge, credentials, authorization, settings, logs, offered }
}

/** Polls until [predicate] holds for the step (the flow runs on the event loop). */
async function waitFor(bridge, attemptId, predicate, label = 'step') {
  for (let i = 0; i < 200; i++) {
    const step = bridge.poll(attemptId)
    if (predicate(step)) return step
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${label}; last ${JSON.stringify(bridge.poll(attemptId))}`)
}

const phase = (name) => (step) => step.phase === name

// ── tests ──────────────────────────────────────────────────────────────────

test('open → done: browser callback, then the route is declared and list shows the account', async () => {
  const { bridge, credentials, authorization, settings } = setup()
  const callback = deferred()
  const login = browserLogin({ provider: 'openai-codex', callback: callback.promise })
  authorization.register('llm-pi-ai/openai-codex', login.run)

  const { attemptId } = await bridge.begin('openai-codex')
  assert.match(attemptId, /^[0-9a-f-]{36}$/)
  const open = await waitFor(bridge, attemptId, phase('open'))
  assert.deepEqual(open, {
    phase: 'open',
    url: 'https://auth.openai.com/oauth/authorize?state=state-1',
    placeholder: 'http://localhost:1455/auth/callback',
    message: COPY.open,
  })
  assert.deepEqual(login.calls.methods, ['browser'], 'the bridge picks browser login')
  assert.deepEqual(authorization.requests, [{ key: 'llm-pi-ai/openai-codex', method: 'oauth' }])
  assert.equal(settings.mutations.length, 0, 'no route before sign-in')

  callback.resolve('code-from-browser')
  const done = await waitFor(bridge, attemptId, phase('done'))
  assert.deepEqual(done, { phase: 'done' })
  assert.equal(credentials.records.get('llm-pi-ai/openai-codex')?.kind, 'grant')
  assert.deepEqual(settings.user, { providers: { 'openai-codex': { displayName: 'ChatGPT' } } })

  const listed = (await bridge.list()).providers
  assert.deepEqual(listed.find((entry) => entry.id === 'openai-codex'), {
    id: 'openai-codex', signedIn: true, account: 'tester@example.invalid',
  })
  assert.deepEqual(listed.find((entry) => entry.id === 'anthropic'), { id: 'anthropic', signedIn: false })
  assert.equal(settings.mutations.length, 1, 'list does not re-declare an existing route')
})

test('the callback withdrawing the paste prompt shows "finishing" until the grant lands', async () => {
  const { bridge, authorization } = setup()
  const callback = deferred()
  const gate = deferred()
  const login = browserLogin({ provider: 'anthropic', callback: callback.promise, progress: true })
  authorization.register('llm-pi-ai/anthropic', async (session) => {
    // Hold the commit so the in-between step is observable.
    await login.run({ ...session, commit: async (record) => (await gate.promise, session.commit(record)) })
  })
  const { attemptId } = await bridge.begin('anthropic')
  await waitFor(bridge, attemptId, phase('open'))
  callback.resolve('code')
  const finishing = await waitFor(bridge, attemptId, phase('starting'))
  assert.deepEqual(finishing, { phase: 'starting', message: COPY.finishing })
  gate.resolve()
  await waitFor(bridge, attemptId, phase('done'))
})

test('prompt → answer → done: callback port taken, the redirect URL is pasted', async () => {
  const { bridge, authorization, credentials, settings } = setup({ portFree: false })
  const login = browserLogin({ provider: 'openai-codex', callback: null })
  authorization.register('llm-pi-ai/openai-codex', login.run)

  const { attemptId } = await bridge.begin('openai-codex')
  const prompt = await waitFor(bridge, attemptId, phase('prompt'))
  assert.deepEqual(prompt, {
    phase: 'prompt',
    url: 'https://auth.openai.com/oauth/authorize?state=state-1',
    placeholder: 'http://localhost:1455/auth/callback',
    message: COPY.prompt,
  })
  assert.deepEqual(bridge.answer(attemptId, '  http://localhost:1455/auth/callback?code=c1&state=state-1  '), {})
  assert.deepEqual(bridge.poll(attemptId), { phase: 'starting', message: COPY.finishing })
  await waitFor(bridge, attemptId, phase('done'))
  assert.deepEqual(login.calls.pastes, ['http://localhost:1455/auth/callback?code=c1&state=state-1'])
  assert.equal(credentials.records.get('llm-pi-ai/openai-codex')?.kind, 'grant')
  assert.ok(settings.user.providers['openai-codex'])
})

test('a paste is accepted while the browser callback is still pending (open phase)', async () => {
  const { bridge, authorization } = setup()
  const login = browserLogin({ provider: 'anthropic', state: 'verifier', callback: new Promise(() => {}) })
  authorization.register('llm-pi-ai/anthropic', login.run)
  const { attemptId } = await bridge.begin('anthropic')
  await waitFor(bridge, attemptId, phase('open'))
  bridge.answer(attemptId, 'http://localhost:53692/callback?code=c&state=verifier')
  await waitFor(bridge, attemptId, phase('done'))
})

test('a wrong paste fails with product copy, not the library message', async () => {
  const { bridge, authorization, logs, settings } = setup({ portFree: false })
  authorization.register('llm-pi-ai/openai-codex', browserLogin({ provider: 'openai-codex', callback: null }).run)
  const { attemptId } = await bridge.begin('openai-codex')
  await waitFor(bridge, attemptId, phase('prompt'))
  bridge.answer(attemptId, 'http://localhost:1455/auth/callback?code=c1&state=other')
  const failed = await waitFor(bridge, attemptId, phase('failed'))
  assert.deepEqual(failed, { phase: 'failed', error: ERRORS.badPaste })
  assert.ok(logs.some((line) => line.includes('State mismatch')), 'details go to the log')
  assert.equal(settings.mutations.length, 0)
})

test('answer: refused without a pending prompt, for an empty value and for an unknown attempt', async () => {
  const { bridge, authorization } = setup()
  const gate = deferred()
  authorization.register('llm-pi-ai/openai-codex', async () => {
    await gate.promise
  })
  const { attemptId } = await bridge.begin('openai-codex')
  assert.throws(() => bridge.answer(attemptId, 'x'), (e) => e instanceof BridgeError && e.code === 'app-auth/not-waiting' && e.isDSHRemoteError)
  assert.throws(() => bridge.answer('nope', 'x'), (e) => e.code === 'app-auth/attempt-over')
  bridge.cancel(attemptId)

  const second = setup({ portFree: false })
  second.authorization.register('llm-pi-ai/openai-codex', browserLogin({ provider: 'openai-codex', callback: null }).run)
  const { attemptId: id2 } = await second.bridge.begin('openai-codex')
  await waitFor(second.bridge, id2, phase('prompt'))
  assert.throws(() => second.bridge.answer(id2, '   '), (e) => e.code === 'app-auth/empty-answer')
  assert.throws(() => second.bridge.answer(id2, 42), (e) => e.code === 'app-auth/empty-answer')
  second.bridge.cancel(id2)
})

test('cancel: the flow is withdrawn, its prompt rejected, and the step reads cancelled', async () => {
  const { bridge, authorization, credentials, settings } = setup()
  let flowSignal
  let promptError
  authorization.register('llm-pi-ai/openai-codex', async ({ signal, notify, prompt }) => {
    flowSignal = signal
    await prompt({ kind: 'select', message: 'm', options: [{ id: 'browser', label: 'b' }] })
    notify({ message: 'open', url: 'https://auth.openai.com/oauth/authorize?state=s' })
    await prompt({ kind: 'text', message: 'paste', placeholder: 'p' }).catch((error) => {
      promptError = error
      throw error
    })
  })
  const { attemptId } = await bridge.begin('openai-codex')
  await waitFor(bridge, attemptId, phase('open'))
  assert.deepEqual(bridge.cancel(attemptId), {})
  const cancelled = await waitFor(bridge, attemptId, phase('cancelled'))
  assert.deepEqual(cancelled, { phase: 'cancelled', error: ERRORS.cancelled })
  assert.equal(flowSignal.aborted, true)
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(promptError instanceof Error)
  assert.equal(credentials.records.size, 0)
  assert.equal(settings.mutations.length, 0)
  assert.deepEqual(bridge.cancel(attemptId), {}, 'cancel after the end is a no-op')
  assert.deepEqual(bridge.cancel('unknown'), {})
})

test('begin again replaces the attempt in flight', async () => {
  const { bridge, authorization } = setup()
  authorization.register('llm-pi-ai/anthropic', browserLogin({ provider: 'anthropic', callback: new Promise(() => {}) }).run)
  const first = (await bridge.begin('anthropic')).attemptId
  await waitFor(bridge, first, phase('open'))
  const second = (await bridge.begin('anthropic')).attemptId
  assert.notEqual(first, second)
  assert.deepEqual(bridge.poll(first), { phase: 'cancelled', error: ERRORS.cancelled })
  await waitFor(bridge, second, phase('open'))
  bridge.cancel(second)
})

test('an attempt that runs past its lifetime fails as timed out', async () => {
  const { bridge, authorization } = setup({ ttlMs: 40 })
  authorization.register('llm-pi-ai/anthropic', browserLogin({ provider: 'anthropic', callback: new Promise(() => {}) }).run)
  const { attemptId } = await bridge.begin('anthropic')
  const failed = await waitFor(bridge, attemptId, phase('failed'))
  assert.deepEqual(failed, { phase: 'failed', error: ERRORS.timeout })
})

test('failure texts: denied, network, unavailable, generic', async () => {
  const cases = [
    [new Error('OpenAI authorization failed: access_denied'), ERRORS.denied],
    [Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) }), ERRORS.network],
    [new Error('OpenAI Codex token exchange failed (400): {"error":"invalid_grant"}'), ERRORS.generic],
  ]
  for (const [error, text] of cases) {
    const { bridge, authorization } = setup()
    authorization.register('llm-pi-ai/openai-codex', async ({ prompt }) => {
      await prompt({ kind: 'select', message: 'm', options: [{ id: 'browser', label: 'b' }] })
      throw error
    })
    const { attemptId } = await bridge.begin('openai-codex')
    assert.deepEqual(await waitFor(bridge, attemptId, phase('failed')), { phase: 'failed', error: text }, error.message)
  }
  // No llm-pi-ai flow (adapter not mounted): the attempt fails, begin itself does not throw.
  const { bridge } = setup()
  const { attemptId } = await bridge.begin('anthropic')
  assert.deepEqual(await waitFor(bridge, attemptId, phase('failed')), { phase: 'failed', error: ERRORS.unavailable })
})

test('describeFailure and redact', () => {
  assert.equal(describeFailure(Object.assign(new Error('x'), { code: 'ALREADY_IN_FLIGHT' })), ERRORS.busy)
  assert.equal(describeFailure(new Error('Missing authorization code')), ERRORS.badPaste)
  assert.equal(describeFailure(Object.assign(new Error('x'), { name: 'TimeoutError' })), ERRORS.network)
  const jwt = fakeCodexToken({ a: 1 })
  assert.equal(redact(`token ${jwt}`).includes(jwt), false)
  assert.equal(redact(`x sk-ant-oat01-${'a'.repeat(40)}`).includes('a'.repeat(40)), false)
  assert.equal(redact('/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'), '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js')
})

test('device code notices map to the device phase', async () => {
  const { bridge, authorization } = setup()
  authorization.register('llm-pi-ai/openai-codex', async ({ notify }) => {
    notify({ message: 'Enter this code…', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234' })
    await new Promise(() => {})
  })
  const { attemptId } = await bridge.begin('openai-codex')
  const device = await waitFor(bridge, attemptId, phase('device'))
  assert.deepEqual(device, { phase: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234', message: COPY.device })
  bridge.cancel(attemptId)
})

test('signOut removes the bridge route and the grant, keeps a user API-key route and api-key records', async () => {
  const { bridge, credentials, settings } = setup()
  credentials.records.set('llm-pi-ai/openai-codex', { kind: 'grant', payload: { type: 'oauth', access: CODEX_TOKEN } })
  settings.user = { providers: { 'openai-codex': { displayName: 'ChatGPT' }, anthropic: { displayName: 'Anthropic', apiKeyEnv: 'ANTHROPIC_API_KEY' } } }
  credentials.records.set('llm-pi-ai/anthropic', { kind: 'api-key', key: 'sk-user-key' })

  assert.deepEqual(await bridge.signOut('openai-codex'), {})
  assert.equal(credentials.records.has('llm-pi-ai/openai-codex'), false)
  assert.equal(settings.user.providers['openai-codex'], undefined)

  assert.deepEqual(await bridge.signOut('anthropic'), {})
  assert.deepEqual(settings.user.providers.anthropic, { displayName: 'Anthropic', apiKeyEnv: 'ANTHROPIC_API_KEY' }, 'API-key route kept')
  assert.equal(credentials.records.get('llm-pi-ai/anthropic')?.kind, 'api-key', 'api-key record kept')

  const listed = (await bridge.list()).providers
  assert.deepEqual(listed.find((entry) => entry.id === 'openai-codex'), { id: 'openai-codex', signedIn: false })
  assert.deepEqual(listed.find((entry) => entry.id === 'anthropic'), { id: 'anthropic', signedIn: false })
})

test('signOut leaves a route declared by a lower layer, cancels a live attempt, and reports failures as copy', async () => {
  const { bridge, credentials, settings, authorization } = setup({ settingsBase: { anthropic: { displayName: 'Claude (base)' } } })
  authorization.register('llm-pi-ai/anthropic', browserLogin({ provider: 'anthropic', callback: new Promise(() => {}) }).run)
  credentials.records.set('llm-pi-ai/anthropic', { kind: 'grant', payload: { type: 'oauth', access: 'opaque' } })
  const { attemptId } = await bridge.begin('anthropic')
  await waitFor(bridge, attemptId, phase('open'))
  await bridge.signOut('anthropic')
  assert.equal(bridge.poll(attemptId).phase, 'cancelled')
  assert.equal(settings.mutations.length, 0, 'inherited route left alone')
  assert.equal(credentials.records.has('llm-pi-ai/anthropic'), false)

  const broken = setup({ withSettings: false })
  await assert.rejects(broken.bridge.signOut('openai-codex'), (e) => e.code === 'app-auth/sign-out-failed' && e.message === ERRORS.signOut)
})

test('list repairs a missing route for a stored grant and never declares one without it', async () => {
  const { bridge, credentials, settings } = setup()
  assert.deepEqual((await bridge.list()).providers.map((p) => p.signedIn), [false, false])
  assert.equal(settings.mutations.length, 0)
  credentials.records.set('llm-pi-ai/anthropic', { kind: 'grant', payload: { type: 'oauth', access: 'opaque' } })
  const { providers } = await bridge.list()
  assert.deepEqual(providers.find((entry) => entry.id === 'anthropic'), { id: 'anthropic', signedIn: true })
  assert.deepEqual(settings.user, { providers: { anthropic: { displayName: 'Claude' } } })
  // A user's own route for the provider is never replaced.
  settings.user.providers.anthropic = { displayName: 'Mine', apiKeyEnv: 'K' }
  await bridge.list()
  assert.deepEqual(settings.user.providers.anthropic, { displayName: 'Mine', apiKeyEnv: 'K' })
})

test('a list repair racing a sign-out never leaves a route without a grant', async () => {
  for (const order of ['list-first', 'signOut-first']) {
    const { bridge, credentials, settings } = setup()
    credentials.records.set('llm-pi-ai/openai-codex', { kind: 'grant', payload: { type: 'oauth', access: CODEX_TOKEN } })
    const calls = order === 'list-first' ? [bridge.list(), bridge.signOut('openai-codex')] : [bridge.signOut('openai-codex'), bridge.list()]
    await Promise.all(calls)
    assert.equal(credentials.records.has('llm-pi-ai/openai-codex'), false, order)
    assert.equal(settings.describe()[0].value.providers['openai-codex'], undefined, order)
  }
})

test('unknown provider and unknown attempt', async () => {
  const { bridge } = setup()
  await assert.rejects(bridge.begin('openai'), (e) => e.code === 'app-auth/unknown-provider')
  await assert.rejects(bridge.begin(undefined), (e) => e.code === 'app-auth/unknown-provider')
  await assert.rejects(bridge.signOut('__proto__'), (e) => e.code === 'app-auth/unknown-provider')
  assert.deepEqual(bridge.poll('missing'), { phase: 'failed', error: ERRORS.expired })
})

test('official OpenAI is published only with its own adapter and preserves the old routes', async () => {
  const callback = deferred()
  const revocation = deferred()
  let status = { signedIn: false }
  let invalidations = 0
  let capability
  const { bridge, credentials, settings, logs } = setup({ siwc: () => capability })
  const old = await bridge.list()
  await assert.rejects(bridge.begin('openai-siwc'), { code: 'app-auth/unknown-provider' })

  capability = {
    invalidate: () => invalidations++,
    oauth: {
      status: async () => status,
      // Not a JWT: the official grant carries no account claim here, so the
      // quota endpoint is not asked and the channel stays unsupported.
      token: async () => 'not-a-jwt',
      signIn: async ({ notify }) => {
        notify('https://auth.openai.com/authorize?state=private-test-state')
        await callback.promise
        status = { signedIn: true, planEnabled: false, account: { email: 'openai@example.invalid', subject: 'private-subject' } }
      },
      signOut: async () => {
        status = { signedIn: false }
        await revocation.promise
        throw Object.assign(new Error('private-upstream-error'), { code: 'siwc_revocation_unconfirmed' })
      },
    },
  }
  assert.deepEqual((await bridge.list()).providers, [...old.providers, { id: 'openai-siwc', signedIn: false, planEnabled: false }])
  const { attemptId } = await bridge.begin('openai-siwc')
  assert.equal(new URL((await waitFor(bridge, attemptId, phase('open'))).url).origin, 'https://auth.openai.com')
  callback.resolve()
  await waitFor(bridge, attemptId, phase('done'))
  assert.deepEqual((await bridge.list()).providers.at(-1), {
    id: 'openai-siwc', signedIn: true, planEnabled: false, account: 'openai@example.invalid',
  })
  assert.deepEqual(await bridge.usage('openai-siwc'), { provider: 'openai-siwc', status: 'unsupported', windows: [] })
  assert.equal(credentials.records.size, 0)
  assert.equal(settings.describe()[0].value.providers?.['openai-siwc'], undefined)

  const signedOut = assert.rejects(bridge.signOut('openai-siwc'), { code: 'app-auth/revocation-unconfirmed' })
  assert.equal(invalidations, 2)
  assert.equal((await bridge.list()).providers.at(-1).signedIn, false)
  revocation.resolve()
  await signedOut
  assert.doesNotMatch(logs.join(' '), /private-test-state|private-subject|private-upstream-error/)
})

test('an unreadable OpenAI vault exposes the existing explicit sign-out recovery', async () => {
  const { bridge } = setup({ siwc: () => ({
    oauth: { status: async () => { throw Object.assign(new Error('private vault detail'), { code: 'siwc_store_failed' }) } },
  }) })
  assert.deepEqual((await bridge.list()).providers.at(-1), {
    id: 'openai-siwc', signedIn: false, planEnabled: false, signOutPending: true,
  })
})

test('only an explicit OpenAI login requests new account registration', async () => {
  const attempts = []
  const { bridge } = setup({ siwc: () => ({
    invalidate() {},
    oauth: {
      status: async () => ({ signedIn: false, reconnectAvailable: true }),
      signIn: async ({ newAccount }) => { attempts.push(newAccount) },
    },
  }) })
  assert.deepEqual((await bridge.list()).providers.at(-1), {
    id: 'openai-siwc', signedIn: false, planEnabled: false, reconnectAvailable: true,
  })
  for (const options of [[], [true]]) {
    const { attemptId } = await bridge.begin('openai-siwc', ...options)
    await waitFor(bridge, attemptId, phase('done'))
  }
  assert.deepEqual(attempts, [false, true])
  await assert.rejects(bridge.begin('openai-codex', true), { code: 'app-auth/unknown-provider' })
})

test('OpenAI withdraws the browser on owner teardown but reports an acknowledged commit as done', async () => {
  const committed = deferred()
  let saving = false
  const { bridge } = setup({ siwc: () => ({
    invalidate() {},
    oauth: {
      signIn: ({ signal, notify }) => {
        notify('https://auth.openai.com/authorize')
        if (saving) return committed.promise
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      },
    },
  }) })
  const browser = await bridge.begin('openai-siwc')
  await waitFor(bridge, browser.attemptId, phase('open'))
  bridge.withdrawOpenAiAttempt()
  await waitFor(bridge, browser.attemptId, phase('cancelled'))

  saving = true
  const persisted = await bridge.begin('openai-siwc')
  await waitFor(bridge, persisted.attemptId, phase('open'))
  bridge.cancel(persisted.attemptId)
  committed.resolve()
  await waitFor(bridge, persisted.attemptId, phase('done'))
})

test('accountOf: email, then plan, never for an opaque token', () => {
  assert.equal(accountOf('openai-codex', { access: CODEX_TOKEN }), 'tester@example.invalid')
  assert.equal(accountOf('openai-codex', { access: fakeCodexToken({ 'https://api.openai.com/auth': { chatgpt_plan_type: 'pro' } }) }), 'ChatGPT Pro')
  assert.equal(accountOf('openai-codex', { access: 'not-a-jwt' }), undefined)
  assert.equal(accountOf('anthropic', { access: CODEX_TOKEN }), undefined)
})

test('accountOf: an extra ChatGPT account names its own email', () => {
  // The extra routes are the same Codex grant shape, one per account.
  for (const route of ['openai-codex-2', 'openai-codex-3', 'openai-codex-10']) {
    assert.equal(accountOf(route, { access: CODEX_TOKEN }), 'tester@example.invalid')
  }
  assert.equal(
    accountOf('openai-codex-2', { access: fakeCodexToken({ 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }) }),
    'ChatGPT Plus',
  )
  assert.equal(accountOf('openai-codex-2', { access: 'not-a-jwt' }), undefined)
  // Lookalikes that are not an extra account's route stay unknown.
  for (const route of ['openai-codex-two', 'openai-codex-1', 'openai-codex-02', 'openai-codex-']) {
    assert.equal(accountOf(route, { access: CODEX_TOKEN }), undefined, route)
  }
})

test('list names each signed-in route, and an account exists only with its grant', async () => {
  const { bridge, credentials } = setup()
  credentials.records.set('llm-pi-ai/openai-codex', { kind: 'grant', payload: { access: CODEX_TOKEN, refresh: 'r', expires: Date.now() + 3600e3 } })
  const other = fakeCodexToken({ 'https://api.openai.com/profile': { email: 'second@example.com' } })
  credentials.records.set('llm-pi-ai/openai-codex-2', { kind: 'grant', payload: { access: other, refresh: 'r', expires: Date.now() + 3600e3 } })
  // A record that is not an extra account's grant, and one for another owner.
  credentials.records.set('llm-pi-ai/openai-codex-4', { kind: 'api-key', payload: { key: 'sk-x' } })
  credentials.records.set('other/openai-codex-3', { kind: 'grant', payload: { access: CODEX_TOKEN } })

  const { providers } = await bridge.list()
  const byId = Object.fromEntries(providers.map((entry) => [entry.id, entry]))
  assert.equal(byId['openai-codex'].account, 'tester@example.invalid')
  assert.equal(byId['openai-codex-2'].account, 'second@example.com')
  assert.deepEqual(providers.map((entry) => entry.id), ['openai-codex', 'anthropic', 'openai-codex-2', 'openai-codex-4'])
  assert.equal(byId['openai-codex-4'].signedIn, false)
  assert.equal(byId['openai-codex-3'], undefined)
})

test('addAccount takes the lowest free ordinal and skips a sign-in in flight', async () => {
  const { bridge, credentials, authorization, offered } = setup()
  assert.deepEqual(await bridge.addAccount(), { provider: 'openai-codex-2' })
  credentials.records.set('llm-pi-ai/openai-codex-2', { kind: 'grant', payload: { access: CODEX_TOKEN } })
  credentials.records.set('llm-pi-ai/openai-codex-3', { kind: 'grant', payload: { access: CODEX_TOKEN } })
  assert.deepEqual(await bridge.addAccount(), { provider: 'openai-codex-4' })
  // Signing in through 4 reserves it until the attempt ends.
  authorization.register('llm-pi-ai/openai-codex-4', browserLogin({ provider: 'openai-codex', callback: new Promise(() => {}) }).run)
  const { attemptId } = await bridge.begin('openai-codex-4')
  await waitFor(bridge, attemptId, phase('open'))
  assert.deepEqual(await bridge.addAccount(), { provider: 'openai-codex-5' })
  // A cancelled attempt frees its ordinal again.
  bridge.cancel(attemptId)
  await waitFor(bridge, attemptId, phase('cancelled'))
  assert.deepEqual(await bridge.addAccount(), { provider: 'openai-codex-4' })
  // Every route handed out is offered as a sign-in flow by the time it is returned.
  assert.deepEqual(offered, ['openai-codex-2', 'openai-codex-4', 'openai-codex-5', 'openai-codex-4'])
})

test('a sign-in started right after addAccount finds the flow it was offered', async () => {
  const { bridge, credentials, authorization } = setup({
    offerFlow: (route) => authorization.register(`llm-pi-ai/${route}`, browserLogin({ provider: 'openai-codex', callback: new Promise(() => {}) }).run),
  })
  const { provider } = await bridge.addAccount()
  const { attemptId } = await bridge.begin(provider)
  await waitFor(bridge, attemptId, phase('open'))
  bridge.cancel(attemptId)
  await waitFor(bridge, attemptId, phase('cancelled'))
  assert.equal(credentials.records.size, 0)
})

test('addAccount is unavailable when the store cannot list its records', async () => {
  const { bridge, credentials } = setup()
  credentials.listRecords = undefined
  await assert.rejects(() => bridge.addAccount(), /引擎暂时不能登录/)
})

test('dispose withdraws live attempts', async () => {
  const { bridge, authorization } = setup()
  authorization.register('llm-pi-ai/openai-codex', browserLogin({ provider: 'openai-codex', callback: new Promise(() => {}) }).run)
  const { attemptId } = await bridge.begin('openai-codex')
  await waitFor(bridge, attemptId, phase('open'))
  bridge.dispose()
  await waitFor(bridge, attemptId, phase('cancelled'))
})

// ── the plugin shell against a real DSH install ───────────────────────────

const DSH_INSTALL = process.env.DSH_INSTALL ?? join(homedir(), '.dsh-runtime/npm/lib/node_modules/@deepseek-ai/dsh')

test('index.mjs loads the host protocol package and exposes SRC-compatible Remote methods', { skip: !existsSync(join(DSH_INSTALL, 'lib/bin.js')) && `no DSH install at ${DSH_INSTALL}` }, async () => {
  const argv1 = process.argv[1]
  process.argv[1] = join(DSH_INSTALL, 'lib/bin.js') // what the `dsh` launcher runs
  let AppAuth
  try {
    ;({ default: AppAuth } = await import('../../assets/engine/auth/index.mjs'))
  } finally {
    process.argv[1] = argv1
  }
  assert.deepEqual(AppAuth.inject, ['credentials', 'authorization'])
  // The Gateway's source-mode reading of a method's parameter list (dsh-api-gateway `methodParameterNames`).
  const wireNames = (method) => {
    const source = Function.prototype.toString.call(AppAuth.prototype[method])
    const body = source.slice(source.indexOf('(') + 1, source.indexOf(')')).trim()
    return body === '' ? [] : body.split(',').map((part) => part.trim())
  }
  assert.deepEqual(
    Object.fromEntries(['list', 'usage', 'begin', 'poll', 'answer', 'cancel', 'signOut', 'addAccount'].map((m) => [m, wireNames(m)])),
    { list: [], usage: ['provider'], begin: ['provider', 'newAccount'], poll: ['attemptId'], answer: ['attemptId', 'value'], cancel: ['attemptId'], signOut: ['provider'], addAccount: [] },
  )
  // The Gateway calls a Remote method with a service proxy as receiver, and a
  // proxy cannot reach a private field: such a method fails with
  // "Receiver must be an instance of class AppAuth" before its body runs.
  for (const m of Object.keys(wireNames)) {
    assert.equal(/\bthis\.#/.test(Function.prototype.toString.call(AppAuth.prototype[m])), false, `${m} touches a private field`)
  }
  const proxied = new Proxy({ bridge: { addAccount: async () => ({ provider: 'openai-codex-2' }) } }, {})
  assert.deepEqual(await Reflect.apply(AppAuth.prototype.addAccount, proxied, []), { provider: 'openai-codex-2' })
})

test('an extra ChatGPT account is any free ordinal, and its flow offers oauth as method objects', async () => {
  // The seam matches `begin`'s method against `candidate.id`; a bare string
  // array reads as "no method offered" and fails with UNKNOWN_METHOD.
  const { extraCodexFlow, extraCodexOrdinal } = await import('../../assets/engine/auth/codex-slots.mjs')
  assert.equal(extraCodexOrdinal('openai-codex-2'), 2)
  assert.equal(extraCodexOrdinal('openai-codex-10'), 10)
  for (const route of ['openai-codex', 'openai-codex-1', 'openai-codex-02', 'openai-codex-two', 'openai-codex-2x', undefined]) {
    assert.equal(extraCodexOrdinal(route), undefined, String(route))
  }
  const flow = extraCodexFlow('openai-codex-2', () => {})
  assert.equal(flow.key, 'llm-pi-ai/openai-codex-2')
  assert.deepEqual(flow.methods, [{ id: 'oauth', label: 'Sign in with ChatGPT' }])
  assert.ok(flow.methods.some((candidate) => candidate.id === 'oauth'))
})

test('pi-ai prompts are restated in the seam vocabulary', async () => {
  // pi-ai says `type`; the seam and the app say `kind`. A raw pi-ai select
  // reads as "not a select" and the login-method question becomes a paste box.
  const { restatePrompt } = await import('../../assets/engine/auth/codex-slots.mjs')
  const select = restatePrompt({ type: 'select', message: 'pick', options: [{ id: 'browser', label: 'Browser' }] })
  assert.deepEqual(select, { kind: 'select', message: 'pick', options: [{ id: 'browser', label: 'Browser' }] })
  assert.deepEqual(restatePrompt({ type: 'secret', message: 'code', placeholder: 'paste' }), { kind: 'secret', message: 'code', placeholder: 'paste' })
  assert.deepEqual(restatePrompt({ type: 'text', message: 'url' }), { kind: 'text', message: 'url' })
})

test('extra ChatGPT slots are separate accounts with separate routes', async () => {
  const { bridge, credentials, authorization, settings, logs } = setup()
  // What the plugin registers for each account: the same login, its own key.
  authorization.register('llm-pi-ai/openai-codex-2', async (session) => {
    await session.commit({ kind: 'grant', payload: { type: 'oauth', access: CODEX_TOKEN } })
  })
  const { attemptId } = await bridge.begin('openai-codex-2')
  await waitFor(bridge, attemptId, (step) => step.phase === 'done')
  assert.deepEqual(authorization.requests.at(-1), { key: 'llm-pi-ai/openai-codex-2', method: 'oauth' })
  assert.equal(credentials.records.has('llm-pi-ai/openai-codex'), false)
  // An account is served by the plugin's own provider; no settings route is declared.
  assert.equal(settings.user?.providers?.['openai-codex-2'], undefined)
  const { providers } = await bridge.list()
  assert.ok(providers.some((entry) => entry.id === 'openai-codex-2' && entry.signedIn), logs.join('\n'))
  await bridge.signOut('openai-codex-2')
  assert.equal(credentials.records.has('llm-pi-ai/openai-codex-2'), false)
  assert.equal(settings.user?.providers?.['openai-codex-2'], undefined)
  // Signed out, the account is gone: the ordinal is free for the next one.
  assert.deepEqual(await bridge.addAccount(), { provider: 'openai-codex-2' })
})

test('signing an extra account out takes the overrides set for it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-overrides-'))
  const overridesFile = join(dir, 'model-overrides.json')
  const { bridge, authorization } = setup({ overridesFile })
  authorization.register('llm-pi-ai/openai-codex-2', async (session) => {
    await session.commit({ kind: 'grant', payload: { type: 'oauth', access: CODEX_TOKEN } })
  })
  const { attemptId } = await bridge.begin('openai-codex-2')
  await waitFor(bridge, attemptId, (step) => step.phase === 'done')
  await bridge.setModelOverride('openai-codex-2', 'gpt-6.3-astra', { contextWindow: 400000 })
  await bridge.setModelOverride('openai-codex-3', 'gpt-6.3-astra', { contextWindow: 200000 })

  await bridge.signOut('openai-codex-2')
  // Another account's settings stay; a later account on ordinal 2 starts clean.
  assert.deepEqual(JSON.parse(await readFile(overridesFile, 'utf8')), {
    'openai-codex-3': { 'gpt-6.3-astra': { contextWindow: 200000 } },
  })
})

test('model overrides for a bridge route round-trip through one file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-overrides-'))
  const overridesFile = join(dir, 'model-overrides.json')
  const { bridge } = setup({ overridesFile })

  assert.deepEqual(await bridge.modelOverrides('openai-codex-2'), { provider: 'openai-codex-2', overrides: {} })

  await bridge.setModelOverride('openai-codex-2', 'gpt-6.3-astra', { contextWindow: 400000 })
  const written = JSON.parse(await readFile(overridesFile, 'utf8'))
  assert.deepEqual(written, { 'openai-codex-2': { 'gpt-6.3-astra': { contextWindow: 400000 } } })

  // A second bridge over the same file sees the edit, so it survives a restart.
  const { bridge: restarted } = setup({ overridesFile })
  assert.deepEqual((await restarted.modelOverrides('openai-codex-2')).overrides, {
    'gpt-6.3-astra': { contextWindow: 400000 },
  })

  await bridge.clearModelOverride('openai-codex-2', 'gpt-6.3-astra')
  assert.deepEqual(await bridge.modelOverrides('openai-codex-2'), { provider: 'openai-codex-2', overrides: {} })
  assert.deepEqual(JSON.parse(await readFile(overridesFile, 'utf8')), {})
})

test('a model override rejects values that are not a size', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-overrides-'))
  const { bridge } = setup({ overridesFile: join(dir, 'model-overrides.json') })
  await assert.rejects(() => bridge.setModelOverride('openai-codex-2', 'gpt-6.3-astra', { contextWindow: 0 }), /这个值/)
  await assert.rejects(() => bridge.setModelOverride('openai-codex-2', 'gpt-6.3-astra', { contextWindow: '400k' }), /这个值/)
  await assert.rejects(() => bridge.setModelOverride('nope', 'gpt-6.3-astra', { contextWindow: 100 }), /不支持这个登录方式/)
})
