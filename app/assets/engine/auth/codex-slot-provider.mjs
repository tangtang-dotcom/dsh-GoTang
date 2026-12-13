// SPDX-License-Identifier: MIT
//
// Extra ChatGPT accounts on the Codex route.
//
// `llm-pi-ai` only knows the routes its installed pi-ai catalog describes
// (`openai-codex` and friends), so a second account cannot be declared as a
// settings profile: such a route has no models, and the Codex protocol
// (OAuth, websocket transport, account headers) is not one of the wire
// protocols a declared profile may name. This provider therefore serves the
// slot itself: pi-ai runs the request (so auth, refresh and the Codex protocol
// stay pi-ai's business) with a credential store scoped to the slot's record.

import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// The guest directory has no node_modules, so the adapter class comes from the
// running engine's own install — the same anchor siwc/provider.mjs uses.
const hostRequire = createRequire(resolve(process.argv[1] ?? '/opt/dsh/package.json'))
const { LlmAdapter, LlmError, resolveRetryPolicy } = await import(
  pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-llm')).href
)

const API = 'openai-codex-responses'

function argumentsObject(raw) {
  try {
    const value = JSON.parse(raw)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {
    // Arguments may contain secrets.
  }
  throw new LlmError('A local function call has invalid JSON arguments.', 'INVALID_REQUEST')
}

function reasoningProfile(model) {
  const map = model.thinkingLevelMap
  if (!map || typeof map !== 'object') return undefined
  const efforts = Object.entries(map)
    .filter(([, wire]) => wire !== null && wire !== undefined)
    .map(([id]) => ({ id, name: id }))
  if (efforts.length === 0) return undefined
  const defaultEffort = efforts.some((effort) => effort.id === 'medium') ? 'medium' : undefined
  return { efforts, ...(defaultEffort ? { defaultEffort } : {}) }
}

function dshModel(provider, model, override) {
  if (!model) return undefined
  const reasoning = reasoningProfile(model)
  const contextWindow = override?.contextWindow ?? model.contextWindow
  return {
    provider,
    id: model.id,
    name: model.name ?? model.id,
    inputModalities: [...model.input],
    ...(reasoning ? { reasoning } : {}),
    ...(Number.isSafeInteger(contextWindow) && contextWindow > 0
      ? { context: { contextWindow } }
      : {}),
  }
}

/**
 * Converts a projected DSH transcript into pi-ai's message shape. Only the
 * fields pi-ai's own conversion reads are copied; images that the model cannot
 * take become the same text stand-in `llm-pi-ai` uses.
 */
async function transcript(messages, model) {
  const transcript = []
  for (const { role, content, source, toolCallId, isError } of messages) {
    const blocks = []
    for (const block of content) {
      switch (block.type) {
        case 'text':
          blocks.push({ type: 'text', text: block.text })
          break
        case 'image':
          blocks.push(model.input.includes('image')
            ? { type: 'text', text: '[image omitted]' }
            : { type: 'text', text: '[image omitted]' })
          break
        case 'tool-call':
          blocks.push({ type: 'toolCall', id: block.id, name: block.name, arguments: argumentsObject(block.arguments) })
          break
        case 'reasoning':
          blocks.push({ type: 'thinking', thinking: block.text ?? '' })
          break
        case 'tool-addition':
        case 'tool-removal':
          break
        default:
          throw new LlmError('Unsupported ChatGPT message content.', 'INVALID_REQUEST')
      }
    }
    if (role === 'assistant') {
      transcript.push({
        role, content: blocks, provider: source?.provider, model: source?.model, api: API, stopReason: 'stop',
      })
    } else if (role === 'tool') {
      transcript.push({ role: 'toolResult', content: blocks, toolCallId, isError })
    } else {
      transcript.push({ role: role === 'developer' ? 'system' : role, content: blocks })
    }
  }
  return transcript
}

/** Maps pi-ai's auth failure onto the code the app already offers to sign in again for. */
function signInError(error) {
  return new LlmError('ChatGPT sign-in for this account is required.', 'SIWC_SIGN_IN_REQUIRED')
}

export function registerCodexSlotProvider({ llm, provider, displayName, models, overrides = async () => ({}) }) {
  const retryPolicy = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, provider)

  class CodexSlotAdapter extends LlmAdapter {
    providerInfo() { return { id: provider, name: displayName } }
    providerRetryPolicy() { return retryPolicy }

    async listModels(_provider, signal) {
      signal?.throwIfAborted()
      const applied = await overrides()
      return models.getModels(provider).map((model) => dshModel(provider, model, applied[model.id])).filter(Boolean)
    }

    async resolveModel(_provider, id, signal) {
      signal?.throwIfAborted()
      const applied = await overrides()
      return dshModel(provider, models.getModel(provider, id), applied[id]) ?? { provider, id, name: id, inputModalities: ['text'] }
    }

    async prepareCall(_provider, id, signal) {
      signal?.throwIfAborted()
      const model = models.getModel(provider, id)
      if (!model) throw new LlmError(`ChatGPT model "${id}" is unknown to this account's route.`, 'INVALID_REQUEST')
      return { model: dshModel(provider, model), stream: (options) => this.#stream(model, options) }
    }

    stream(options) {
      const model = models.getModel(provider, options.model)
      if (!model) throw new LlmError(`ChatGPT model "${options.model}" is unknown to this account's route.`, 'INVALID_REQUEST')
      return this.#stream(model, options)
    }

    async *#stream(piModel, options) {
      const signal = options.signal ?? new AbortController().signal
      const context = {
        ...(options.system === undefined ? {} : { systemPrompt: options.system }),
        messages: await transcript(options.messages, piModel),
        ...(options.tools?.length ? { tools: options.tools } : {}),
      }
      const events = models.stream(piModel, context, {
        ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
        signal,
      })
      const tools = []
      let message
      try {
        for await (const event of events) {
          signal.throwIfAborted()
          const index = event.contentIndex
          switch (event.type) {
            case 'text_start': yield { type: 'block-start', index, blockType: 'text' }; break
            case 'text_delta': yield { type: 'text-delta', index, text: event.delta }; break
            case 'text_end': yield { type: 'block-end', index, block: { type: 'text', text: event.content } }; break
            case 'thinking_start': yield { type: 'block-start', index, blockType: 'reasoning' }; break
            case 'thinking_delta': yield { type: 'reasoning-delta', index, text: event.delta }; break
            case 'thinking_end': yield { type: 'block-end', index, block: { type: 'reasoning', text: event.content } }; break
            case 'toolcall_start': yield { type: 'block-start', index, blockType: 'tool-call' }; break
            case 'toolcall_delta': {
              const { id, name } = event.partial.content[index]
              yield { type: 'tool-call-delta', index, id: id.split('|')[0], name, argumentsDelta: event.delta }
              break
            }
            case 'toolcall_end': {
              const { id, name, arguments: args, argumentsError } = event.toolCall
              const callId = id.split('|')[0]
              if (argumentsError || !callId || !name) throw new LlmError('Invalid ChatGPT function call.', 'MALFORMED_RESPONSE')
              tools.push({ type: 'block-end', index, block: { type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) } })
              break
            }
            case 'done': message = event.message; break
            case 'error': {
              const failed = event.error
              if (failed?.stopReason === 'aborted' || signal.aborted) throw new LlmError('ChatGPT request cancelled.', 'ABORTED')
              if (/401|unauthor|sign ?in|token/i.test(failed?.errorMessage ?? '')) throw signInError()
              throw new LlmError('ChatGPT request could not be completed.', 'TRANSPORT')
            }
            default: break
          }
        }
      } catch (error) {
        if (signal.aborted) throw new LlmError('ChatGPT request cancelled.', 'ABORTED')
        if (error instanceof LlmError) throw error
        throw new LlmError('ChatGPT request could not be completed.', 'TRANSPORT')
      }
      if (!message) throw new LlmError('ChatGPT completed without any output.', 'EMPTY_RESPONSE')
      for (const tool of tools) yield tool
      const usage = message.usage ?? {}
      yield {
        type: 'usage',
        usage: {
          inputTokens: usage.input ?? 0,
          outputTokens: usage.output ?? 0,
          totalTokens: usage.totalTokens ?? 0,
          ...(usage.cacheRead ? { cacheReadTokens: usage.cacheRead } : {}),
          ...(usage.cacheWrite ? { cacheWriteTokens: usage.cacheWrite } : {}),
          ...(usage.reasoning ? { reasoningTokens: usage.reasoning } : {}),
        },
      }
      yield { type: 'finish', reason: { kind: tools.length ? 'tool-calls' : 'stop' } }
    }
  }

  const handle = llm.registerAdapter([provider], new CodexSlotAdapter())
  // registerAdapter hands back a callable handle, not an object: normalise it so
  // every registration this plugin stores can be torn down the same way.
  return { dispose: () => handle() }
}
