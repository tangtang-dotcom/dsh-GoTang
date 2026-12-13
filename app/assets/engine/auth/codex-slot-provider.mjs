// SPDX-License-Identifier: MIT
//
// Extra ChatGPT accounts on the Codex route.
//
// Every account runs on the stock `llm-pi-ai` adapter. An extra account's route
// gets a second instance of the very class the main route uses, configured with
// the main route's resolved profile: only the route id — and with it the
// credential record pi-ai reads and refreshes — differs, so protocol, OAuth
// refresh, retry policy, model catalog and header hooks are the stock ones for
// every account.

/** The catalog route every extra account's profile is derived from. */
const MAIN_ROUTE = 'openai-codex'

/** The main route's resolved profile, renamed onto one extra account's route. */
function accountProfile(main, route, displayName) {
  if (main?.piProvider === undefined) {
    throw new Error(`the ${MAIN_ROUTE} route resolves no provider to serve an extra account with`)
  }
  const models = main.piProvider.getModels().map((model) => ({ ...model, provider: route }))
  return {
    ...main,
    provider: route,
    displayName,
    piProvider: { ...main.piProvider, id: route, name: displayName, getModels: () => models },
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
export function registerCodexSlotProvider({ llm, provider, displayName }) {
  const main = llm.adapters?.get?.(MAIN_ROUTE)?.adapter
  const config = main?.config
  if (typeof config?.profiles !== 'function') {
    throw new Error(`the ${MAIN_ROUTE} adapter is not registered on the llm service`)
  }
  // The main route's profile is re-resolved when its settings change; the stock
  // plugin memoizes that resolution, so its identity says when a new one exists.
  let lastMain
  let lastProfiles
  const profiles = () => {
    const mainProfile = config.profiles().get(MAIN_ROUTE)
    if (mainProfile !== lastMain || lastProfiles === undefined) {
      lastMain = mainProfile
      lastProfiles = new Map([[provider, accountProfile(mainProfile, provider, displayName)]])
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
