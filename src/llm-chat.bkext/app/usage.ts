// Normalizes the token usage the proxy reports for each provider so every
// query can log the same fields to Bike Logs.
//
// Shapes seen from the proxy:
// - Anthropic API and Claude subscription (claude -p): input_tokens excludes
//   cached tokens; cache_read_input_tokens and cache_creation_input_tokens are
//   reported separately.
// - OpenAI and OpenRouter (Responses API): input_tokens includes cached
//   tokens; input_tokens_details.cached_tokens is the cache read, and
//   OpenRouter may add input_tokens_details.cache_write_tokens.
// - Codex app-server: input_tokens includes cached tokens;
//   cached_input_tokens is the cache read.

export type RawUsage = Record<string, unknown>

export type TokenUsage = {
  inputTokens?: number
  uncachedInputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  outputTokens?: number
  reasoningTokens?: number
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function obj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function normalizeUsage(raw: unknown): TokenUsage | null {
  const usage = obj(raw)
  if (!usage) return null

  const rawInput = num(usage['input_tokens']) ?? num(usage['prompt_tokens'])
  const outputTokens = num(usage['output_tokens']) ?? num(usage['completion_tokens'])

  const anthropicRead = num(usage['cache_read_input_tokens'])
  const anthropicWrite = num(usage['cache_creation_input_tokens'])
  const isAnthropicShape = anthropicRead !== undefined || anthropicWrite !== undefined

  const result: TokenUsage = { outputTokens }

  if (isAnthropicShape) {
    const read = anthropicRead ?? 0
    const write = anthropicWrite ?? 0
    result.cacheReadTokens = read
    result.cacheWriteTokens = write
    result.uncachedInputTokens = rawInput
    result.inputTokens = rawInput === undefined ? undefined : rawInput + read + write
  } else {
    const inputDetails = obj(usage['input_tokens_details']) ?? obj(usage['prompt_tokens_details'])
    const read = num(usage['cached_input_tokens']) ?? num(inputDetails?.['cached_tokens'])
    const write = num(inputDetails?.['cache_write_tokens'])
    result.inputTokens = rawInput
    result.cacheReadTokens = read
    result.cacheWriteTokens = write
    if (rawInput !== undefined) {
      result.uncachedInputTokens = Math.max(0, rawInput - (read ?? 0) - (write ?? 0))
    }
  }

  const outputDetails = obj(usage['output_tokens_details']) ?? obj(usage['completion_tokens_details'])
  result.reasoningTokens =
    num(usage['reasoning_output_tokens']) ?? num(outputDetails?.['reasoning_tokens'])

  const hasAny = Object.values(result).some(value => value !== undefined)
  return hasAny ? result : null
}

export function formatUsageLog(
  raw: unknown,
  provider: string | undefined,
  model: string | undefined
): string {
  const label = `provider=${provider ?? 'default'} model=${model ?? 'default'}`
  const usage = normalizeUsage(raw)
  if (!usage) {
    return `LLM Chat: Usage ${label} (not reported by provider)`
  }

  const fields: Array<[string, number | undefined]> = [
    ['input', usage.inputTokens],
    ['uncachedInput', usage.uncachedInputTokens],
    ['cacheRead', usage.cacheReadTokens],
    ['cacheWrite', usage.cacheWriteTokens],
    ['output', usage.outputTokens],
    ['reasoning', usage.reasoningTokens]
  ]
  const parts = fields
    .filter((entry): entry is [string, number] => entry[1] !== undefined)
    .map(([key, value]) => `${key}=${value}`)
  return `LLM Chat: Usage ${label} ${parts.join(' ')}`
}
