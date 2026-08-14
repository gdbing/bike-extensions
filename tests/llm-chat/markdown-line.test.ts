import assert from 'node:assert/strict'
import { parseMarkdownLine } from '../../src/llm-chat.bkext/app/markdown'
import { test } from './test-harness'

test('parseMarkdownLine handles h1 headings', () => {
  const result = parseMarkdownLine('# Title')
  assert.equal(result.text, 'Title')
  assert.equal(result.type, 'heading')
})

test('parseMarkdownLine handles deeper ATX headings', () => {
  const result = parseMarkdownLine('## Heading')
  assert.equal(result.text, 'Heading')
  assert.equal(result.type, 'heading')
})

test('parseMarkdownLine handles horizontal rules', () => {
  const result = parseMarkdownLine('---')
  assert.equal(result.text, '')
  assert.equal(result.type, 'hr')
})

test('parseMarkdownLine handles ordered list items', () => {
  const result = parseMarkdownLine('2. Second')
  assert.equal(result.text, 'Second')
  assert.equal(result.type, 'ordered')
})

test('parseMarkdownLine handles unordered list items', () => {
  const result = parseMarkdownLine('- Bullet')
  assert.equal(result.text, 'Bullet')
  assert.equal(result.type, 'unordered')
})

test('parseMarkdownLine handles checked tasks', () => {
  const result = parseMarkdownLine('- [x] Done')
  assert.equal(result.text, 'Done')
  assert.equal(result.type, 'task')
  assert.ok(result.attributes?.done)
  assert.match(result.attributes?.done ?? '', /\d{4}-\d{2}-\d{2}T/)
})

test('parseMarkdownLine leaves inline formatting for Bike', () => {
  const result = parseMarkdownLine('> Quote with *italic*')
  assert.equal(result.text, 'Quote with *italic*')
  assert.equal(result.type, 'quote')
})
