// SPDX-License-Identifier: MIT
//
// Extra ChatGPT accounts on the Codex route.
//
// An added account is a main account of its own. Its route gets a second
// instance of the very class the main route uses, configured with the main
// route's resolved profile, so protocol, OAuth refresh, retry policy and header
// hooks are the stock ones; what belongs to the account is its route id, the
// credential record pi-ai reads and refreshes for that route, and its own
// model settings.

/** The catalog route whose adapter and resolved profile every account is served by. */
const MAIN_ROUTE = 'openai-codex'

/**
 * One account's resolved profile: the main route's, re-addressed to the
 * account's route, over the account's own pi provider and model overrides.
 */
function accountProfile(main, route, displayName, account, overrides) {
  if (main === undefined) {
    throw new Error(`the ${MAIN_ROUTE} route has no resolved profile to serve an extra account with`)
  }
  return {
    ...main,
    provider: route,
    displayName,
    // Main's model errors are about main's settings; the account has its own.
    modelErrors: new Map(),
    piProvider: {
      ...account,
      id: route,
      name: displayName,
      getModels: () => account.getModels().map((model) => ({ ...model, provider: route, ...overrides[model.id] })),
    },
  }
}

/**
 * Registers one extra account's route on the stock adapter.
 *
 * The llm service keeps its registry private and the adapter its options, and no
 * public seam hands a second route to an installed catalog provider, so both are
 * read here. The pinned engine is what this ships with: a layout change fails
 * the registration loudly instead of serving the account through other code.
 */
export function registerCodexSlotProvider({ llm, provider, displayName, models, overrides }) {
  const main = llm.adapters?.get?.(MAIN_ROUTE)?.adapter
  const config = main?.config
  if (typeof config?.profiles !== 'function') {
    throw new Error(`the ${MAIN_ROUTE} adapter is not registered on the llm service`)
  }
  // The main route's profile is re-resolved when its settings change; the stock
  // plugin memoizes that resolution, so its identity says when a new one exists.
  // The account's overrides are a new value with every edit the app writes.
  let lastMain
  let lastOverrides
  let lastProfiles
  const profiles = () => {
    const mainProfile = config.profiles().get(MAIN_ROUTE)
    const applied = overrides()
    if (mainProfile !== lastMain || applied !== lastOverrides || lastProfiles === undefined) {
      lastMain = mainProfile
      lastOverrides = applied
      lastProfiles = new Map([[provider, accountProfile(mainProfile, provider, displayName, models, applied)]])
    }
    return lastProfiles
  }
  // Resolved now, so a main route that serves nothing fails the registration
  // instead of every later model listing.
  profiles()
  const handle = llm.registerAdapter([provider], new main.constructor({ ...config, profiles }))
  // registerAdapter hands back a callable handle, not an object.
  return { dispose: () => handle() }
}
