import { AppExtensionContext, CommandContext, OutlineEditor, Row, URL } from 'bike/app'
import { getConfig } from './config'
import type { InlineResolver } from './inline-resolver'
import { parseMessages } from './message-parser'
import { parseConversationSettings } from './settings-parser'
import { streamCompletion } from './providers/anthropic'
import { streamResponseToOutline } from './response-inserter'
import {
  updateMarkerAttributesForChange,
  updateMarkerAttributes
} from './marker-attributes'
import { applyDefaultSystemMessage } from './system-message'
import { runChatCommand, getResponseMarkerText } from './chat-command'
import { openInlineDocumentsIfNeeded } from './inline-opener'
import { insertUserMarker } from './insert-user-marker'
import { insertTagMarker } from './insert-tag-marker'
import { registerSettings } from './settings-controller'

// Unique instance ID for debugging
const INSTANCE_ID = Math.random().toString(36).slice(2, 8)
let canOpenURL = false

async function sendMessageCommandAsync(context: CommandContext): Promise<void> {
  const editor = context.editor
  if (!editor) return

  const selection = editor.selection
  if (!selection) return

  console.log(`LLM Chat [${INSTANCE_ID}]: Starting request`)

  const originDocumentFileUrl =
    getEditorDocumentFileUrl(editor) ?? bike.frontmostDocument?.fileURL?.absoluteString ?? null
  await runChatCommand({
    editor,
    selection,
    originDocumentFileUrl,
    inlineResolver: createInlineResolver()
  }, {
    getConfig,
    openInlineDocumentsIfNeeded: (targetEditor, stopRow, originUrl) =>
      openInlineDocumentsIfNeeded(targetEditor, stopRow, originUrl, {
        canOpenURL,
        openUrl: (url) => {
          new URL(url).open({ activate: false, promptsUserIfNeeded: false })
        },
        isInlineDocumentOpen,
        getOpenDocumentRoot,
        getEditorDocumentFileUrl,
        restoreFrontmostDocument
      }),
    getInlineResolver: () => createInlineResolver(),
    parseMessages,
    parseConversationSettings,
    applyDefaultSystemMessage,
    streamCompletion,
    streamResponseToOutline,
    getResponseMarkerText
  })
  return
}

function sendMessageCommand(context: CommandContext): boolean {
  if (!context.editor || !context.editor.selection) return false
  void sendMessageCommandAsync(context)
  return true
}

function insertUserMarkerCommand(context: CommandContext): boolean {
  const editor = context.editor
  if (!editor) return false

  const selection = context.selection ?? editor.selection
  if (!selection) return false
  return insertUserMarker(editor, selection)
}

function insertTagMarkerCommand(context: CommandContext): boolean {
  const editor = context.editor
  if (!editor) return false

  const selection = context.selection ?? editor.selection
  if (!selection) return false
  return insertTagMarker(editor, selection)
}

export async function activate(context: AppExtensionContext) {
  console.log(`LLM Chat: Activated (instance ${INSTANCE_ID})`)
  canOpenURL = context.permissions.contains('openURL')
  registerSettings(context)

  let outlineObserver: { dispose: () => void } | undefined

  const attachEditorObserver = (editor?: OutlineEditor) => {
    outlineObserver?.dispose()
    outlineObserver = undefined

    if (!editor) return

    const outline = editor.outline
    updateMarkerAttributes(outline.root)
    outlineObserver = outline.observeChanges((change) => {
      updateMarkerAttributesForChange(outline, change)
    })
  }

  attachEditorObserver(bike.frontmostOutlineEditor)

  const editorObserver = bike.observeFrontmostOutlineEditor(attachEditorObserver)
  context['llm-chat-editor-observer'] = editorObserver
  context['llm-chat-outline-observer'] = {
    dispose: () => {
      outlineObserver?.dispose()
    }
  }
  // Register command
  bike.commands.addCommands({
    commands: {
      'llm-chat:send': sendMessageCommand,
      'llm-chat:insert-user': insertUserMarkerCommand,
      'llm-chat:insert-tag': insertTagMarkerCommand
    }
  })

  // Register keybindings for both modes
  bike.keybindings.addKeybindings({
    keymap: 'text-mode',
    keybindings: {
      'cmd-shift-l': 'llm-chat:send',
      'cmd-u': 'llm-chat:insert-user',
      'cmd-shift-u': 'llm-chat:insert-tag'
    },
    priority: 100
  })

  bike.keybindings.addKeybindings({
    keymap: 'block-mode',
    keybindings: {
      'cmd-shift-l': 'llm-chat:send',
      'cmd-u': 'llm-chat:insert-user',
      'cmd-shift-u': 'llm-chat:insert-tag'
    },
    priority: 100
  })
}

function getEditorDocumentFileUrl(editor: OutlineEditor): string | null {
  const editorRootId = editor.outline.root.id
  for (const doc of bike.documents) {
    for (const window of doc.windows) {
      const windowEditor = window.currentOutlineEditor
      if (!windowEditor) continue
      if (windowEditor === editor || windowEditor.outline.root.id === editorRootId) {
        return doc.fileURL?.absoluteString ?? null
      }
    }
  }

  const frontmostDoc = bike.frontmostDocument
  const frontmostEditor = bike.frontmostOutlineEditor
  if (frontmostDoc && frontmostEditor) {
    if (frontmostEditor === editor || frontmostEditor.outline.root.id === editorRootId) {
      return frontmostDoc.fileURL?.absoluteString ?? null
    }
  }

  return null
}

function restoreFrontmostDocument(fileUrl: string | null): void {
  if (!fileUrl) return
  try {
    new URL(fileUrl).open({ activate: true, promptsUserIfNeeded: false })
  } catch (error) {
    console.warn(`LLM Chat: Failed to restore frontmost document ${fileUrl}`, error)
  }
}

function isInlineDocumentOpen(fileUrl: string): boolean {
  return Boolean(getOpenDocumentRoot(fileUrl))
}

function getOpenDocumentRoot(fileUrl: string): Row | null {
  for (const doc of bike.documents) {
    if (doc.fileURL?.absoluteString !== fileUrl) continue
    const window = doc.frontmostWindow ?? doc.windows[0]
    const editor = window?.currentOutlineEditor
    if (editor) {
      return editor.outline.root
    }
  }
  return null
}

function createInlineResolver(): InlineResolver {
  const byUrl = new Map<string, { root: Row; id: string }>()
  const byDisplayName = new Map<string, { root: Row; id: string }>()

  for (const doc of bike.documents) {
    const displayName = doc.displayName
    const fileURL = doc.fileURL?.absoluteString

    const window = doc.windows[0]
    const editor = window?.currentOutlineEditor
    if (!window || !editor) continue

    const root = editor.outline.root
    if (fileURL && !byUrl.has(fileURL)) {
      byUrl.set(fileURL, { root, id: fileURL })
    }

    const id = fileURL ?? displayName
    if (displayName && !byDisplayName.has(displayName)) {
      byDisplayName.set(displayName, { root, id })
    }
  }

  return {
    resolveByURL: (url: string) => byUrl.get(url) ?? null,
    resolveByDisplayName: (name: string) => byDisplayName.get(name) ?? null
  }
}
