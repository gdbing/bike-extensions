import assert from 'node:assert/strict'
import { insertStaticResponse, streamResponseToOutline } from '../../src/llm-chat.bkext/app/response-inserter'
import { FakeOutline, FakeRow, createRow } from './response-outline'
import { test } from './test-harness'

test('inserts a new assistant after the marker when cursor is inside a note', () => {
  const userRow = createRow('<user>')
  const noteRow = createRow('Comment block', userRow, 'note')
  const noteChild = createRow('Cursor here', noteRow)
  noteRow.children.push(noteChild)
  userRow.children.push(noteRow)

  const trailingRow = createRow('Trailing root row')
  const outline = new FakeOutline([userRow, trailingRow])

  insertStaticResponse(outline as any, noteChild as any, 'Assistant reply')

  const [first, second, third] = outline.root.children
  assert.equal(first.text.string, '<user>')
  assert.equal(second.text.string, '<assistant>')
  assert.equal(third.text.string, 'Trailing root row')
  assert.equal(second.level, 1)
  assert.strictEqual(second.parent, outline.root)
  assert.equal(second.children.length, 1)
  assert.equal(second.children[0].text.string, 'Assistant reply')
})

test('does not overwrite an existing message after the current marker', () => {
  const userRow = createRow('<user>')
  const existingAssistant = createRow('<assistant>')
  existingAssistant.children.push(createRow('Original reply', existingAssistant))

  userRow.nextSibling = existingAssistant

  const trailingRow = createRow('<user>')
  existingAssistant.nextSibling = trailingRow

  const outline = new FakeOutline([userRow, existingAssistant, trailingRow])

  insertStaticResponse(outline as any, userRow as any, 'New reply')

  const rootChildren = outline.root.children
  assert.equal(rootChildren[0].text.string, '<user>')
  assert.equal(rootChildren[1].text.string, '<assistant>')
  assert.equal(rootChildren[1].children[0].text.string, 'New reply')
  assert.equal(rootChildren[2].text.string, '<assistant>')
  assert.equal(rootChildren[2].children[0].text.string, 'Original reply')
  assert.equal(rootChildren[3].text.string, '<user>')
})

test('inserts errors under an <error> marker without duplicating assistant headings', () => {
  const userRow = createRow('<user>')
  const priorAssistant = createRow('<assistant>')
  priorAssistant.children.push(createRow('Previous reply', priorAssistant))

  userRow.nextSibling = priorAssistant
  const trailingRow = createRow('<user>')
  priorAssistant.nextSibling = trailingRow

  const outline = new FakeOutline([userRow, priorAssistant, trailingRow])

  insertStaticResponse(outline as any, userRow as any, 'Error: failed', '<error>')

  const rootChildren = outline.root.children
  assert.equal(rootChildren[0].text.string, '<user>')
  assert.equal(rootChildren[1].text.string, '<error>')
  assert.equal(rootChildren[1].children[0].text.string, 'Error: failed')
  assert.equal(rootChildren[2].text.string, '<assistant>')
  assert.equal(rootChildren[2].children[0].text.string, 'Previous reply')
  assert.equal(rootChildren[3].text.string, '<user>')
})

async function* makeTokenStream(text: string): AsyncGenerator<string, void, unknown> {
  yield text
}

test('streaming responses insert newest output directly after the marker', async () => {
  const userRow = createRow('<user>')
  const outline = new FakeOutline([userRow])

  await streamResponseToOutline(outline as any, userRow as any, makeTokenStream('First reply'))
  await streamResponseToOutline(outline as any, userRow as any, makeTokenStream('Second reply'))

  const rootChildren = outline.root.children
  assert.equal(rootChildren.length, 3)
  assert.equal(rootChildren[0].text.string, '<user>')
  assert.equal(rootChildren[1].text.string, '<assistant>')
  assert.equal(rootChildren[2].text.string, '<assistant>')
  assert.equal(rootChildren[1].children[0].text.string, 'Second reply')
  assert.equal(rootChildren[2].children[0].text.string, 'First reply')
})

test('streamResponseToOutline shows a spinner before the first token arrives', async () => {
  const userRow = createRow('<user>')
  const outline = new FakeOutline([userRow])
  let releaseFirstToken: (() => void) | undefined

  async function* tokenStream(): AsyncGenerator<string, void, unknown> {
    await new Promise<void>(resolve => {
      releaseFirstToken = resolve
    })
    yield 'Delayed reply'
  }

  const streaming = streamResponseToOutline(outline as any, userRow as any, tokenStream())

  const rootChildren = outline.root.children
  assert.equal(rootChildren.length, 2)
  assert.equal(rootChildren[1].text.string, '<assistant>')
  assert.equal(rootChildren[1].children[0].text.string, '⠋')

  releaseFirstToken?.()
  await streaming

  assert.equal(rootChildren[1].children[0].text.string, 'Delayed reply')
})

test('streamResponseToOutline removes spinner-only markers when the stream fails', async () => {
  const userRow = createRow('<user>')
  const outline = new FakeOutline([userRow])

  async function* tokenStream(): AsyncGenerator<string, void, unknown> {
    throw new Error('failed before content')
  }

  await assert.rejects(
    streamResponseToOutline(outline as any, userRow as any, tokenStream()),
    /failed before content/
  )

  assert.equal(outline.root.children.length, 1)
  assert.equal(outline.root.children[0].text.string, '<user>')
})

test('streamResponseToOutline preserves completed rows when new lines stream in', async () => {
  const userRow = createRow('<user>')
  const outline = new FakeOutline([userRow])
  let firstLineRow: FakeRow | null = null

  async function* tokenStream(): AsyncGenerator<string, void, unknown> {
    yield 'First line\n'
    const assistantRow = outline.root.children[1]
    firstLineRow = assistantRow.children[0]
    yield 'Second line'
  }

  await streamResponseToOutline(outline as any, userRow as any, tokenStream())

  const assistantRow = outline.root.children[1]
  assert.equal(assistantRow.children.length, 2)
  assert.equal(assistantRow.children[0].text.string, 'First line')
  assert.equal(assistantRow.children[1].text.string, 'Second line')
  assert.strictEqual(assistantRow.children[0], firstLineRow)
})

test('insertStaticResponse converts structural markdown and delegates inline formatting to Bike', () => {
  const userRow = createRow('<user>')
  const outline = new FakeOutline([userRow])

  const markdown = [
    '# Heading',
    '## H2 Heading',
    '- Bullet with **bold**',
    '* Star bullet',
    '\u2022 Dot bullet',
    '1. First',
    '2. Second',
    '> Quote with *italic*',
    '[ ] Task one',
    '[x] Task done',
    '- [ ] Task dashed',
    '- [x] Task dashed done',
    'Plain `code` and ~~strike~~ and [link](http://example.com)'
  ].join('\n')

  insertStaticResponse(outline as any, userRow as any, markdown)

  const assistantRow = outline.root.children[1]
  const rows = assistantRow.children

  assert.equal(rows.length, 13)

  assert.equal(rows[0].type, 'heading')
  assert.equal(rows[0].text.string, 'Heading')
  assert.equal(rows[0].format, 'markdown')

  assert.equal(rows[1].type, 'heading')
  assert.equal(rows[1].text.string, 'H2 Heading')

  assert.equal(rows[2].type, 'unordered')
  assert.equal(rows[2].text.string, 'Bullet with **bold**')
  assert.equal(rows[2].format, 'markdown')

  assert.equal(rows[3].type, 'unordered')
  assert.equal(rows[3].text.string, 'Star bullet')

  assert.equal(rows[4].type, 'unordered')
  assert.equal(rows[4].text.string, 'Dot bullet')

  assert.equal(rows[5].type, 'ordered')
  assert.equal(rows[5].text.string, 'First')

  assert.equal(rows[6].type, 'ordered')
  assert.equal(rows[6].text.string, 'Second')

  assert.equal(rows[7].type, 'quote')
  assert.equal(rows[7].text.string, 'Quote with *italic*')
  assert.equal(rows[7].format, 'markdown')

  assert.equal(rows[8].type, 'task')
  assert.equal(rows[8].text.string, 'Task one')
  assert.equal(rows[8].attributes?.done, undefined)

  assert.equal(rows[9].type, 'task')
  assert.equal(rows[9].text.string, 'Task done')
  assertDoneAttribute(rows[9])

  assert.equal(rows[10].type, 'task')
  assert.equal(rows[10].text.string, 'Task dashed')
  assert.equal(rows[10].attributes?.done, undefined)

  assert.equal(rows[11].type, 'task')
  assert.equal(rows[11].text.string, 'Task dashed done')
  assertDoneAttribute(rows[11])

  assert.equal(
    rows[12].text.string,
    'Plain `code` and ~~strike~~ and [link](http://example.com)'
  )
  assert.equal(rows[12].format, 'markdown')
})

test('insertStaticResponse normalizes indentation to the first indent', () => {
  const userRow = createRow('<user>')
  const outline = new FakeOutline([userRow])

  const markdown = [
    '- Parent',
    '  - Child',
    '    - Grandchild',
    '    - Sibling'
  ].join('\n')

  insertStaticResponse(outline as any, userRow as any, markdown)

  const assistantRow = outline.root.children[1]
  const parent = assistantRow.children[0]

  assert.equal(parent.type, 'unordered')
  assert.equal(parent.text.string, 'Parent')

  const child = parent.children[0]
  assert.equal(child.type, 'unordered')
  assert.equal(child.text.string, 'Child')

  assert.equal(child.children.length, 2)
  assert.equal(child.children[0].text.string, 'Grandchild')
  assert.equal(child.children[1].text.string, 'Sibling')
})

test('insertStaticResponse parses fenced code blocks with indentation', () => {
  const userRow = createRow('<user>')
  const outline = new FakeOutline([userRow])

  const markdown = [
    '```js',
    'code 1',
    '  code 1.1',
    'code 2',
    '```',
    '~~~',
    'code 3',
    '~~~'
  ].join('\n')

  insertStaticResponse(outline as any, userRow as any, markdown)

  const assistantRow = outline.root.children[1]
  const [codeOne, codeTwo, codeThree] = assistantRow.children

  assert.equal(codeOne.type, 'code')
  assert.equal(codeOne.text.string, 'code 1')
  assert.equal(codeOne.format, 'plain')
  assert.equal(codeOne.children.length, 1)
  assert.equal(codeOne.children[0].text.string, 'code 1.1')
  assert.equal(codeOne.children[0].type, 'code')

  assert.equal(codeTwo.type, 'code')
  assert.equal(codeTwo.text.string, 'code 2')

  assert.equal(codeThree.type, 'code')
  assert.equal(codeThree.text.string, 'code 3')
})

test('insertStaticResponse preserves HTML-like text instead of parsing it as Markdown', () => {
  const userRow = createRow('<user>')
  const outline = new FakeOutline([userRow])

  insertStaticResponse(
    outline as any,
    userRow as any,
    '<result>value</result>\nUse <T> with **markers**\nNormal **bold**'
  )

  const rows = outline.root.children[1].children
  assert.equal(rows[0].text.string, '<result>value</result>')
  assert.equal(rows[0].format, 'plain')
  assert.equal(rows[1].text.string, 'Use <T> with **markers**')
  assert.equal(rows[1].format, 'plain')
  assert.equal(rows[2].format, 'markdown')
})

test('streamResponseToOutline delegates inline formatting to Bike', async () => {
  const userRow = createRow('<user>')
  const outline = new FakeOutline([userRow])

  await streamResponseToOutline(
    outline as any,
    userRow as any,
    makeTokenStream('- **Bold** item')
  )

  const assistantRow = outline.root.children[1]
  const [row] = assistantRow.children

  assert.equal(row.type, 'unordered')
  assert.equal(row.text.string, '**Bold** item')
  assert.equal(row.format, 'markdown')
})

test('streamResponseToOutline preserves HTML-like text as plain text', async () => {
  const userRow = createRow('<user>')
  const outline = new FakeOutline([userRow])

  await streamResponseToOutline(
    outline as any,
    userRow as any,
    makeTokenStream('- <result>**value**</result>')
  )

  const [row] = outline.root.children[1].children
  assert.equal(row.type, 'unordered')
  assert.equal(row.text.string, '<result>**value**</result>')
  assert.equal(row.format, 'plain')
})

test('streamResponseToOutline passes emoji and markdown through without range conversion', async () => {
  const userRow = createRow('<user>')
  const outline = new FakeOutline([userRow])

  await streamResponseToOutline(
    outline as any,
    userRow as any,
    makeTokenStream('The **Irish Wolfhound** 🇮🇪🐺 is bigger than the **Great Dane**')
  )

  const assistantRow = outline.root.children[1]
  const [row] = assistantRow.children

  assert.equal(
    row.text.string,
    'The **Irish Wolfhound** 🇮🇪🐺 is bigger than the **Great Dane**'
  )
  assert.equal(row.format, 'markdown')
})

test('streamResponseToOutline formats list markdown with flags after marker deletion', async () => {
  const userRow = createRow('<user>')
  const outline = new FakeOutline([userRow])

  await streamResponseToOutline(
    outline as any,
    userRow as any,
    makeTokenStream('*   **Tallest:** The **Irish Wolfhound** 🇮🇪🐺. They are giants! 📏')
  )

  const assistantRow = outline.root.children[1]
  const [row] = assistantRow.children

  assert.equal(row.type, 'unordered')
  assert.equal(
    row.text.string,
    '**Tallest:** The **Irish Wolfhound** 🇮🇪🐺. They are giants! 📏'
  )
  assert.equal(row.format, 'markdown')
})

test('streamResponseToOutline removes fenced code rows and marks code lines', async () => {
  const userRow = createRow('<user>')
  const outline = new FakeOutline([userRow])

  async function* tokenStream(): AsyncGenerator<string, void, unknown> {
    yield '```\n'
    yield 'code line\n'
    yield '```\n'
    yield 'after'
  }

  await streamResponseToOutline(outline as any, userRow as any, tokenStream())

  const assistantRow = outline.root.children[1]
  assert.equal(assistantRow.children.length, 2)

  assert.equal(assistantRow.children[0].type, 'code')
  assert.equal(assistantRow.children[0].text.string, 'code line')
  assert.equal(assistantRow.children[0].format, 'plain')

  assert.equal(assistantRow.children[1].type, 'row')
  assert.equal(assistantRow.children[1].text.string, 'after')
})

test('streamResponseToOutline nests rows based on indentation', async () => {
  const userRow = createRow('<user>')
  const outline = new FakeOutline([userRow])

  const markdown = [
    '- Parent',
    '  - Child',
    '    - Grandchild'
  ].join('\n')

  await streamResponseToOutline(outline as any, userRow as any, makeTokenStream(markdown))

  const assistantRow = outline.root.children[1]
  const parent = assistantRow.children[0]

  assert.equal(parent.type, 'unordered')
  assert.equal(parent.text.string, 'Parent')

  const child = parent.children[0]
  assert.equal(child.type, 'unordered')
  assert.equal(child.text.string, 'Child')

  const grandchild = child.children[0]
  assert.equal(grandchild.type, 'unordered')
  assert.equal(grandchild.text.string, 'Grandchild')
})

function assertDoneAttribute(row: FakeRow): void {
  const done = row.attributes?.done
  assert.ok(done)
  assert.match(done, /\d{4}-\d{2}-\d{2}T/)
}
