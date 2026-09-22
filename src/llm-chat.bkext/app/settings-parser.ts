import type { Row } from 'bike/app'
import { getConfig, ModelDefinition, ProviderName, ReasoningEffort } from './config'
import { walkConversationMarkers } from './conversation-grammar'
import { isDescendant, nextRowAfterSubtree } from './outline-walk'

export interface ConversationSettings {
  model?: string
  modelMarker?: string
  provider?: ProviderName
  maxTokens?: number
  temperature?: number
  reasoningEffort?: ReasoningEffort
  errors: string[]
}

const ALLOWED_CONFIG_KEYS = new Set(['model', 'provider', 'maxTokens', 'temperature', 'reasoningEffort'])
const ALLOWED_REASONING_EFFORT = new Set(['none', 'low', 'medium', 'high', 'xhigh'])

export function parseConversationSettings(
  root: Row,
  stopRow: Row,
  modelDefinitions?: ModelDefinition[]
): ConversationSettings {
  const resolvedModelDefinitions = modelDefinitions ?? getConfig().models
  const settings: ConversationSettings = { errors: [] }
  const allowedProviders = new Set<ProviderName>(
    resolvedModelDefinitions.map(model => model.provider)
  )

  walkConversationMarkers(root, stopRow, ({ row, name }) => {
    if (name === 'model') {
      const modelValue = readFirstContentLine(row)
      if (!modelValue) {
        settings.errors.push('Empty <model> marker')
      } else {
        settings.modelMarker = modelValue
      }
      return
    }

    if (name === 'config') {
      const configResult = parseConfigBlock(row, allowedProviders)
      settings.errors.push(...configResult.errors)
      if (configResult.values.model) {
        settings.model = configResult.values.model
        settings.modelMarker = undefined
      }
      if (configResult.values.provider) {
        settings.provider = configResult.values.provider
      }
      if (typeof configResult.values.maxTokens === 'number') {
        settings.maxTokens = configResult.values.maxTokens
      }
      if (typeof configResult.values.temperature === 'number') {
        settings.temperature = configResult.values.temperature
      }
      if (configResult.values.reasoningEffort) {
        settings.reasoningEffort = configResult.values.reasoningEffort
      }
    }
  })

  if (!settings.model && settings.modelMarker) {
    const resolved = resolveModel(settings.modelMarker, settings.provider, resolvedModelDefinitions)
    if (resolved.error) {
      settings.errors.push(resolved.error)
    } else if (resolved.model) {
      settings.model = resolved.model
      if (resolved.provider) {
        settings.provider = resolved.provider
      }
    }
  }

  return settings
}

function parseConfigBlock(
  markerRow: Row,
  allowedProviders: Set<ProviderName>
): {
  values: Partial<Omit<ConversationSettings, 'errors'>>
  errors: string[]
} {
  const values: Partial<Omit<ConversationSettings, 'errors'>> = {}
  const errors: string[] = []

  let row: Row | undefined = markerRow.nextInOutline
  while (row && isDescendant(row, markerRow)) {
    if (row.type === 'note') {
      row = nextRowAfterSubtree(row)
      continue
    }

    const line = row.text.string.trim()
    if (line) {
      const [keyRaw, ...rest] = line.split(':')
      if (!keyRaw || rest.length === 0) {
        errors.push(`Invalid config line: "${line}"`)
      } else {
        const key = keyRaw.trim()
        const valueRaw = rest.join(':').trim()
        if (!ALLOWED_CONFIG_KEYS.has(key)) {
          errors.push(`Unknown config key: ${key}`)
        } else {
          applyConfig(values, key, valueRaw, errors, allowedProviders)
        }
      }
    }

    row = row.nextInOutline
  }

  return { values, errors }
}

function applyConfig(
  values: Partial<Omit<ConversationSettings, 'errors'>>,
  key: string,
  rawValue: string,
  errors: string[],
  allowedProviders: Set<ProviderName>
): void {
  if (key === 'model') {
    if (!rawValue) {
      errors.push('Config model must not be empty')
    } else {
      values.model = stripQuotes(rawValue)
    }
    return
  }

  if (key === 'provider') {
    const provider = rawValue.toLowerCase() as ProviderName
    if (!allowedProviders.has(provider)) {
      errors.push(`Unknown provider: ${rawValue}`)
    } else {
      values.provider = provider
    }
    return
  }

  if (key === 'maxTokens') {
    const num = Number(rawValue)
    if (!Number.isFinite(num) || num <= 0) {
      errors.push(`maxTokens must be a positive number: ${rawValue}`)
    } else {
      values.maxTokens = Math.floor(num)
    }
    return
  }

  if (key === 'temperature') {
    const num = Number(rawValue)
    if (!Number.isFinite(num) || num < 0 || num > 2) {
      errors.push(`temperature must be between 0 and 2: ${rawValue}`)
    } else {
      values.temperature = num
    }
    return
  }

  if (key === 'reasoningEffort') {
    const effort = rawValue.toLowerCase()
    if (!ALLOWED_REASONING_EFFORT.has(effort)) {
      errors.push(`reasoningEffort must be one of none, low, medium, high, xhigh: ${rawValue}`)
    } else {
      values.reasoningEffort = effort as ConversationSettings['reasoningEffort']
    }
    return
  }
}

function resolveModel(
  input: string,
  provider: ProviderName | undefined,
  modelDefinitions: ModelDefinition[]
): { model?: string; provider?: ProviderName; error?: string } {
  const candidate = input.trim().toLowerCase()
  if (!candidate) {
    return { error: 'Empty <model> marker' }
  }

  const availableModels = provider
    ? modelDefinitions.filter(model => model.provider === provider)
    : modelDefinitions

  const exactMatch = availableModels.find(model => model.name.toLowerCase() === candidate)
  if (exactMatch) {
    return { model: exactMatch.name, provider: exactMatch.provider }
  }

  const substringMatch = availableModels.find(model =>
    model.name.toLowerCase().includes(candidate)
  )
  if (substringMatch) {
    return { model: substringMatch.name, provider: substringMatch.provider }
  }

  // Fuzzy token-in-order match: all tokens (len > 1) must appear in order
  const tokens = candidate
    .split(/[^a-z0-9]+/)
    .filter(token => token && (token.length > 1 || /^\d+$/.test(token)))
  if (tokens.length) {
    const fuzzyMatch = availableModels.find(model => {
      let start = 0
      const lowerModel = model.name.toLowerCase()
      for (const token of tokens) {
        const index = lowerModel.indexOf(token, start)
        if (index === -1) return false
        start = index + token.length
      }
      return true
    })

    if (fuzzyMatch) {
      return { model: fuzzyMatch.name, provider: fuzzyMatch.provider }
    }
  }

  return { error: `Unknown model "${input}"` }
}

function readFirstContentLine(markerRow: Row): string | null {
  let row: Row | undefined = markerRow.nextInOutline
  while (row && isDescendant(row, markerRow)) {
    if (row.type === 'note') {
      row = nextRowAfterSubtree(row)
      continue
    }
    const text = row.text.string.trim()
    if (text) return text
    row = row.nextInOutline
  }
  return null
}

function stripQuotes(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}
