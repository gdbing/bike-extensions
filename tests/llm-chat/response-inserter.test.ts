import assert from 'node:assert/strict'
import { streamResponseToOutline } from '../../src/llm-chat.bkext/app/response-inserter'
import { FakeOutline, FakeRow, createRow } from './response-outline'
import { test } from './test-harness'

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

test('streaming responses stay in the message heading container', async () => {
  const outerHeading = createRow('Outer', undefined, 'heading')
  const conversationHeading = createRow('Conversation', outerHeading, 'heading')
  const userRow = createRow('<user>', conversationHeading)
  const promptRow = createRow('Prompt', userRow)
  const followingRow = createRow('Following row', conversationHeading)
  userRow.children.push(promptRow)
  conversationHeading.children.push(userRow, followingRow)
  outerHeading.children.push(conversationHeading)
  const outline = new FakeOutline([outerHeading])

  await streamResponseToOutline(
    outline as any,
    promptRow as any,
    makeTokenStream('Nested reply')
  )

  assert.equal(outline.root.children.length, 1)
  assert.deepEqual(
    conversationHeading.children.map(row => row.text.string),
    ['<user>', '<assistant>', 'Following row']
  )
  assert.equal(conversationHeading.children[1].children[0].text.string, 'Nested reply')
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

test('streamResponseToOutline nests reasoning before the final answer', async () => {
  const userRow = createRow('<user>')
  const outline = new FakeOutline([userRow])

  await streamResponseToOutline(
    outline as any,
    userRow as any,
    makeTokenStream('<reasoning>\n\tCheck one\n\tCheck two\nFinal answer'),
    '<gpt-5.6-sol>'
  )

  const assistantRow = outline.root.children[1]
  assert.equal(assistantRow.text.string, '<gpt-5.6-sol>')
  assert.deepEqual(
    assistantRow.children.map(row => row.text.string),
    ['<reasoning>', 'Final answer']
  )
  assert.deepEqual(
    assistantRow.children[0].children.map(row => row.text.string),
    ['Check one', 'Check two']
  )
})
