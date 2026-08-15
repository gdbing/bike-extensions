import assert from 'node:assert/strict'
import { insertUserMarker } from '../../src/llm-chat.bkext/app/insert-user-marker'
import { FakeOutline, FakeRow, createRow } from './response-outline'
import { test } from './test-harness'

test('Insert User promotes nested selected content into a visible marker', () => {
  const heading = createRow('Conversation', undefined, 'heading')
  const body = createRow('Ordinary body', heading)
  const prompt = createRow('Prompt text', body)
  body.children.push(prompt)
  heading.children.push(body)
  const outline = new FakeOutline([heading])
  let restoredRow: FakeRow | undefined
  const editor = makeEditor(outline, row => {
    restoredRow = row
  })
  const selection = {
    type: 'caret',
    row: prompt,
    rows: [prompt],
    detail: { char: 0, lineAffinity: 'downstream' }
  }

  assert.equal(insertUserMarker(editor as any, selection as any), true)

  const [marker, remainingBody] = heading.children
  assert.equal(marker.text.string, '<user>')
  assert.equal(marker.parent, heading)
  assert.equal(marker.children[0], prompt)
  assert.equal(remainingBody, body)
  assert.deepEqual(body.children, [])
  assert.equal(restoredRow, prompt)
})

test('Insert User keeps an empty nested row in its nearest heading container', () => {
  const heading = createRow('Conversation', undefined, 'heading')
  const body = createRow('Ordinary body', heading)
  const empty = createRow('', body)
  const following = createRow('Following row', heading)
  body.children.push(empty)
  heading.children.push(body, following)
  const outline = new FakeOutline([heading])
  let selectedChild: FakeRow | undefined
  const editor = makeEditor(outline, row => {
    selectedChild = row
  })
  const selection = {
    type: 'caret',
    row: empty,
    rows: [empty],
    detail: { char: 0, lineAffinity: 'downstream' }
  }

  insertUserMarker(editor as any, selection as any)

  assert.deepEqual(
    heading.children.map(row => row.text.string),
    ['Ordinary body', '<user>', 'Following row']
  )
  assert.equal(empty.parent, heading)
  assert.equal(empty.children.length, 1)
  assert.equal(empty.children[0], selectedChild)
  assert.equal(selectedChild?.text.string, '')
})

function makeEditor(
  outline: FakeOutline,
  selectCaret: (row: FakeRow) => void
): Record<string, unknown> {
  return {
    outline,
    transaction: (_options: unknown, operation: () => void) => operation(),
    selectCaret,
    selectText: () => {},
    selectRows: () => {}
  }
}
