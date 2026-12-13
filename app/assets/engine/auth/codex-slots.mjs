// SPDX-License-Identifier: MIT
//
// Extra ChatGPT accounts on the pi-ai route. pi-ai registers a login flow only
// for `llm-pi-ai/openai-codex`, so the bridge registers a sibling flow per
// account and drives pi-ai's own Codex login against an account-scoped
// credential store.
//
// There is no fixed list of accounts: one added through `appAuth/addAccount`
// gets the lowest free ordinal (`openai-codex-2`, `openai-codex-3`, …) and
// exists exactly as long as its grant does.

const EXTRA_ROUTE = /^openai-codex-([2-9]|[1-9]\d{1,6})$/

/**
 * The ordinal of an extra account's route (`openai-codex-2` → 2); `undefined`
 * for the main route and for anything that is not a ChatGPT route.
 */
export const extraCodexOrdinal = (route) => {
  const match = typeof route === 'string' ? EXTRA_ROUTE.exec(route) : null
  return match === null ? undefined : Number(match[1])
}

/** The route id of the extra account with ordinal [n]. */
export const extraCodexRoute = (n) => `openai-codex-${n}`

/**
 * One extra account's flow descriptor. `methods` holds `{id, label}` objects,
 * not bare ids: the seam matches `begin`'s method against `candidate.id`, so a
 * string array reads as "no method offered" and fails with UNKNOWN_METHOD.
 *
 * @param route - provider id, e.g. 'openai-codex-2'.
 * @param run - the flow body handed a session by the seam.
 */
export const extraCodexFlow = (route, run) => ({
  key: `llm-pi-ai/${route}`,
  label: `ChatGPT (${route.slice('openai-codex-'.length)})`,
  methods: [{ id: 'oauth', label: 'Sign in with ChatGPT' }],
  run,
})

/**
 * Restates one pi-ai prompt in the seam's vocabulary.
 *
 * pi-ai says `type`; the seam and the app say `kind`. Handing a raw pi-ai
 * prompt to the app silently reads as "not a select" and turns the login-method
 * question into a paste box, so the route never gets past it.
 *
 * @param prompt - what pi-ai asked.
 */
export const restatePrompt = (prompt) => {
  const signal = prompt.signal === undefined ? {} : { signal: prompt.signal }
  switch (prompt.type) {
    case 'select':
      return { ...signal, kind: 'select', message: prompt.message, options: prompt.options }
    case 'secret':
      return { ...signal, kind: 'secret', message: prompt.message, ...(prompt.placeholder === undefined ? {} : { placeholder: prompt.placeholder }) }
    default:
      return { ...signal, kind: 'text', message: prompt.message, ...(prompt.placeholder === undefined ? {} : { placeholder: prompt.placeholder }) }
  }
}
