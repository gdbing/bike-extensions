import assert from 'node:assert/strict'
import {
  conversationMarkerName,
  getConversationMarkerPlacement,
  walkConversationMarkers
} from '../../src/llm-chat.bkext/app/conversation-grammar'
import { buildOutline } from './outline-builder'
import { test } from './test-harness'

test('conversation grammar recognizes root and heading-contained markers only', () => {
  const { root, byKey } = buildOutline([
    { text: '<system>', key: 'root-system' },
    {
      text: 'Conversation',
      type: 'heading',
      children: [
        { text: '<user>', key: 'heading-user' },
        {
          text: 'Nested',
          type: 'heading',
          children: [{ text: '<assistant>', key: 'nested-assistant' }]
        },
        {
          text: 'Ordinary body',
          children: [{ text: '<assistant>', key: 'hidden-assistant' }]
        }
      ]
    }
  ])
  const seen: string[] = []

  walkConversationMarkers(root as any, undefined, ({ row }) => {
    seen.push(String(row.id))
  })

  assert.deepEqual(seen, [
    String(byKey['root-system'].id),
    String(byKey['heading-user'].id),
    String(byKey['nested-assistant'].id)
  ])
  assert.equal(conversationMarkerName(byKey['hidden-assistant'] as any), null)
})

test('marker placement uses the nearest valid conversation container', () => {
  const { byKey } = buildOutline([
    {
      text: 'Outer',
      type: 'heading',
      children: [
        {
          text: 'Inner',
          type: 'heading',
          key: 'inner-heading',
          children: [
            {
              text: '<user>',
              key: 'user-marker',
              children: [{ text: 'Prompt', key: 'prompt' }]
            },
            { text: 'Following row', key: 'following' }
          ]
        }
      ]
    }
  ])

  const placement = getConversationMarkerPlacement(byKey['prompt'] as any)

  assert.equal(placement.container.id, byKey['inner-heading'].id)
  assert.equal(placement.boundary.id, byKey['user-marker'].id)
  assert.equal(placement.boundary.nextSibling?.id, byKey['following'].id)
})
