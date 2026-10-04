import assert from 'node:assert/strict'
import { ChatCommandContext, ChatCommandDependencies, getResponseMarkerText, runChatCommand } from '../../src/llm-chat.bkext/app/chat-command'
import { parseMessages } from '../../src/llm-chat.bkext/app/message-parser'
import { parseConversationSettings } from '../../src/llm-chat.bkext/app/settings-parser'
import { applyDefaultSystemMessage } from '../../src/llm-chat.bkext/app/system-message'
import type { StreamOptions } from '../../src/llm-chat.bkext/app/providers/types'
import { streamResponseToOutline } from '../../src/llm-chat.bkext/app/response-inserter'
import { buildOutline } from './outline-builder'
import { FakeOutline, FakeRow, createRow } from './response-outline'
import { test } from './test-harness'

const DEFAULT_CONFIG = {
  server: {
    protocol: 'http',
    host: '127.0.0.1',
    port: 3033
  },
  pollingIntervalMs: 200,
  requestDefaults: {
    model: 'claude-haiku-4-5',
    maxTokens: 4096
  },
  models: [{ name: 'claude-haiku-4-5', provider: 'anthropic' }],
  ui: {}
}

function makeContext(statusMessages: string[] = []): ChatCommandContext {
  const { root, byKey } = buildOutline([
    {
      text: '<user>',
      children: [{ text: 'Hello', key: 'cursor' }]
    }
  ])

  return {
    editor: {
      outline: { root },
      showStatusMessage: (message: string) => {
        statusMessages.push(message)
        return { dispose: () => {} }
      }
    } as any,
    selection: { row: byKey['cursor'] } as any,
    originDocumentFileUrl: 'file:///main.bike',
    inlineResolver: undefined
  }
}

function makeDeps(overrides: Partial<ChatCommandDependencies> = {}): ChatCommandDependencies {
  return {
    getConfig: () => DEFAULT_CONFIG as any,
    openInlineDocumentsIfNeeded: async () => {},
    parseMessages: () => [],
    parseConversationSettings: () => ({ errors: [] }),
    applyDefaultSystemMessage: (messages) => messages,
    streamCompletion: async function* () {
      yield ''
    },
    streamResponseToOutline: async () => {},
    getResponseMarkerText,
    ...overrides
  }
}

test('reports settings errors in the status bar and skips streaming', async () => {
  const statusMessages: string[] = []
  const context = makeContext(statusMessages)
  let streamCalled = false

  const deps = makeDeps({
    parseMessages: () => [{ role: 'user', content: 'Hi\n' }],
    parseConversationSettings: () => ({ errors: ['Bad config'] }),
    streamCompletion: () => {
      streamCalled = true
      return (async function* () {
        yield ''
      })()
    },
    streamResponseToOutline: async () => {
      streamCalled = true
    }
  })

  await runChatCommand(context, deps)

  assert.deepEqual(statusMessages, ['LLM Chat: Bad config'])
  assert.equal(streamCalled, false)
})

test('reports when no messages are found', async () => {
  const statusMessages: string[] = []
  const context = makeContext(statusMessages)

  const deps = makeDeps({
    parseMessages: () => [],
    parseConversationSettings: () => ({ errors: [] })
  })

  await runChatCommand(context, deps)

  assert.deepEqual(statusMessages, [
    'LLM Chat: No messages found. Add <user> or <system> markers.'
  ])
})

test('reports when no user message exists', async () => {
  const statusMessages: string[] = []
  const context = makeContext(statusMessages)

  const deps = makeDeps({
    parseMessages: () => [{ role: 'assistant', content: 'Hi\n' }],
    parseConversationSettings: () => ({ errors: [] })
  })

  await runChatCommand(context, deps)

  assert.deepEqual(statusMessages, ['LLM Chat: No <user> message found.'])
})

test('reports streaming failures in the status bar', async () => {
  const statusMessages: string[] = []
  const context = makeContext(statusMessages)
  const deps = makeDeps({
    parseMessages: () => [{ role: 'user', content: 'Hi\n' }],
    parseConversationSettings: () => ({ errors: [] }),
    streamResponseToOutline: async () => {
      throw new Error('Provider unavailable')
    }
  })

  await runChatCommand(context, deps)

  assert.deepEqual(statusMessages, ['LLM Chat: Provider unavailable'])
})

test('streams responses with resolved marker text and request options', async () => {
  const context = makeContext()
  let markerText: string | undefined
  let seenOptions: StreamOptions | undefined

  const deps = makeDeps({
    parseMessages: () => [{ role: 'user', content: 'Hi\n' }],
    parseConversationSettings: () => ({
      errors: [],
      modelMarker: 'sonnet',
      model: 'claude-sonnet-4-5',
      provider: 'anthropic',
      maxTokens: 512,
      temperature: 0.7,
      reasoningEffort: 'low'
    }),
    streamCompletion: (_messages, options = {}) => {
      seenOptions = options
      return (async function* () {
        yield 'Done'
      })()
    },
    streamResponseToOutline: async (_outline, _row, tokens, marker) => {
      markerText = marker
      for await (const _chunk of tokens) {
        break
      }
    }
  })

  await runChatCommand(context, deps)

  assert.equal(markerText, '<sonnet>')
  assert.equal(seenOptions?.model, 'claude-sonnet-4-5')
  assert.equal(seenOptions?.maxTokens, 512)
  assert.equal(seenOptions?.temperature, 0.7)
  assert.equal(seenOptions?.provider, 'anthropic')
  assert.equal(seenOptions?.reasoningEffort, 'low')
})

test('runs core outline chat loop with real parser settings and response insertion', async () => {
  const systemRow = createRow('<system>')
  systemRow.children.push(createRow('Speak like a pirate.', systemRow))

  const modelRow = createRow('<model>')
  modelRow.children.push(createRow('sonnet', modelRow))

  const userRow = createRow('<user>')
  const cursorRow = createRow('List two foods.', userRow)
  userRow.children.push(cursorRow)

  const trailingRow = createRow('<user>')
  trailingRow.children.push(createRow('Future prompt', trailingRow))

  const outline = new FakeOutline([systemRow, modelRow, userRow, trailingRow])
  hydrateTraversal(outline.root)

  const context: ChatCommandContext = {
    editor: { outline } as any,
    selection: { row: cursorRow } as any,
    originDocumentFileUrl: 'file:///core-chat.bike'
  }

  const seenOpenInlineCalls: Array<{ row: FakeRow; originUrl: string | null }> = []
  let seenMessages: Array<{ role: string; content: string }> | undefined
  let seenOptions: StreamOptions | undefined

  const deps = makeDeps({
    getConfig: () => ({
      ...DEFAULT_CONFIG,
      requestDefaults: {
        model: 'claude-haiku-4-5',
        maxTokens: 4096
      },
      defaultSystemMessage: 'Default system should not be used.',
      models: [
        { name: 'claude-haiku-4-5', provider: 'anthropic' },
        { name: 'claude-sonnet-4-5', provider: 'anthropic' },
        { name: 'sonnet', provider: 'claude' },
        { name: 'moonshotai/kimi-k2-0905', provider: 'openrouter' }
      ]
    } as any),
    openInlineDocumentsIfNeeded: async (_editor, row, originUrl) => {
      seenOpenInlineCalls.push({ row: row as any, originUrl })
    },
    parseMessages,
    parseConversationSettings,
    applyDefaultSystemMessage,
    streamCompletion: (messages, options = {}) => {
      seenMessages = messages as Array<{ role: string; content: string }>
      seenOptions = options
      return (async function* () {
        yield 'Aye.\n'
        yield '- Tuna\n- Mahi mahi'
      })()
    },
    streamResponseToOutline
  })

  await runChatCommand(context, deps)

  assert.deepEqual(seenOpenInlineCalls, [
    { row: cursorRow, originUrl: 'file:///core-chat.bike' }
  ])
  assert.deepEqual(seenMessages, [
    { role: 'system', content: 'Speak like a pirate.\n' },
    { role: 'user', content: 'List two foods.\n' }
  ])
  assert.equal(seenOptions?.model, 'sonnet')
  assert.equal(seenOptions?.provider, 'claude')

  const rootRows = outline.root.children
  assert.equal(rootRows.length, 5)
  assert.equal(rootRows[0].text.string, '<system>')
  assert.equal(rootRows[1].text.string, '<model>')
  assert.equal(rootRows[2].text.string, '<user>')
  assert.equal(rootRows[3].text.string, '<sonnet>')
  assert.equal(rootRows[4].text.string, '<user>')
  assert.equal(rootRows[2].children[0].text.string, 'List two foods.')

  const responseRows = rootRows[3].children
  assert.equal(responseRows.length, 3)
  assert.equal(responseRows[0].text.string, 'Aye.')
  assert.equal(responseRows[1].type, 'unordered')
  assert.equal(responseRows[1].text.string, 'Tuna')
  assert.equal(responseRows[2].type, 'unordered')
  assert.equal(responseRows[2].text.string, 'Mahi mahi')
})

function hydrateTraversal(root: FakeRow): void {
  const visitChildren = (row: FakeRow) => {
    Object.assign(row, { firstChild: row.children[0] })
    for (const child of row.children) {
      child.parent = row
      child.level = row.level + 1
      visitChildren(child)
    }
  }

  visitChildren(root)

  const preorder: FakeRow[] = []
  const visit = (row: FakeRow) => {
    preorder.push(row)
    for (const child of row.children) {
      visit(child)
    }
  }
  for (const child of root.children) {
    visit(child)
  }

  for (let index = 0; index < preorder.length; index += 1) {
    Object.assign(preorder[index], { nextInOutline: preorder[index + 1] })
  }
}
