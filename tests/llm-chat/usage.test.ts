import assert from 'node:assert/strict'
import { formatUsageLog, normalizeUsage } from '../../src/llm-chat.bkext/app/usage'
import { test } from './test-harness'

test('usage: Anthropic shape adds cache tokens to total input', () => {
  const usage = normalizeUsage({
    input_tokens: 345,
    cache_read_input_tokens: 10000,
    cache_creation_input_tokens: 2000,
    output_tokens: 500
  })
  assert.deepEqual(usage, {
    inputTokens: 12345,
    uncachedInputTokens: 345,
    cacheReadTokens: 10000,
    cacheWriteTokens: 2000,
    outputTokens: 500,
    reasoningTokens: undefined
  })
})

test('usage: OpenAI/OpenRouter Responses shape reads cached and reasoning details', () => {
  const usage = normalizeUsage({
    input_tokens: 1200,
    input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 50 },
    output_tokens: 80,
    output_tokens_details: { reasoning_tokens: 30 },
    total_tokens: 1280
  })
  assert.deepEqual(usage, {
    inputTokens: 1200,
    uncachedInputTokens: 150,
    cacheReadTokens: 1000,
    cacheWriteTokens: 50,
    outputTokens: 80,
    reasoningTokens: 30
  })
})

test('usage: Codex shape reads cached_input_tokens', () => {
  const usage = normalizeUsage({
    input_tokens: 900,
    cached_input_tokens: 600,
    output_tokens: 40,
    reasoning_output_tokens: 10,
    total_tokens: 940
  })
  assert.equal(usage?.inputTokens, 900)
  assert.equal(usage?.cacheReadTokens, 600)
  assert.equal(usage?.uncachedInputTokens, 300)
  assert.equal(usage?.cacheWriteTokens, undefined)
  assert.equal(usage?.reasoningTokens, 10)
})

test('usage: log line omits fields the provider did not report', () => {
  const line = formatUsageLog(
    { input_tokens: 9, output_tokens: 4, total_tokens: 13 },
    'openai',
    'gpt-x'
  )
  assert.equal(line, 'LLM Chat: Usage provider=openai model=gpt-x input=9 uncachedInput=9 output=4')
})

test('usage: log line says when usage is missing', () => {
  assert.equal(
    formatUsageLog(null, undefined, undefined),
    'LLM Chat: Usage provider=default model=default (not reported by provider)'
  )
})
