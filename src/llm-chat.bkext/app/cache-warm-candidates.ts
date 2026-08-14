import type { CacheWarmCandidate, CacheWarmRequest } from './cache-warm-manager'
import { WARM_REQUEST_MAX_TOKENS } from './cache-warm-manager'
import type { Message, StreamOptions } from './providers/types'

export type WarmRequestOptions = Pick<
  StreamOptions,
  'model' | 'provider' | 'temperature' | 'reasoningEffort'
>

const MAX_RECENT_USER_CACHE_CANDIDATES = 4
const FNV_OFFSET_BASIS = 0x811c9dc5

export function buildCacheWarmCandidates(
  messages: Message[],
  options: WarmRequestOptions
): CacheWarmCandidate[] {
  const candidateIndexes = new Set(collectCacheCandidateIndexes(messages))
  const candidates: CacheWarmCandidate[] = []
  const prefixMessages: Message[] = []
  let totalChars = 0
  let fingerprint = fingerprintOptions(options)

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = cloneMessage(messages[messageIndex])
    prefixMessages.push(message)
    totalChars += message.content.length
    fingerprint = appendMessageFingerprint(fingerprint, message)

    if (!candidateIndexes.has(messageIndex)) continue
    const request: CacheWarmRequest = {
      ...options,
      maxTokens: WARM_REQUEST_MAX_TOKENS,
      messages: prefixMessages.slice()
    }
    candidates.push({
      id: `m${messageIndex}`,
      estimatedInputTokens: Math.max(1, Math.ceil(totalChars / 4)),
      contentFingerprint: formatFingerprint(fingerprint),
      request
    })
  }

  return candidates
}

export function buildCandidateFingerprintMap(
  candidates: CacheWarmCandidate[]
): Record<string, string> {
  const fingerprints: Record<string, string> = {}
  for (const candidate of candidates) {
    fingerprints[candidate.id] = candidate.contentFingerprint
  }
  return fingerprints
}

function collectCacheCandidateIndexes(messages: Message[]): number[] {
  const userIndexes: number[] = []

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role !== 'user') continue
    if (!message.content.trim()) continue
    userIndexes.push(index)
  }

  return userIndexes.slice(-MAX_RECENT_USER_CACHE_CANDIDATES)
}

function fingerprintOptions(options: WarmRequestOptions): number {
  return appendFingerprint(FNV_OFFSET_BASIS, JSON.stringify({
    model: options.model ?? null,
    provider: options.provider ?? null,
    temperature: options.temperature ?? null,
    reasoningEffort: options.reasoningEffort ?? null
  }))
}

function appendMessageFingerprint(hash: number, message: Message): number {
  return appendFingerprint(hash, JSON.stringify([message.role, message.content]))
}

function appendFingerprint(hash: number, value: string): number {
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash
}

function formatFingerprint(hash: number): string {
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function cloneMessage(message: Message): Message {
  return {
    role: message.role,
    content: message.content
  }
}
