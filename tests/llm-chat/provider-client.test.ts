import assert from 'node:assert/strict'
import { getBundledConfig } from '../../src/llm-chat.bkext/app/config'
import { streamCompletion } from '../../src/llm-chat.bkext/app/providers/anthropic'
import { test } from './test-harness'

test('streamCompletion posts the resolved provider request to the proxy', async () => {
  const originalFetch = globalThis.fetch
  const requests: Array<{ url: string; init?: RequestInit }> = []

  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input)
    requests.push({ url, init })

    if (url.endsWith('/health')) {
      return new Response('', { status: 200 })
    }

    if (url.endsWith('/chat')) {
      return new Response(JSON.stringify({ sessionId: 'session-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }

    if (url.endsWith('/chunks/session-1')) {
      return new Response(JSON.stringify({
        chunks: ['Done'],
        done: true,
        error: null,
        usage: { input_tokens: 12, output_tokens: 3 }
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }

    throw new Error(`Unexpected fetch URL: ${url}`)
  }) as typeof fetch

  const statuses: Array<Record<string, unknown>> = []
  try {
    const chunks: string[] = []
    for await (const chunk of streamCompletion(
      [
        { role: 'system', content: 'Speak like a pirate.\n' },
        { role: 'user', content: 'Hello\n' }
      ],
      {
        model: 'claude-sonnet-4-5',
        maxTokens: 512,
        temperature: 0.4,
        provider: 'anthropic',
        apiKey: 'sk-ant-bike',
        reasoningEffort: 'low',
        onStatus: status => statuses.push(status.usage ?? {})
      }
    )) {
      chunks.push(chunk)
    }

    assert.deepEqual(chunks, ['Done'])
  } finally {
    globalThis.fetch = originalFetch
  }

  const chatRequest = requests.find(request => request.url.endsWith('/chat'))
  assert.ok(chatRequest)
  assert.equal(chatRequest.init?.method, 'POST')
  assert.deepEqual(chatRequest.init?.headers, { 'Content-Type': 'application/json' })
  assert.deepEqual(JSON.parse(String(chatRequest.init?.body)), {
    messages: [
      { role: 'system', content: 'Speak like a pirate.\n' },
      { role: 'user', content: 'Hello\n' }
    ],
    model: 'claude-sonnet-4-5',
    maxTokens: 512,
    temperature: 0.4,
    provider: 'anthropic',
    apiKey: 'sk-ant-bike',
    reasoningEffort: 'low'
  })
  assert.deepEqual(statuses, [{ input_tokens: 12, output_tokens: 3 }])
})

test('streamCompletion infers provider from the resolved default model', async () => {
  const originalFetch = globalThis.fetch
  const originalBike = (globalThis as typeof globalThis & { bike?: unknown }).bike
  const requests: Array<{ url: string; init?: RequestInit }> = []
  const configuredModel = getBundledConfig().models[0]
  assert.ok(configuredModel)

  ;(globalThis as typeof globalThis & {
    bike?: { defaults: { get: (key: string) => unknown } }
  }).bike = {
    defaults: {
      get(key: string): unknown {
        if (key === 'defaultModel') return configuredModel.name
        return undefined
      }
    }
  }

  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input)
    requests.push({ url, init })

    if (url.endsWith('/health')) {
      return new Response('', { status: 200 })
    }

    if (url.endsWith('/chat')) {
      return new Response(JSON.stringify({ sessionId: 'session-2' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }

    if (url.endsWith('/chunks/session-2')) {
      return new Response(JSON.stringify({
        chunks: [],
        done: true,
        error: null
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }

    throw new Error(`Unexpected fetch URL: ${url}`)
  }) as typeof fetch

  try {
    for await (const _chunk of streamCompletion([{ role: 'user', content: 'Hello' }])) {
      // Exhaust the stream.
    }
  } finally {
    globalThis.fetch = originalFetch
    ;(globalThis as typeof globalThis & { bike?: unknown }).bike = originalBike
  }

  const chatRequest = requests.find(request => request.url.endsWith('/chat'))
  assert.ok(chatRequest)
  assert.deepEqual(JSON.parse(String(chatRequest.init?.body)), {
    messages: [{ role: 'user', content: 'Hello' }],
    model: configuredModel.name,
    maxTokens: 4096,
    provider: configuredModel.provider
  })
})
