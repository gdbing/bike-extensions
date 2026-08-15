import type { Outline, OutlineEditor, Row, Selection } from 'bike/app'
import type { ExtensionConfig } from './config'
import type { InlineResolver } from './inline-resolver'
import type { Message, StreamOptions } from './providers/types'
import type { ConversationSettings } from './settings-parser'

const ERROR_STATUS_TIMEOUT_MS = 8_000

type ParseMessagesOptions = {
  inlineResolver?: InlineResolver
  inlineBaseUrl?: string | null
}

export type ChatCommandContext = {
  editor: OutlineEditor
  selection: Selection
  originDocumentFileUrl: string | null
  inlineResolver?: InlineResolver
}

export type ChatCommandDependencies = {
  getConfig: () => ExtensionConfig
  openInlineDocumentsIfNeeded: (
    editor: OutlineEditor,
    stopRow: Row,
    originDocumentFileUrl: string | null
  ) => Promise<void>
  getInlineResolver?: () => InlineResolver
  parseMessages: (root: Row, stopRow: Row, options: ParseMessagesOptions) => Message[]
  parseConversationSettings: (root: Row, stopRow: Row) => ConversationSettings
  applyDefaultSystemMessage: (messages: Message[], defaultSystemMessage?: string) => Message[]
  streamCompletion: (messages: Message[], options?: StreamOptions) => AsyncGenerator<string, void, unknown>
  streamResponseToOutline: (
    outline: Outline,
    afterRow: Row,
    tokenGenerator: AsyncGenerator<string, void, unknown>,
    markerText?: string
  ) => Promise<void>
  getResponseMarkerText: (settings: ConversationSettings, defaultModel?: string) => string
}

export function getResponseMarkerText(
  settings: ConversationSettings,
  defaultModel?: string
): string {
  const rawName =
    settings.modelMarker ??
    settings.model ??
    defaultModel
  if (!rawName) return '<assistant>'

  const trimmed = rawName.trim()
  const match = trimmed.match(/^<([^>]+)>$/)
  const name = match ? match[1] : trimmed
  return `<${name}>`
}

export async function runChatCommand(
  context: ChatCommandContext,
  deps: ChatCommandDependencies
): Promise<void> {
  const { editor, selection, originDocumentFileUrl } = context
  let inlineResolver = context.inlineResolver

  const reportError = (message: string) => {
    const singleLineMessage = message.replace(/\s+/g, ' ').trim()
    editor.showStatusMessage(`LLM Chat: ${singleLineMessage}`, ERROR_STATUS_TIMEOUT_MS)
  }

  try {
    const config = deps.getConfig()

    await deps.openInlineDocumentsIfNeeded(editor, selection.row, originDocumentFileUrl)
    if (deps.getInlineResolver) {
      inlineResolver = deps.getInlineResolver()
    }

    let messages = deps.parseMessages(editor.outline.root, selection.row, {
      inlineResolver,
      inlineBaseUrl: originDocumentFileUrl
    })
    const settings = deps.parseConversationSettings(editor.outline.root, selection.row)

    if (settings.errors.length > 0) {
      const message = settings.errors.join('\n')
      console.warn(`LLM Chat: ${message}`)
      reportError(message)
      return
    }

    if (messages.length === 0) {
      const message = 'No messages found. Add <user> or <system> markers.'
      console.warn(`LLM Chat: ${message}`)
      reportError(message)
      return
    }

    messages = deps.applyDefaultSystemMessage(messages, config.defaultSystemMessage)

    const hasUserMessage = messages.some(m => m.role === 'user')
    if (!hasUserMessage) {
      const message = 'No <user> message found.'
      console.warn(`LLM Chat: ${message}`)
      reportError(message)
      return
    }

    const tokenGenerator = deps.streamCompletion(messages, {
      model: settings.model,
      maxTokens: settings.maxTokens,
      temperature: settings.temperature,
      provider: settings.provider,
      reasoningEffort: settings.reasoningEffort
    })

    const markerText = deps.getResponseMarkerText(settings, config.requestDefaults.model)
    await deps.streamResponseToOutline(editor.outline, selection.row, tokenGenerator, markerText)
  } catch (error) {
    console.error('LLM Chat error:', error)
    reportError(error instanceof Error ? error.message : String(error))
  }
}
