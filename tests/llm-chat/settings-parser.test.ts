import assert from 'node:assert/strict'
import { getBundledConfig, ModelDefinition } from '../../src/llm-chat.bkext/app/config'
import { parseConversationSettings } from '../../src/llm-chat.bkext/app/settings-parser'
import { buildOutline } from './outline-builder'
import { test } from './test-harness'

const MODEL_DEFINITIONS: ModelDefinition[] = [
  { name: 'claude-haiku-4-5', provider: 'anthropic' },
  { name: 'claude-sonnet-4-5', provider: 'anthropic' },
  { name: 'claude-opus-4-5', provider: 'anthropic' },
  { name: 'sonnet', provider: 'claude' },
  { name: 'gpt-5.5', provider: 'openai-codex' },
  { name: 'gpt-5.2', provider: 'openai' },
  { name: 'gpt-5-mini', provider: 'openai' }
]


test('resolves <model> against configured models and sets provider', () => {
  const { root, byKey } = buildOutline([
    {
      text: '<model>',
      key: 'model',
      children: [{ text: 'sonnet 4.5', key: 'model-value' }]
    },
    {
      text: '<user>',
      key: 'user',
      children: [{ text: 'Hi', key: 'cursor' }]
    }
  ])

  const stopRow = byKey['cursor']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any, MODEL_DEFINITIONS)

  assert.equal(result.model, 'claude-sonnet-4-5')
  assert.equal(result.modelMarker, 'sonnet 4.5')
  assert.equal(result.provider, 'anthropic')
  assert.deepEqual(result.errors, [])
})

test('resolves <model> using config defaults when no model list is provided', () => {
  const configuredModel = getBundledConfig().models[0]
  assert.ok(configuredModel)

  const { root, byKey } = buildOutline([
    {
      text: '<model>',
      key: 'model',
      children: [{ text: configuredModel.name, key: 'model-value' }]
    },
    {
      text: '<user>',
      key: 'user',
      children: [{ text: 'Hi', key: 'cursor' }]
    }
  ])

  const stopRow = byKey['cursor']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any)

  assert.equal(result.model, configuredModel.name)
  assert.equal(result.provider, configuredModel.provider)
  assert.deepEqual(result.errors, [])
})

test('config overrides model and adds other params with latest precedence', () => {
  const { root, byKey } = buildOutline([
    {
      text: '<model>',
      key: 'model',
      children: [{ text: 'haiku', key: 'model-value' }]
    },
    {
      text: '<config>',
      key: 'config',
      children: [
        { text: 'model: "custom-model"', key: 'conf-model' },
        { text: 'maxTokens: 512', key: 'conf-max' },
        { text: 'temperature: 1.2', key: 'conf-temp' }
      ]
    },
    {
      text: '<user>',
      key: 'user',
      children: [{ text: 'Hi', key: 'cursor' }]
    }
  ])

  const stopRow = byKey['cursor']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any, MODEL_DEFINITIONS)

  assert.equal(result.model, 'custom-model')
  assert.equal(result.modelMarker, undefined)
  assert.equal(result.maxTokens, 512)
  assert.equal(result.temperature, 1.2)
  assert.equal(result.reasoningEffort, undefined)
  assert.deepEqual(result.errors, [])
})

test('exact Claude alias wins over earlier fuzzy API model matches', () => {
  const { root, byKey } = buildOutline([
    {
      text: '<model>',
      key: 'model',
      children: [{ text: 'sonnet', key: 'model-line' }]
    },
    {
      text: '<user>',
      key: 'user',
      children: [{ text: 'Hi', key: 'cursor' }]
    }
  ])

  const stopRow = byKey['cursor']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any, MODEL_DEFINITIONS)

  assert.equal(result.model, 'sonnet')
  assert.equal(result.modelMarker, 'sonnet')
  assert.equal(result.provider, 'claude')
  assert.deepEqual(result.errors, [])
})

test('resolves openai-codex configured models', () => {
  const { root, byKey } = buildOutline([
    {
      text: '<model>',
      key: 'model',
      children: [{ text: 'gpt-5.5', key: 'model-line' }]
    },
    {
      text: '<user>',
      key: 'user',
      children: [{ text: 'Hi', key: 'cursor' }]
    }
  ])

  const stopRow = byKey['cursor']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any, MODEL_DEFINITIONS)

  assert.equal(result.model, 'gpt-5.5')
  assert.equal(result.provider, 'openai-codex')
  assert.deepEqual(result.errors, [])
})

test('reports errors for unknown models and invalid config keys', () => {
  const { root, byKey } = buildOutline([
    {
      text: '<model>',
      key: 'bad-model',
      children: [{ text: 'unknown-model', key: 'model-line' }]
    },
    {
      text: '<config>',
      key: 'bad-config',
      children: [
        { text: 'provider: invalid', key: 'bad-provider' },
        { text: 'foo: bar', key: 'bad-key' }
      ]
    },
    {
      text: '<user>',
      key: 'user',
      children: [{ text: 'Hi', key: 'cursor' }]
    }
  ])

  const stopRow = byKey['cursor']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any, MODEL_DEFINITIONS)

  assert.equal(result.model, undefined)
  assert.ok(result.errors.some(e => e.includes('Unknown model "unknown-model"')))
  assert.ok(result.errors.some(e => e.includes('Unknown provider')))
  assert.ok(result.errors.some(e => e.includes('Unknown config key')))
})

test('parses extra-high reasoningEffort when provided', () => {
  const { root, byKey } = buildOutline([
    {
      text: '<config>',
      key: 'config',
      children: [
        { text: 'model: gpt-5.2', key: 'model' },
        { text: 'reasoningEffort: xhigh', key: 'effort' }
      ]
    },
    {
      text: '<user>',
      key: 'user',
      children: [{ text: 'Hi', key: 'cursor' }]
    }
  ])

  const stopRow = byKey['cursor']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any, MODEL_DEFINITIONS)

  assert.equal(result.model, 'gpt-5.2')
  assert.equal(result.modelMarker, undefined)
  assert.equal(result.reasoningEffort, 'xhigh')
  assert.deepEqual(result.errors, [])
})

test('parses model and config markers under heading containers', () => {
  const { root, byKey } = buildOutline([
    {
      text: 'Conversation group',
      type: 'heading',
      key: 'heading',
      children: [
        {
          text: '<model>',
          key: 'model',
          children: [{ text: 'sonnet', key: 'model-line' }]
        },
        {
          text: 'Nested settings',
          type: 'heading',
          key: 'nested-heading',
          children: [
            {
              text: '<config>',
              key: 'config',
              children: [
                { text: 'maxTokens: 321', key: 'max' },
                { text: 'temperature: 0.7', key: 'temp' }
              ]
            }
          ]
        },
        {
          text: '<user>',
          key: 'user',
          children: [{ text: 'Hi', key: 'cursor' }]
        }
      ]
    }
  ])

  const stopRow = byKey['cursor']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any, MODEL_DEFINITIONS)

  assert.equal(result.model, 'sonnet')
  assert.equal(result.provider, 'claude')
  assert.equal(result.maxTokens, 321)
  assert.equal(result.temperature, 0.7)
  assert.deepEqual(result.errors, [])
})

test('ignores settings markers under non-heading body rows', () => {
  const { root, byKey } = buildOutline([
    {
      text: 'Body row',
      key: 'body',
      children: [
        {
          text: '<config>',
          key: 'ignored-config',
          children: [{ text: 'maxTokens: 999', key: 'ignored-max' }]
        }
      ]
    },
    {
      text: '<user>',
      key: 'user',
      children: [{ text: 'Hi', key: 'cursor' }]
    }
  ])

  const stopRow = byKey['cursor']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any, MODEL_DEFINITIONS)

  assert.equal(result.maxTokens, undefined)
  assert.deepEqual(result.errors, [])
})

test('ignores settings markers under heading descendants of body rows', () => {
  const { root, byKey } = buildOutline([
    {
      text: 'Body row',
      key: 'body',
      children: [
        {
          text: 'Nested settings',
          type: 'heading',
          key: 'nested-heading',
          children: [
            {
              text: '<config>',
              key: 'ignored-config',
              children: [{ text: 'maxTokens: 999', key: 'ignored-max' }]
            }
          ]
        }
      ]
    },
    {
      text: '<user>',
      key: 'user',
      children: [{ text: 'Hi', key: 'cursor' }]
    }
  ])

  const stopRow = byKey['cursor']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any, MODEL_DEFINITIONS)

  assert.equal(result.maxTokens, undefined)
  assert.deepEqual(result.errors, [])
})

test('settings under headings stop at cursor position outside messages', () => {
  const { root, byKey } = buildOutline([
    {
      text: 'Conversation group',
      type: 'heading',
      key: 'heading',
      children: [
        {
          text: '<config>',
          key: 'before-config',
          children: [{ text: 'maxTokens: 100', key: 'before-max' }]
        },
        { text: 'Body cursor row', key: 'cursor' },
        {
          text: '<config>',
          key: 'after-config',
          children: [{ text: 'maxTokens: 200', key: 'after-max' }]
        }
      ]
    }
  ])

  const stopRow = byKey['cursor']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any, MODEL_DEFINITIONS)

  assert.equal(result.maxTokens, 100)
  assert.deepEqual(result.errors, [])
})

test('settings under headings include earlier settings when cursor is inside a message', () => {
  const { root, byKey } = buildOutline([
    {
      text: 'Conversation group',
      type: 'heading',
      key: 'heading',
      children: [
        {
          text: '<config>',
          key: 'before-config',
          children: [{ text: 'maxTokens: 100', key: 'before-max' }]
        },
        {
          text: '<user>',
          key: 'user',
          children: [{ text: 'Hi', key: 'cursor' }]
        },
        {
          text: '<config>',
          key: 'after-config',
          children: [{ text: 'maxTokens: 200', key: 'after-max' }]
        }
      ]
    }
  ])

  const stopRow = byKey['cursor']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any, MODEL_DEFINITIONS)

  assert.equal(result.maxTokens, 100)
  assert.deepEqual(result.errors, [])
})

test('settings cursor on a heading includes only earlier visible settings', () => {
  const { root, byKey } = buildOutline([
    {
      text: '<config>',
      key: 'before-config',
      children: [{ text: 'maxTokens: 100', key: 'before-max' }]
    },
    {
      text: 'Conversation group',
      type: 'heading',
      key: 'heading',
      children: [
        {
          text: '<config>',
          key: 'after-config',
          children: [{ text: 'maxTokens: 200', key: 'after-max' }]
        }
      ]
    }
  ])

  const stopRow = byKey['heading']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any, MODEL_DEFINITIONS)

  assert.equal(result.maxTokens, 100)
  assert.deepEqual(result.errors, [])
})

test('records model marker when <model> is present without config override', () => {
  const { root, byKey } = buildOutline([
    {
      text: '<model>',
      key: 'model',
      children: [{ text: 'opus', key: 'model-line' }]
    },
    {
      text: '<user>',
      key: 'user',
      children: [{ text: 'Hi', key: 'cursor' }]
    }
  ])

  const stopRow = byKey['cursor']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any, MODEL_DEFINITIONS)

  assert.equal(result.model, 'claude-opus-4-5')
  assert.equal(result.modelMarker, 'opus')
  assert.equal(result.provider, 'anthropic')
  assert.deepEqual(result.errors, [])
})

test('clears model marker when config model overrides <model>', () => {
  const { root, byKey } = buildOutline([
    {
      text: '<model>',
      key: 'model',
      children: [{ text: 'haiku', key: 'model-line' }]
    },
    {
      text: '<config>',
      key: 'config',
      children: [{ text: 'model: exact-model-name', key: 'conf-model' }]
    },
    {
      text: '<user>',
      key: 'user',
      children: [{ text: 'Hi', key: 'cursor' }]
    }
  ])

  const stopRow = byKey['cursor']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any, MODEL_DEFINITIONS)

  assert.equal(result.model, 'exact-model-name')
  assert.equal(result.modelMarker, undefined)
  assert.deepEqual(result.errors, [])
})

test('unknown fuzzy tokens still report an error', () => {
  const { root, byKey } = buildOutline([
    {
      text: '<model>',
      key: 'bad-model',
      children: [{ text: 'kimi', key: 'model-line' }]
    },
    {
      text: '<user>',
      key: 'user',
      children: [{ text: 'Hi', key: 'cursor' }]
    }
  ])

  const stopRow = byKey['cursor']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any, MODEL_DEFINITIONS)

  assert.equal(result.model, undefined)
  assert.ok(result.errors.some(e => e.includes('Unknown model "kimi"')))
})

test('settings after the cursor marker are ignored', () => {
  const { root, byKey } = buildOutline([
    {
      text: '<config>',
      key: 'config1',
      children: [{ text: 'maxTokens: 100', key: 'max1' }]
    },
    {
      text: '<user>',
      key: 'user',
      children: [{ text: 'Hi', key: 'cursor' }]
    },
    {
      text: '<config>',
      key: 'config2',
      children: [{ text: 'maxTokens: 200', key: 'max2' }]
    }
  ])

  const stopRow = byKey['cursor']
  if (!stopRow) throw new Error('Missing stop row')

  const result = parseConversationSettings(root as any, stopRow as any, MODEL_DEFINITIONS)

  assert.equal(result.maxTokens, 100)
})
