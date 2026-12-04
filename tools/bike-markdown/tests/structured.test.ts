import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { bikeToMarkdown, markdownToBike, parseBike, type OutlineRow } from '../index.js'

/*
 * Structured mode (`{ structured: true }`, CLI `--structured`) keeps Bike's outline instead of
 * mapping indentation to heading depth:
 * - one line per row, no blank lines added between rows
 * - each row is indented one tab per level of effective indentation, so data-indent="2" adds two tabs;
 *   where a shallower line above would otherwise adopt the row, it also gets {indent=2}
 * - the row type is a Markdown prefix (`# `, `- `, `1. `, `- [ ] `, `> `); headings always use one `#`
 * - row attributes become a trailing Pandoc-style block, `{key=value other="with spaces"}`, as in
 *   Bike's own Markdown format; `- [x]` already means status done, so it needs no block
 * - consecutive code rows sit inside a fence at their own indentation; the fence carries the
 *   language, and code lines carry only their other attributes
 * The default mode is unchanged; conversion.test.ts covers it.
 */

const structured = { structured: true, strict: true } as const

function bike(rows: string): string {
  return `<?xml version="1.0"?><html><head/><body><ul>${rows}</ul></body></html>`
}

function row(text: string, type = 'body', children = '', attributes = ''): string {
  return `<li data-type="${type}" ${attributes}><p>${text}</p>${children ? `<ul>${children}</ul>` : ''}</li>`
}

function toStructured(source: string): string {
  return bikeToMarkdown(source, structured)
}

function fromStructured(markdown: string): OutlineRow[] {
  return parseBike(markdownToBike(markdown, structured))
}

/** Bike -> structured Markdown -> Bike keeps every row, and the Markdown is stable. */
function assertStructuredRoundTrip(source: string): void {
  const markdown = toStructured(source)
  assert.deepEqual(fromStructured(markdown), parseBike(source), markdown)
  assert.equal(toStructured(markdownToBike(markdown, structured)), markdown)
}

const fixtures = 'tools/bike-markdown/tests/fixtures'
const native = readFileSync(`${fixtures}/writing.bike`, 'utf8')
const structuredFixture = readFileSync(`${fixtures}/writing-structured.md`, 'utf8').replace(/\n*$/, '\n')

test('structured export of the representative fixture matches writing-structured.md', () => {
  assert.equal(bikeToMarkdown(native, structured), structuredFixture)
})

test('structured import of the fixture rebuilds the Bike outline', () => {
  assert.deepEqual(fromStructured(structuredFixture), parseBike(native))
  assert.equal(toStructured(markdownToBike(structuredFixture, structured)), structuredFixture)
})

test('each row is one line, indented one tab per level, with no blank lines added', () => {
  const source = bike(row('Parent', 'body', row('Child', 'body', row('Grandchild'))) + row('Sibling'))
  assert.equal(toStructured(source), 'Parent\n\tChild\n\t\tGrandchild\nSibling\n')
  assertStructuredRoundTrip(source)
})

test('headings use a single # at every depth; nesting comes from tabs', () => {
  const source = bike(row('Top', 'heading', row('Child', 'heading', row('Text') + row('Grandchild', 'heading'))))
  assert.equal(toStructured(source), '# Top\n\t# Child\n\t\tText\n\t\t# Grandchild\n')
  assertStructuredRoundTrip(source)
  const rows = fromStructured('Body\n\t# Heading under a paragraph\n')
  assert.equal(rows[0].type, 'body')
  assert.equal(rows[0].children[0].type, 'heading')
})

test('extra Bike indentation is kept as extra tabs', () => {
  const source = bike(row('Parent', 'heading', row('Skipped', 'heading', row('Child'), 'data-indent="2"') + row('Normal')))
  assert.equal(toStructured(source), '# Parent\n\t\t# Skipped\n\t\t\tChild\n\tNormal\n')
  assertStructuredRoundTrip(source)
  const topLevel = bike(row('Starts at level two', 'heading', row('Child'), 'data-indent="2"'))
  assert.equal(toStructured(topLevel), '\t# Starts at level two\n\t\tChild\n')
  assertStructuredRoundTrip(topLevel)
  assertStructuredRoundTrip(bike(row('Body', 'body', row('Deep', 'body', row('Deeper', 'body', '', 'data-indent="2"'), 'data-indent="4"'))))
  const imported = fromStructured('A\n\t\t\tB\n\t\t\tC\n\tD\n')
  assert.deepEqual(imported[0].children.map(child => child.indent), [3, 3, 1])
  assert.equal(fromStructured('\t\tTop\n')[0].indent, 3)
  // After a shallower sibling, extra tabs alone would read as a child of that sibling.
  const afterSibling = bike(row('Parent', 'heading', row('Sibling', 'body', row('Nephew')) + row('Skipped', 'heading', row('Child'), 'data-indent="2"')))
  assert.equal(toStructured(afterSibling), '# Parent\n\tSibling\n\t\tNephew\n\t\t# Skipped {indent=2}\n\t\t\tChild\n')
  assertStructuredRoundTrip(afterSibling)
  assertStructuredRoundTrip(bike(row('Parent', 'heading', row('Deep sibling', 'body', '', 'data-indent="3"') + row('Skipped', 'body', '', 'data-indent="2"'))))
  assertStructuredRoundTrip(bike(row('Parent', 'body', row('A') + row('code()', 'code', '', 'data-indent="2"'))))
  assertStructuredRoundTrip(bike(row('') + row('Indented top level', 'heading', '', 'data-indent="2"')))
})

test('nesting has no depth limit', () => {
  let rows = row('Level 10', 'heading')
  for (let level = 9; level >= 1; level--) rows = row(`Level ${level}`, 'heading', rows)
  const markdown = toStructured(bike(rows))
  assert.equal(markdown.trimEnd().split('\n').at(-1), `${'\t'.repeat(9)}# Level 10`)
  assertStructuredRoundTrip(bike(rows))
})

test('blank rows are kept as spacing at their own indentation', () => {
  const source = bike(row('A') + row('') + row('B', 'body', row('') + row('C') + row('')) + row(''))
  assert.equal(toStructured(source), 'A\n\nB\n\t\n\tC\n\t\n\n')
  assertStructuredRoundTrip(source)
  assertStructuredRoundTrip(bike(row('', 'body', row('Child of a blank row')) + row('After')))
  // Editors often strip trailing tabs. A bare blank line takes the depth of the next non-blank line
  // (top level at the end of the file), so it never becomes a parent.
  const shape = (rows: OutlineRow[]): unknown[] => rows.map(item =>
    [item.content.length ? (item.content[0] as { value: string }).value : '', ...(item.children.length ? [shape(item.children)] : [])])
  assert.deepEqual(shape(fromStructured('Plan\n\tOne\n\n\tTwo\n\nNext\n')),
    [['Plan', [['One'], [''], ['Two']]], [''], ['Next']])
  assert.deepEqual(shape(fromStructured('Plan\n\n\tChild\n')), [['Plan', [[''], ['Child']]]])
})

test('lists keep body continuations and nested items as child rows', () => {
  const source = bike(row('Point', 'unordered', row('Continuation') + row('Nested', 'unordered')) + row('Second', 'unordered'))
  assert.equal(toStructured(source), '- Point\n\tContinuation\n\t- Nested\n- Second\n')
  assertStructuredRoundTrip(source)
  const ordered = bike(row('One', 'ordered', row('Nested one', 'ordered')) + row('Two', 'ordered'))
  assert.equal(toStructured(ordered), '1. One\n\t1. Nested one\n2. Two\n')
  assertStructuredRoundTrip(ordered)
})

test('quotes are one row per line and nest with tabs', () => {
  const source = bike(row('A quotation.', 'quote', row('Nested.', 'quote')) + row('Another.', 'quote'))
  assert.equal(toStructured(source), '> A quotation.\n\t> Nested.\n> Another.\n')
  assertStructuredRoundTrip(source)
})

test('notes and horizontal rules', () => {
  assert.equal(toStructured(bike(row('A note', 'note') + row('', 'hr'))), '<!-- A note -->\n---\n')
  assertStructuredRoundTrip(bike(row('Section', 'heading', row('A <strong>note</strong>', 'note') + row('', 'hr') + row('After'))))
})

test('tasks follow the current Bike @status spec', () => {
  assert.equal(toStructured(bike(row('Todo', 'task'))), '- [ ] Todo\n')
  assert.equal(toStructured(bike(row('Explicit todo', 'task', '', 'data-status="todo"'))), '- [ ] Explicit todo {status=todo}\n')
  assert.equal(toStructured(bike(row('Done', 'task', '', 'data-status="done"'))), '- [x] Done\n')
  assert.equal(toStructured(bike(row('Started', 'task', '', 'data-status="started"'))), '- [ ] Started {status=started}\n')
  assert.equal(toStructured(bike(row('Dropped', 'task', '', 'data-status="canceled"'))), '- [ ] Dropped {status=canceled}\n')
  // Pre-@status documents marked completion with data-done; it reads as the current spec.
  assert.equal(toStructured(bike(row('Old', 'task', '', 'data-done="2024-05-01T10:00:00Z"'))), '- [x] Old\n')
  const imported = fromStructured('- [x] Checked\n- [ ] Open\n- [ ] Started {status=started}\n')
  assert.deepEqual(imported.map(item => item.attributes), [{ status: 'done' }, {}, { status: 'started' }])
  for (const status of ['todo', 'started', 'canceled', 'done']) {
    assertStructuredRoundTrip(bike(row('Task', 'task', row('Subtask', 'task'), `data-status="${status}"`)))
  }
})

test('row attributes become a trailing Pandoc-style block and come back', () => {
  const source = bike(row('Text', 'body', '', 'data-created="2026-12-01T10:00:00Z" data-flag=""'))
  assert.equal(toStructured(source), 'Text {created=2026-12-01T10:00:00Z flag=""}\n')
  assertStructuredRoundTrip(source)
  assert.equal(toStructured(bike(row('Spaced', 'body', '', 'data-label="two words"'))), 'Spaced {label="two words"}\n')
  assertStructuredRoundTrip(bike(row('Odd values', 'body', '', 'data-title="a {b} c" data-close="}" data-quote="say &quot;hi&quot;" data-eq="a=b"')))
  assertStructuredRoundTrip(bike(row('', 'body', '', 'data-only="attribute"')))
})

test('code rows sit inside a fence at their own indentation, unescaped', () => {
  const plain = bike(row('  a &lt; b', 'code') + row('', 'code') + row('\tend', 'code'))
  assert.equal(toStructured(plain), '```\n  a < b\n\n\tend\n```\n')
  assertStructuredRoundTrip(plain)
  const nested = bike(row('Section', 'heading', row('const a = 1', 'code', '', 'data-md-code-language="ts"') +
    row('', 'code', '', 'data-md-code-language="ts"') + row('After')))
  assert.equal(toStructured(nested), '# Section\n\t```ts\n\tconst a = 1\n\t\n\t```\n\tAfter\n')
  assertStructuredRoundTrip(nested)
  const meta = bike(row('x', 'code', '', 'data-md-code-language="ts" data-md-code-meta="title=&quot;demo&quot;"'))
  assert.equal(toStructured(meta), '```ts title="demo"\nx\n```\n')
  assertStructuredRoundTrip(meta)
  // Rows with different languages start a new fence.
  assert.equal(toStructured(bike(row('a', 'code', '', 'data-md-code-language="js"') + row('b', 'code', '', 'data-md-code-language="py"'))),
    '```js\na\n```\n```py\nb\n```\n')
  assertStructuredRoundTrip(bike(row('one', 'code', '', 'data-md-code-block="1"') + row('two', 'code', '', 'data-md-code-block="2"')))
  assertStructuredRoundTrip(bike(row('code()', 'code', row('Child of a code row'))))
  assertStructuredRoundTrip(bike(row('trailing spaces   ', 'code', '', 'data-md-code-block="1"') + row('  ', 'code', '', 'data-md-code-block="1"')))
  assertStructuredRoundTrip(bike(row('```', 'code') + row('if (x) {', 'code') + row('x {key=value}', 'code') + row('\t\tdeep', 'code') + row('}', 'code')))
})

test('inline formatting uses ordinary Markdown and a row never spans lines', () => {
  const source = bike(row('A <em>b</em> <strong>c</strong> <code>d</code> <s>e</s> <a href="https://example.com">f</a> <mark>g</mark>'))
  assert.equal(toStructured(source), 'A *b* **c** `d` ~~e~~ [f](https://example.com) <mark>g</mark>\n')
  assertStructuredRoundTrip(source)
  const hardBreak = bike(row('Hard\nbreak', 'body', row('Child')))
  assert.equal(toStructured(hardBreak).trimEnd().split('\n').length, 2)
  assertStructuredRoundTrip(hardBreak)
})

test('text that looks like structure or tags stays literal', () => {
  const literals = ['# not a heading', '- not a list', '+ not a list', '1. not ordered', '> not a quote', '[ ] not a task',
    '```', '---', '&lt;!-- not a note --&gt;', '\tleading tab', '  leading spaces', 'trailing space ',
    'Ends with {key=value}', 'Ends with {#id .class}', 'Ends with {}', 'function() {', '{', '\\# backslash', '\\{key=value}']
  assertStructuredRoundTrip(bike(literals.map(text => row(text)).join('')))
  assertStructuredRoundTrip(bike(row('Parent', 'heading', literals.map(text => row(text)).join(''))))
  assertStructuredRoundTrip(bike(row('Literal {status=done}', 'task')))
  // Plain URLs in Bike text are not links, even though GFM would read them as links.
  assertStructuredRoundTrip(bike(row('See https://example.com and www.example.com or me@example.com') +
    row('&lt;a href="https://example.com"&gt;HTML&lt;/a&gt;', 'body', '', 'data-md-html="block"') +
    row('<a href="https://example.com">https://example.com</a>')))
  assertStructuredRoundTrip(bike(row('Literal {a=b}', 'body', '', 'data-real="attribute"')))
})

test('documents re-saved by current Bike convert in structured mode', () => {
  const source = `<?xml version="1.0" encoding="UTF-8"?>
<html>
  <head>
    <meta charset="utf-8"/>
    <script id="outline-metadata" type="text/json">{"ignore-words":["Bike"]}</script>
  </head>
  <body>
    <ul id="c43J5daN">
      <li id="aR3" data-type="heading" data-created="2026-12-01T10:00:00Z">
        <p>Project Notes</p>
        <ul>
          <li id="bX7">
            <p/>
          </li>
          <li id="cT2" data-type="task" data-status="started">
            <p>A task in progress</p>
          </li>
        </ul>
      </li>
    </ul>
  </body>
</html>`
  assert.equal(toStructured(source), '# Project Notes {created=2026-12-01T10:00:00Z}\n\t\n\t- [ ] A task in progress {status=started}\n')
})

test('structured import never refuses malformed input', () => {
  const inputs = [
    'A\n\t\t\tOver-indented child\n',
    'A\n    Spaces instead of a tab\n',
    'A\n  \tMixed indentation\n',
    '\tStarts indented\n',
    '```js\nunclosed fence\n',
    '\t```\n\tclosed at the wrong depth\n```\n',
    '- [x] Contradiction {status=started}\n',
    'Broken attributes {key="unclosed}\n',
    'Not attributes {just some words}\n',
    '# Default-mode Markdown\n\nParagraph\n\n- Item\n\n  Continuation\n\n| A | B |\n| - | - |\n| 1 | 2 |\n',
    '',
    '\n\n\n'
  ]
  for (const input of inputs) {
    const warnings: string[] = []
    const output = markdownToBike(input, { structured: true, warn: message => warnings.push(message) })
    assert.ok(parseBike(output), input)
  }
  const warnings: string[] = []
  const rows = parseBike(markdownToBike('A\n    B\n', { structured: true, warn: message => warnings.push(message) }))
  assert.equal(rows[0].children[0].content[0].type, 'text')
  assert.ok(warnings.length, 'expected a warning for space indentation')
  const overIndented = parseBike(markdownToBike('A\n\t\t\tB\n', { structured: true }))
  assert.equal(overIndented.length, 1)
  assert.deepEqual(overIndented[0].children[0].content, [{ type: 'text', value: 'B' }])
})

test('default mode is unaffected by the structured option existing', () => {
  assert.equal(bikeToMarkdown(native, { strict: true }), readFileSync(`${fixtures}/writing.md`, 'utf8'))
  assert.equal(bikeToMarkdown(native, { strict: true, structured: false }), readFileSync(`${fixtures}/writing.md`, 'utf8'))
})
