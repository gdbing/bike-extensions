import assert from 'node:assert/strict'
import {
  MARKER_ATTRIBUTE,
  updateMarkerAttribute,
  updateMarkerAttributesForChange,
  updateMarkerAttributes
} from '../../src/llm-chat.bkext/app/marker-attributes'
import { buildOutline } from './outline-builder'
import { test } from './test-harness'

test('marks root and heading-contained markers with role colors', () => {
  const { root, byKey } = buildOutline([
    {
      text: '<user>',
      key: 'root-user',
      children: [{ text: 'Root message', key: 'root-message' }]
    },
    {
      text: 'Conversation group',
      type: 'heading',
      key: 'heading',
      children: [
        {
          text: '<assistant>',
          key: 'heading-assistant',
          children: [{ text: 'Heading reply', key: 'heading-reply' }]
        },
        {
          text: 'Nested group',
          type: 'heading',
          key: 'nested-heading',
          children: [
            {
              text: '<system>',
              key: 'nested-system',
              children: [{ text: 'Nested system', key: 'nested-system-line' }]
            }
          ]
        }
      ]
    }
  ])

  updateMarkerAttributes(root as any)

  assert.equal(byKey['root-user'].attributes[MARKER_ATTRIBUTE], 'user')
  assert.equal(byKey['heading-assistant'].attributes[MARKER_ATTRIBUTE], 'assistant')
  assert.equal(byKey['nested-system'].attributes[MARKER_ATTRIBUTE], 'system')
  assert.equal(byKey['heading'].attributes[MARKER_ATTRIBUTE], undefined)
})

test('does not mark marker-looking rows hidden under ordinary body rows', () => {
  const { root, byKey } = buildOutline([
    {
      text: 'Body row',
      key: 'body',
      children: [
        {
          text: '<assistant>',
          key: 'body-assistant',
          attributes: { [MARKER_ATTRIBUTE]: 'assistant' },
          children: [{ text: 'Hidden reply', key: 'hidden-reply' }]
        },
        {
          text: 'Nested group',
          type: 'heading',
          key: 'nested-heading',
          children: [
            {
              text: '<user>',
              key: 'nested-user',
              attributes: { [MARKER_ATTRIBUTE]: 'user' },
              children: [{ text: 'Hidden user', key: 'hidden-user' }]
            }
          ]
        }
      ]
    },
    {
      text: '<user>',
      key: 'visible-user',
      children: [{ text: 'Visible prompt', key: 'visible-line' }]
    }
  ])

  updateMarkerAttributes(root as any)

  assert.equal(byKey['body-assistant'].attributes[MARKER_ATTRIBUTE], undefined)
  assert.equal(byKey['nested-user'].attributes[MARKER_ATTRIBUTE], undefined)
  assert.equal(byKey['visible-user'].attributes[MARKER_ATTRIBUTE], 'user')
})

test('does not treat heading rows with marker text as conversation markers', () => {
  const { root, byKey } = buildOutline([
    {
      text: '<user>',
      type: 'heading',
      key: 'marker-heading',
      attributes: { [MARKER_ATTRIBUTE]: 'user' }
    }
  ])

  updateMarkerAttributes(root as any)

  assert.equal(byKey['marker-heading'].attributes[MARKER_ATTRIBUTE], undefined)
})

test('does not rewrite marker attributes when they are already current', () => {
  const { root, byKey } = buildOutline([
    {
      text: '<user>',
      key: 'visible-user',
      attributes: { [MARKER_ATTRIBUTE]: 'user' },
      children: [{ text: 'Visible prompt', key: 'visible-line' }]
    },
    {
      text: 'Ordinary row',
      key: 'ordinary'
    }
  ])
  let writes = 0
  let row = root.firstChild
  while (row) {
    const setAttribute = row.setAttribute.bind(row)
    row.setAttribute = (name, value) => {
      writes += 1
      setAttribute(name, value)
    }
    const removeAttribute = row.removeAttribute.bind(row)
    row.removeAttribute = (name) => {
      writes += 1
      removeAttribute(name)
    }
    row = row.nextInOutline
  }

  updateMarkerAttributes(root as any)

  assert.equal(writes, 0)
  assert.equal(byKey['visible-user'].attributes[MARKER_ATTRIBUTE], 'user')
  assert.equal(byKey['ordinary'].attributes[MARKER_ATTRIBUTE], undefined)
})

test('updates a single row according to heading visibility', () => {
  const { root, byKey } = buildOutline([
    {
      text: 'Conversation group',
      type: 'heading',
      key: 'heading',
      children: [
        {
          text: '<assistant>',
          key: 'heading-assistant',
          children: [{ text: 'Heading reply', key: 'heading-reply' }]
        }
      ]
    },
    {
      text: 'Body row',
      key: 'body',
      children: [
        {
          text: '<user>',
          key: 'body-user',
          attributes: { [MARKER_ATTRIBUTE]: 'user' },
          children: [{ text: 'Hidden user', key: 'hidden-user' }]
        }
      ]
    }
  ])

  updateMarkerAttribute(byKey['heading-assistant'] as any)
  updateMarkerAttribute(byKey['body-user'] as any)

  assert.equal(byKey['heading-assistant'].attributes[MARKER_ATTRIBUTE], 'assistant')
  assert.equal(byKey['body-user'].attributes[MARKER_ATTRIBUTE], undefined)
  assert.equal(root.attributes[MARKER_ATTRIBUTE], undefined)
})

test('text changes update only the changed marker row', () => {
  const { root, byKey } = buildOutline([
    { text: '<user>', key: 'user' },
    { text: '<assistant>', key: 'assistant' }
  ])
  updateMarkerAttributes(root as any)
  let unrelatedWrites = 0
  byKey['assistant'].setAttribute = () => {
    unrelatedWrites += 1
  }
  byKey['assistant'].removeAttribute = () => {
    unrelatedWrites += 1
  }
  byKey['user'].text.string = 'Prompt'

  updateMarkerAttributesForChange({
    getRowById: (id: string) => Object.values(byKey).find(row => row.id === id)
  } as any, {
    type: 'rowChanged',
    rowId: byKey['user'].id,
    change: {
      type: 'replacedText',
      at: 0,
      replacedText: {} as any,
      insertedText: {} as any
    }
  } as any)

  assert.equal(byKey['user'].attributes[MARKER_ATTRIBUTE], undefined)
  assert.equal(unrelatedWrites, 0)
})

test('moving a subtree refreshes marker visibility within that subtree', () => {
  const { root, byKey } = buildOutline([
    {
      text: 'Body',
      key: 'body',
      children: [{ text: '<user>', key: 'user' }]
    }
  ])
  byKey['user'].attributes[MARKER_ATTRIBUTE] = 'user'

  updateMarkerAttributesForChange({} as any, {
    type: 'siblingsMoved',
    oldSiblings: [byKey['body']],
    newSiblings: [byKey['body']]
  } as any)

  assert.equal(byKey['user'].attributes[MARKER_ATTRIBUTE], undefined)
  assert.equal(root.attributes[MARKER_ATTRIBUTE], undefined)
})
