// SPDX-License-Identifier: MIT
//
// dsh-app auth bridge: DSH plugin that exposes subscription sign-in (ChatGPT,
// Claude) to the app as the `appAuth` Remote service:
//
//   appAuth/list                  → {providers: [{id, signedIn, account?}]}
//   appAuth/usage {provider}      → {provider, status, windows, plan?}
//   appAuth/begin  {provider, newAccount?} → {attemptId}
//   appAuth/poll   {attemptId}    → {phase, url?, userCode?, message?, placeholder?, error?}
//   appAuth/answer {attemptId, value} → {}
//   appAuth/cancel {attemptId}    → {}
//   appAuth/signOut {provider}    → {}
//   appAuth/addAccount            → {provider}
//
// The app writes this directory into the guest (/opt/dsh-app/auth/) at every
// engine start and mounts it with an extra `--patch` overlay that inserts this
// file by absolute path; the logic lives in bridge.mjs.
//
// Wiring notes (DSH 0.2.1-rc.2):
// - The Gateway serves a service without a generated Typert descriptor through
//   its source-mode fallback: it finds the `typertRemote` binding of a
//   TypertRemoteService, reads the methods marked with `Remote`, and takes the
//   wire argument names from the method signatures. So the methods below take
//   plain identifier parameters whose names are the wire names.
// - Node has no decorator syntax, so `Remote` is applied the way compiled
//   decorators apply it: once per method, with its initializer run in the
//   constructor.
// - This file lives outside DSH's install and profiles, so bare imports would
//   not resolve; the host's own copy of the protocol package is loaded from the
//   running DSH install instead (same file, same module instance).

import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { AuthBridge } from './bridge.mjs'
import { extraCodexFlow, extraCodexOrdinal, restatePrompt } from './codex-slots.mjs'

/** Where the dsh-app rootfs installs DSH (the `dsh` shim runs this file). */
const GUEST_DSH_BIN = '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'

/** Imports a package from the running DSH install. */
async function hostImport(specifier) {
  const anchors = [process.argv[1], GUEST_DSH_BIN].filter((anchor) => typeof anchor === 'string' && anchor.length > 0)
  const failures = []
  for (const anchor of anchors) {
    try {
      return await import(pathToFileURL(createRequire(anchor).resolve(specifier)).href)
    } catch (error) {
      failures.push(`${anchor}: ${error?.message ?? error}`)
    }
  }
  try {
    return await import(specifier)
  } catch (error) {
    failures.push(`bare: ${error?.message ?? error}`)
  }
  throw new Error(`dsh-app auth: cannot load ${specifier} from the DSH install (${failures.join('; ')})`)
}

/**
 * Imports a file from the pi-ai package next to the running DSH install.
 *
 * pi-ai's `exports` map declares `./models` and `./providers/*` with an
 * `import` condition only, so `require.resolve` answers
 * ERR_PACKAGE_PATH_NOT_EXPORTED even though a plain `import` would succeed.
 * The dir is found on disk instead and the built file is loaded by path.
 */
async function piAiImport(relative) {
  const anchors = [process.argv[1], GUEST_DSH_BIN].filter((anchor) => typeof anchor === 'string' && anchor.length > 0)
  for (const anchor of anchors) {
    let dir = dirname(resolve(anchor))
    for (;;) {
      const manifest = join(dir, 'node_modules', '@earendil-works', 'pi-ai', 'package.json')
      if (existsSync(manifest)) return import(pathToFileURL(join(dirname(manifest), 'dist', relative)).href)
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  throw new Error(`dsh-app auth: cannot find @earendil-works/pi-ai next to the DSH install (needed dist/${relative})`)
}

const { TypertRemoteService, Remote, RemoteError } = await hostImport('@deepseek-ai/dsh-typert-protocol')

/**
 * Extra ChatGPT accounts (`openai-codex-2`, `openai-codex-3`, …): each one has
 * its own credential record, route and model group, and exists for as long as
 * its grant does. `openai-codex` keeps the original name, so an account signed
 * in before extra accounts existed is read unchanged.
 */
/** pi-ai's Codex login, redirected at an account's own credential record. */
const CODEX_ROUTE = 'openai-codex'

/**
 * A pi-ai `CredentialStore` over one harness record: every read, write and
 * delete it performs lands on [key], whatever provider id pi-ai passes.
 */
function slotCredentialStore(credentials, key) {
  const payloadOf = (record) => (record?.kind === 'grant' ? record.payload : undefined)
  return {
    async read() {
      return payloadOf(await credentials.readRecord(key))
    },
    async list() {
      const payload = payloadOf(await credentials.readRecord(key))
      return payload === undefined ? [] : [{ providerId: CODEX_ROUTE, type: payload.type ?? 'oauth' }]
    },
    modify(_providerId, mutate) {
      return credentials.modifyRecord(key, async (current) => {
        const next = await mutate(payloadOf(current))
        return next === undefined ? undefined : { kind: 'grant', payload: next }
      })
    },
    async delete() {
      await credentials.deleteRecord(key)
    },
  }
}

/**
 * A pi-ai model collection for one extra slot: the Codex provider cloned onto
 * the slot's own route id and credential record, so listing models and running
 * a request (including token refresh) stay pi-ai's own code paths.
 */
async function codexSlotModels(credentials, route, displayName, key) {
  const [
    { createModels, createProvider }, { openAICodexResponsesApi }, { OPENAI_CODEX_MODELS },
    { lazyOAuth }, { loadOpenAICodexOAuth },
  ] = await Promise.all([
    piAiImport('models.js'),
    piAiImport('api/openai-codex-responses.lazy.js'),
    piAiImport('providers/openai-codex.models.js'),
    piAiImport('auth/helpers.js'),
    piAiImport('auth/oauth/load.js'),
  ])
  const models = createModels({ credentials: slotCredentialStore(credentials, key) })
  models.setProvider(createProvider({
    id: route,
    name: displayName,
    baseUrl: 'https://chatgpt.com/backend-api',
    auth: { oauth: lazyOAuth({ name: 'OpenAI (ChatGPT Plus/Pro)', isSubscription: true, load: loadOpenAICodexOAuth }) },
    models: Object.values(OPENAI_CODEX_MODELS).map((model) => ({ ...model, provider: route })),
    api: openAICodexResponsesApi(),
  }))
  return models
}

/** pi-ai login events, in the vocabulary the bridge's attempt state machine reads. */
function relayLogin(event, session) {
  switch (event?.type) {
    case 'info':
      session.notify({ message: event.message, ...(event.links?.[0]?.url ? { url: event.links[0].url } : {}) })
      return
    case 'auth_url':
      session.notify({ message: event.instructions ?? 'Open this page to continue signing in.', url: event.url })
      return
    case 'device_code':
      session.notify({
        message: 'Enter this code on the verification page to finish signing in.',
        url: event.verificationUri,
        code: event.userCode,
      })
      return
    case 'progress':
      session.notify({ message: event.message })
      return
    default:
      session.notify({ message: 'Signing in…' })
  }
}

/**
 * Runs pi-ai's ChatGPT login for one extra slot. The library keys its flows by
 * provider id, so an id of its own would have no login; this drives the same
 * login with a credential store that writes to the slot's record instead.
 */
async function loginCodexSlot(owner, session, key) {
  const credentials = owner.get('credentials')
  if (credentials === undefined) throw new Error('credentials service is absent')
  const [{ createModels }, { openaiCodexProvider }] = await Promise.all([
    piAiImport('models.js'),
    piAiImport('providers/openai-codex.js'),
  ])
  const models = createModels({ credentials: slotCredentialStore(credentials, key) })
  models.setProvider(openaiCodexProvider())
  await models.login(CODEX_ROUTE, 'oauth', {
    signal: session.signal,
    notify: (event) => relayLogin(event, session),
    prompt: (prompt) => session.prompt(restatePrompt(prompt)),
  })
}

const SIWC_SLOTS = Object.freeze([
  { provider: 'openai-siwc', slot: 0, displayName: 'ChatGPT 官方订阅' },
  { provider: 'openai-siwc-2', slot: 1, displayName: 'ChatGPT 官方订阅 2' },
])


/** The Remote methods, by implementation name (= wire method name). */
const REMOTE_METHODS = [
  'list',
  'usage',
  'begin',
  'poll',
  'answer',
  'cancel',
  'signOut',
  'addAccount',
  'modelOverrides',
  'setModelOverride',
  'clearModelOverride',
]
const markRemoteMethods = []

export default class AppAuth extends TypertRemoteService {
  // credentials: grants are read and deleted here. authorization: the flows
  // llm-pi-ai registers. settings is optional and looked up per call.
  static inject = ['credentials', 'authorization']
  #siwc
  #authorization
  #codexSlots = new Map()
  #ensureChannels

  /** @param ctx - plugin context. */
  constructor(ctx) {
    super(ctx, 'appAuth')
    for (const mark of markRemoteMethods) mark.call(this)
    this.bridge = new AuthBridge({
      get: (name) => ctx.get(name), RemoteError, siwc: () => this.#siwc, codex: () => this.#ensureChannels?.(),
      offerFlow: (route) => this.#offerCodexFlow(route),
    })
    ctx.effect(() => () => this.bridge.dispose(), 'appAuth: sign-in attempts')
    // The same authorization writers survive replacement of the LLM owner.
    const oauthReady = new Map()
    const openOAuth = async (slot) => {
      const { openSiwcStore } = await import('./siwc/store.mjs')
      const storage = await openSiwcStore(slot)
      if (!storage) return null
      const { createSiwcOAuth } = await import('./siwc/oauth.mjs')
      return createSiwcOAuth({
        ...storage, fetch: globalThis.fetch,
        onGrantLost: () => this.#siwc?.[SIWC_SLOTS[slot]?.provider]?.invalidate({ stopRequests: false }),
      })
    }
    ctx.inject(['authorization'], (owner) => {
      this.#authorization = owner
      owner.effect(() => () => {
        if (this.#authorization === owner) this.#authorization = undefined
      }, 'appAuth: authorization owner')
      // Accounts that existed before this owner are signed in again through it.
      void this.bridge.extraRoutes().then((routes) => {
        for (const route of routes) this.#offerCodexFlow(route)
      })
    })
    // One owner for every adapter registration. Registration is idempotent and
    // per channel: an already registered channel stays registered, because a
    // missing adapter is what the client sees as NO_ADAPTER, and an empty model
    // list is what a sign-in or sign-out rewrite used to leave behind.
    ctx.inject(['llm', 'credentials'], async (owner) => {
      let active = true
      const siwcSlots = new Map()
      const codexSlots = new Map()
      let pending

      const publishSiwc = () => {
        this.#siwc = siwcSlots.size === 0
          ? undefined
          : Object.fromEntries(
              [...siwcSlots].map(([provider, entry]) => [
                provider,
                { oauth: entry.oauth, invalidate: entry.registration.invalidate, displayName: entry.displayName },
              ]),
            )
      }

      /** Registers every channel that has a grant and is not registered yet. */
      const ensure = async () => {
        for (const slot of SIWC_SLOTS) {
          if (!active) return
          if (siwcSlots.has(slot.provider)) continue
          try {
            const oauth = await (oauthReady.get(slot.slot) ?? oauthReady.set(slot.slot, openOAuth(slot.slot)).get(slot.slot))
            if (!oauth || !active) continue
            const { registerSiwcProvider } = await import('./siwc/provider.mjs')
            if (!active) return
            const registration = registerSiwcProvider({
              llm: owner.llm,
              oauth,
              provider: slot.provider,
              getAttachments: () => owner.get('attachments'),
            })
            siwcSlots.set(slot.provider, { oauth, registration, displayName: slot.displayName })
          } catch (error) {
            console.error(`[dsh-app OpenAI channels] ${slot.provider} registration failed: ${error?.message ?? error}`)
          }
        }
        publishSiwc()

        // Extra ChatGPT accounts: each serves its own route, because a
        // settings-declared route has no models and cannot speak the Codex
        // protocol. An account without a grant adds no provider to the model picker.
        try {
          const credentials = owner.get('credentials')
          if (credentials === undefined) {
            console.error('[dsh-app ChatGPT accounts] credentials service is not reachable')
            return
          }
          const routes = await this.bridge.extraRoutes()
          if (!active) return
          // An account is gone once its grant is: the route leaves the picker.
          for (const [route, registration] of codexSlots) {
            if (routes.includes(route)) continue
            registration.dispose()
            codexSlots.delete(route)
          }
          for (const route of routes) {
            if (!active) return
            this.#offerCodexFlow(route)
            if (codexSlots.has(route)) continue
            const key = `llm-pi-ai/${route}`
            const record = await credentials.readRecord(key)
            if (record?.kind !== 'grant' || record.payload === undefined) continue
            const displayName = `ChatGPT ${extraCodexOrdinal(route)}`
            const models = await codexSlotModels(credentials, route, displayName, key)
            if (!active) return
            const { registerCodexSlotProvider } = await import('./codex-slot-provider.mjs')
            if (!active) return
            codexSlots.set(route, registerCodexSlotProvider({
              llm: owner.llm,
              provider: route,
              displayName,
              models,
              overrides: async () => (await this.bridge.modelOverrides(route)).overrides,
            }))
          }
        } catch (error) {
          if (active) console.error(`[dsh-app ChatGPT accounts] initialization failed: ${error?.message ?? error}`)
        }
      }

      // Credential writes arrive in bursts (a sign-in commits, a token refresh
      // rotates, a sign-out deletes): coalesce them into one pass.
      const requestEnsure = () => {
        if (!active) return
        clearTimeout(pending)
        pending = setTimeout(() => {
          pending = undefined
          if (active) void ensure()
        }, 250)
        pending.unref?.()
      }
      this.#ensureChannels = ensure

      await ensure()
      // A grant can also appear while the bridge is not the writer (a
      // credential reload, another client), so follow the records themselves.
      const stopWatching = owner.on('credentials/record-updated', (key) => {
        if (typeof key !== 'string') return
        if (key.startsWith('llm-pi-ai/openai-codex') || key.startsWith('openai-siwc')) requestEnsure()
      })
      owner.effect(() => () => {
        active = false
        clearTimeout(pending)
        this.#ensureChannels = undefined
        this.#siwc = undefined
        this.bridge.withdrawOpenAiAttempt()
        for (const entry of siwcSlots.values()) entry.registration.dispose()
        siwcSlots.clear()
        for (const registration of codexSlots.values()) registration.dispose()
        codexSlots.clear()
        stopWatching()
      }, 'appAuth: OpenAI channels')
    })
  }

  /**
   * Offers one extra account's sign-in flow on the current authorization
   * owner. The seam takes one flow per key and rejects a second one, so the
   * owner's own registry says whether this one is already offered.
   */
  #offerCodexFlow(route) {
    const owner = this.#authorization
    const key = `llm-pi-ai/${route}`
    if (owner === undefined || owner.authorization.describe(key) !== undefined) return
    owner.authorization.registerFlow(extraCodexFlow(route, (session) => loginCodexSlot(owner, session, key)))
  }

  list() {
    return this.bridge.list()
  }

  usage(provider) {
    return this.bridge.usage(provider)
  }

  begin(provider, newAccount) {
    return this.bridge.begin(provider, newAccount)
  }

  poll(attemptId) {
    return this.bridge.poll(attemptId)
  }

  answer(attemptId, value) {
    return this.bridge.answer(attemptId, value)
  }

  cancel(attemptId) {
    return this.bridge.cancel(attemptId)
  }

  signOut(provider) {
    return this.bridge.signOut(provider)
  }

  /**
   * A route for one more ChatGPT account, with its sign-in flow offered. The
   * gateway calls a Remote method with a service proxy as receiver, and a
   * proxy cannot reach a private field, so this method touches none of them.
   */
  addAccount() {
    return this.bridge.addAccount()
  }

  modelOverrides(provider) {
    return this.bridge.modelOverrides(provider)
  }

  setModelOverride(provider, model, override) {
    return this.bridge.setModelOverride(provider, model, override)
  }

  clearModelOverride(provider, model) {
    return this.bridge.clearModelOverride(provider, model)
  }
}

for (const name of REMOTE_METHODS) {
  Remote(AppAuth.prototype[name], {
    kind: 'method',
    name,
    static: false,
    private: false,
    addInitializer: (initializer) => markRemoteMethods.push(initializer),
  })
}
