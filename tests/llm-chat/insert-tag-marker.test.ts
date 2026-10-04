import assert from 'node:assert/strict'
import { insertTagMarker } from '../../src/llm-chat.bkext/app/insert-tag-marker'
import { FakeOutline, FakeRow, createRow } from './response-outline'
import { test } from './test-harness'

test('Insert Tag wraps selected rows in place and puts the caret inside the brackets', () => {
  const user = createRow('<user>')
  const before = createRow('Before', user)
  const first = createRow('First', user)
  const second = createRow('Second', user)
  user.children.push(before, first, second)
  const outline = new FakeOutline([user])
  const carets: Array<[FakeRow, number]> = []
  const editor = makeEditor(outline, (row, char) => carets.push([row, char]))
  const selection = {
    type: 'block',
    row: first,
    rows: [first, second],
    detail: { startRow: first, anchorRow: first, headRow: second }
  }

  assert.equal(insertTagMarker(editor as any, selection as any), true)

  const [, tag] = user.children
  assert.deepEqual(user.children.map(row => row.text.string), ['Before', '<>'])
  assert.deepEqual(tag.children, [first, second])
  assert.deepEqual(carets, [[tag, 1]])
})

test('Insert Tag turns an empty row into an empty tag', () => {
  const user = createRow('<user>')
  const empty = createRow('', user)
  user.children.push(empty)
  const outline = new FakeOutline([user])
  const carets: Array<[FakeRow, number]> = []
  const editor = makeEditor(outline, (row, char) => carets.push([row, char]))
  const selection = {
    type: 'caret',
    row: empty,
    rows: [empty],
    detail: { char: 0, lineAffinity: 'downstream' }
  }

  insertTagMarker(editor as any, selection as any)

  assert.equal(empty.text.string, '<>')
  assert.equal(empty.parent, user)
  assert.deepEqual(carets, [[empty, 1]])
})

function makeEditor(
  outline: FakeOutline,
  selectCaret: (row: FakeRow, char: number) => void
): Record<string, unknown> {
  return {
    outline,
    transaction: (_options: unknown, operation: () => void) => operation(),
    selectCaret
  }
}
