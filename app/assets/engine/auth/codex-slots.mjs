// SPDX-License-Identifier: MIT
//
// Extra ChatGPT accounts on the pi-ai route. pi-ai registers a login flow only
// for `llm-pi-ai/openai-codex`, so the bridge registers a sibling flow per slot
// and drives pi-ai's own Codex login against a slot-scoped credential store.

/** Route ids of the extra slots, in slot order. */
export const EXTRA_CODEX_ROUTES = Object.freeze(['openai-codex-2', 'openai-codex-3', 'openai-codex-4'])

/**
 * One extra slot's flow descriptor. `methods` holds `{id, label}` objects, not
 * bare ids: the seam matches `begin`'s method against `candidate.id`, so a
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
