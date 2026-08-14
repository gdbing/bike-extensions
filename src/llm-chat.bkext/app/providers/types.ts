import type { ProviderName } from '../config'

export interface Message {
  role: 'user' | 'assistant' | 'system'
  content: string
}

export interface StreamOptions {
  model?: string
  maxTokens?: number
  temperature?: number
  provider?: ProviderName
  apiKey?: string
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high'
}
