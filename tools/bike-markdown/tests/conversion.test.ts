import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import { bikeToMarkdown, Diagnostics, markdownToBike, parseBike, parseMarkdown, writeBike, writeMarkdown } from '../index.js'

function bike(rows: string): string {
  return `<?xml version="1.0"?><html><head/><body><ul>${rows}</ul></body></html>`
}

function row(text: string, type = 'body', children = '', attributes = ''): string {
  return `<li data-type="${type}" ${attributes}><p>${text}</p>${children ? `<ul>${children}</ul>` : ''}</li>`
}

function markdownTree(markdown: string): unknown {
  const tree = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })
  return JSON.parse(JSON.stringify(tree, (key, value) => key === 'position' ? undefined : value))
}

/** Converts with strict mode on, so any fallback or failed output check fails the test. */
function assertMarkdownRoundTrip(markdown: string): void {
  const converted = bikeToMarkdown(markdownToBike(markdown, { strict: true }), { strict: true })
  assert.deepEqual(markdownTree(converted), markdownTree(markdown), converted)
}

test('heading gaps use data-indent relative to the parent', () => {
  const source = bike(row('row one', 'heading',
    row('row three', 'heading', '', 'data-indent="2"') +
    row('abcd', 'body', row('efg', 'heading', '', 'data-indent="3"') +
      row('hijk', 'heading', '', 'data-indent="2"') + row('lmnop', 'heading'))))
  assert.equal(bikeToMarkdown(source), '# row one\n\n### row three\n\nabcd\n\n##### efg\n\n#### hijk\n\n### lmnop\n')
  const imported = parseMarkdown('# A\n\n### B\n\nText\n\n## C\n\n# D\n')
  assert.equal(imported[0].children[0].indent, 2)
  assert.equal(imported[0].children[0].children[0].type, 'body')
  assert.equal(imported[0].children[1].indent, 1)
  assert.equal(imported[1].type, 'heading')
  assertMarkdownRoundTrip('# Starts at one\n\n### Skips two\n\nText\n\n## Back to two\n')
})

test('HTML headings organize sections while preserving literal tags and attributes', () => {
  const markdown = '<p>Introduction</p>\n\n<h1 align="center">Mochi Diffusion</h1>\n\n## Features\n\nText\n\n### Details\n\nMore\n\n## Downloads\n'
  const rows = parseMarkdown(markdown)
  assert.equal(rows[0].type, 'body')
  assert.equal(rows[1].type, 'heading')
  assert.equal(rows[1].indent, 1)
  assert.deepEqual(rows[1].content, [{ type: 'text', value: '<h1 align="center">Mochi Diffusion</h1>' }])
  assert.equal(rows[1].children[0].type, 'heading')
  assertMarkdownRoundTrip(markdown)
  assertMarkdownRoundTrip('# Markdown title\n\n<H3 align=\'center\' title="a > b">A <em>literal</em> title</H3>\n\n#### Details\n')
  assertMarkdownRoundTrip('<h1>\nMultiline title\n</h1>\n\n## Section\n')
})

test('HTML headings follow outline indentation on export', () => {
  const rows = parseMarkdown('# Parent\n\n<h2 align="center">Child</h2>\n')
  rows[0].children[0].indent = 2
  assert.equal(writeMarkdown(rows), '# Parent\n\n<h3 align="center">Child</h3>\n')
  rows[0].children[0].content = [{ type: 'text', value: '<h2>Broken</h3>' }]
  assert.equal(writeMarkdown(rows), '# Parent\n\n<h2>Broken</h3>\n')
  assert.throws(() => writeMarkdown(rows, new Diagnostics({ strict: true })), /complete HTML heading/)
})

test('HTML heading recognition leaves compound and wrapped HTML blocks literal', () => {
  for (const html of ['<div><h1>Wrapped</h1></div>', '<h1>One</h1>\n<h2>Two</h2>', '<h1>Unclosed', '<h1>Mismatch</h2>']) {
    const rows = parseMarkdown(html)
    assert.equal(rows[0].type, 'body')
    assertMarkdownRoundTrip(html)
  }
  assertMarkdownRoundTrip('# `<h1>Literal code</h1>`\n')
  assertMarkdownRoundTrip('# \\<h1>Literal text\\</h1>\n')
})

test('outermost headings may start below level one using top-level indentation', () => {
  const native = markdownToBike('## First\n\n#### Deeper\n\n## Second\n', { strict: true })
  assert.match(native, /<li data-type="heading" data-indent="2">\s*<p>First<\/p>/)
  for (const source of ['## Missing parent\n', 'Preface\n\n### Missing parent\n', '<h2>Missing parent</h2>\n', '## A\n\n### B\n\n## C\n']) {
    assertMarkdownRoundTrip(source)
  }
  assertMarkdownRoundTrip('No headings are required.\n')
  assertMarkdownRoundTrip('# First\n\n### Skipped level\n\n# Second\n')
})

test('headings deeper than six levels keep adding #s', () => {
  assert.equal(bikeToMarkdown(bike(row('Too <em>deep</em>', 'heading', '', 'data-indent="7"')), { strict: true }), '####### Too *deep*\n')
  const native = markdownToBike('# One\n\n######## Eight\n\nBody\n', { strict: true })
  assert.match(native, /<li data-type="heading" data-indent="7">\s*<p>Eight<\/p>/)
  assertMarkdownRoundTrip('# One\n\n######## Eight\n\nBody\n')
  assertMarkdownRoundTrip('Paragraph with ####### inside.\n')
})

test('Note rows are HTML comments', () => {
  assert.equal(bikeToMarkdown(bike(row('A <strong>note</strong> --> here', 'note')), { strict: true }), '<!-- A **note** --&gt; here -->\n')
  const native = markdownToBike('Text\n\n<!-- A **note** -->\n', { strict: true })
  assert.match(native, /<li data-type="note">\s*<p>A <strong>note<\/strong><\/p>/)
  assertMarkdownRoundTrip('Text\n\n<!-- A **note** -->\n\n- Item\n\n  <!-- In a list -->\n')
  assertMarkdownRoundTrip('<!-- multi\nline -->\n')
})

test('body nesting produces separate paragraphs and never implicit bullets', () => {
  const source = bike(row('Parent', 'body', row('Child', 'body', row('Deep'), 'data-indent="3"')))
  assert.equal(bikeToMarkdown(source), 'Parent\n\nChild\n\nDeep\n')
})

test('headings are actual row types, not literal hash prefixes', () => {
  const converted = bikeToMarkdown(bike(row('# literal text')))
  assert.equal(fromMarkdown(converted).children[0].type, 'paragraph')
})

test('formatting, escaping, links and Unicode survive conversion', () => {
  assertMarkdownRoundTrip('# A **bold** title\n\n*Italic*, **bold**, ***both***, ~~gone~~, `a*b`, and [a **link**](https://example.com/a?q=1&b=2 "Title").\n\nLiteral \\*stars\\*, \\# hashes, & <https://example.com>, café 😀.\n')
  assertMarkdownRoundTrip('A hard break\\\nnext line.\n')
  assertMarkdownRoundTrip('`` a ` b ``\n')
  const imported = markdownToBike('A & B < C\n')
  assert.match(imported, /A &amp; B &lt; C/)
  assert.equal(bikeToMarkdown(bike(row('<strong>one</strong><strong>two</strong>'))), '**onetwo**\n')
  assert.equal(bikeToMarkdown(bike(row('<em>one</em><em>two</em>'))), '*onetwo*\n')
  assert.equal(bikeToMarkdown(bike(row('<a href="https://example.com"><strong><span title="Title">Link</span></strong></a>'))),
    '[**Link**](https://example.com "Title")\n')
  assert.equal(bikeToMarkdown(bike(row('Hard\nbreak'))), 'Hard\\\nbreak\n')
})

test('reference links resolve to ordinary inline links', () => {
  assert.equal(bikeToMarkdown(markdownToBike('[Guide][bike]\n\n[bike]: https://example.com "Title"\n')),
    '[Guide](https://example.com "Title")\n')
})

test('soft-wrapped Markdown becomes one Bike paragraph', () => {
  const rows = parseMarkdown('A wrapped\nparagraph.\n\nNext paragraph.\n')
  assert.deepEqual(rows[0].content, [{ type: 'text', value: 'A wrapped paragraph.' }])
  assert.equal(rows.length, 2)
})

test('lists nest beneath section headings without extra list levels', () => {
  assertMarkdownRoundTrip('# Title\n\n## Section\n\n- One\n  - Nested\n    1. Numbered child\n  - Second child\n- Two\n')
  assertMarkdownRoundTrip('3. Three\n4. Four\n\n   Continuation paragraph.\n\n   ```js\n   code()\n   ```\n\n5. Five\n')
  assertMarkdownRoundTrip('- [ ] Todo\n- [x] Done\n- Ordinary\n')
  assertMarkdownRoundTrip('4. [x] Done\n5. [ ] Todo\n')
  assertMarkdownRoundTrip('-\n- Nonempty\n')
})

test('quotes contain paragraphs, nested quotes, lists, and code', () => {
  assertMarkdownRoundTrip('> First paragraph.\n>\n> Second paragraph.\n>\n> > Nested.\n>\n> - Item\n> - Another\n>\n> ```\n> code\n> ```\n')
  assertMarkdownRoundTrip('>\n')
  assert.equal(bikeToMarkdown(bike(row('First', 'quote') + row('Second', 'quote'))), '> First\n>\n> Second\n')
})

test('consecutive code rows form a fenced block preserving blank lines and whitespace', () => {
  const source = bike(row('  a &lt; b', 'code') + row('', 'code') + row('\tend', 'code'))
  assert.equal(bikeToMarkdown(source), '```\n  a < b\n\n\tend\n```\n')
  assertMarkdownRoundTrip('```ts title="demo"\n  const a = `hi`\n\n\tend\n\n```\n')
  assertMarkdownRoundTrip('````md\n```\n````\n')
  assertMarkdownRoundTrip('```\n```\n')
  assertMarkdownRoundTrip('```js\none\n```\n\n```js\ntwo\n```\n')
})

test('horizontal rules and blank organizational rows', () => {
  assertMarkdownRoundTrip('Before\n\n---\n\nAfter\n')
  assert.equal(bikeToMarkdown(bike(row('') + row('Text') + row(''))), 'Text\n')
  assert.equal(bikeToMarkdown(bike('')).trim(), '')
})

test('unsupported span attributes are dropped with a warning, keeping their text', () => {
  const warnings: string[] = []
  const source = bike(row('A <span data-x="1"><strong>bold</strong> word</span> and <span data-x="2" color="red">more</span>.'))
  assert.equal(bikeToMarkdown(source, { warn: message => warnings.push(message) }), 'A **bold** word and more.\n')
  assert.deepEqual(warnings, [
    'Dropped Bike text attribute "data-x", which has no Markdown equivalent; kept its text. (2 times)',
    'Dropped Bike text attribute "color", which has no Markdown equivalent; kept its text.'
  ])
  assert.equal(bikeToMarkdown(bike(row('<span md-image="true" data-x="1">![Alt](a.png)</span>'))), '![Alt](a.png)\n')
  assert.equal(bikeToMarkdown(bike(row('<span title="Orphan">text</span>'))), 'text\n')
  assert.throws(() => bikeToMarkdown(source, { strict: true }), /Dropped Bike text attribute "data-x"/)
})

test('content Markdown cannot represent falls back instead of failing', () => {
  const cases: [string, string][] = [
    [bike(row('<mark>highlight <strong>bold</strong></mark>')), '<mark>highlight **bold**</mark>\n'],
    [bike(row('a<code/>b')), 'ab\n'],
    [bike(row('<code>x <strong>y</strong></code>')), '`x y`\n'],
    [bike(row('Unknown', 'future-type')), 'Unknown\n'],
    [bike(row('Invalid', 'heading', '', 'data-indent="0"')), '# Invalid\n'],
    [bike(row('Rule text', 'hr')), 'Rule text\n\n---\n'],
    [bike(row('<a>no destination</a>')), 'no destination\n'],
    [bike(row('<u>under</u>lined')), 'underlined\n'],
    [bike(row('Item', 'unordered', row('Skipped', 'unordered', '', 'data-indent="2"'))), '- Item\n  - Skipped\n'],
    [bike(row('A', 'unordered') + row('B', 'unordered', '', 'data-indent="2"')), '- A\n- B\n'],
    [bike(row('One', 'ordered', '', 'data-md-list-start="x"')), '1. One\n'],
    ['<html><body>Stray <ul><li><p>Text</p><p>More</p></li></ul></body></html>', 'Text\\\nMore\n'],
    ['Not an outline', '']
  ]
  for (const [source, expected] of cases) {
    const warnings: string[] = []
    assert.equal(bikeToMarkdown(source, { warn: message => warnings.push(message) }).trim(), expected.trim(), source)
    if (!/<mark>|<code\/>|"hr"/.test(source)) {
      assert.ok(warnings.length, `expected a warning for ${source}`)
      assert.throws(() => bikeToMarkdown(source, { strict: true }), Error, source)
    }
  }
  const table = '| A | B |\n| --- | --- |\n| C | D |\n'
  assert.match(markdownToBike(table), /<li data-md-html="block">/)
  assert.equal(bikeToMarkdown(markdownToBike(table)), table)
  assert.equal(bikeToMarkdown(markdownToBike('Note[^a].\n\n[^a]: Footnote\n')), 'Note[^a].\n\n[^a]: Footnote\n')
  assert.equal(bikeToMarkdown(markdownToBike('- Item\n\n  | A |\n  | - |\n  | B |\n')), '- Item\n\n  | A |\n  | - |\n  | B |\n')
  assert.equal(bikeToMarkdown(markdownToBike('> # Heading\n')), '> ## Heading\n')
  assert.equal(bikeToMarkdown(markdownToBike('> ## Heading\n', { strict: true }), { strict: true }), '> ## Heading\n')
  assert.throws(() => markdownToBike(table, { strict: true }), /table/)
  assert.throws(() => markdownToBike('> # Heading', { strict: true }), /Nested a level 1 heading/)
})

test('inline HTML stays literal in Bike and is emitted verbatim as Markdown HTML', () => {
  const markdown = 'Before <span class="note">**bold** & text</span> after <br> end.\n'
  const native = markdownToBike(markdown)
  assert.match(native, /<span md-html="true">&lt;span class=&quot;note&quot;&gt;<\/span>/)
  assert.doesNotMatch(native, /<span class="note">/)
  assertMarkdownRoundTrip(markdown)
  assertMarkdownRoundTrip('# Heading <small>aside</small>\n\n- Item <kbd>Enter</kbd>\n\n> Text <!-- comment --> here.\n')
  assertMarkdownRoundTrip('A <span\nclass="x">multiline tag</span>.\n')
})

test('HTML blocks preserve literal tags, whitespace, comments and script content', () => {
  const markdown = '<p align="center">\n<img height="256" src="image.png" />\n</p>\n\n<h1 align="center">Title</h1>\n\n<!-- note\n\n  with blank lines -->\n\n<script>\nif (a < b) console.log("&amp;");\n</script>\n\n## Section\n\nNormal text.\n'
  const native = markdownToBike(markdown)
  assert.match(native, /data-md-html="block"/)
  assert.match(native, /&lt;script&gt;/)
  assert.doesNotMatch(native, /<script>/)
  assertMarkdownRoundTrip(markdown)
  assertMarkdownRoundTrip('> <div>\n> quoted\n> </div>\n\n- Item\n\n  <div>list HTML</div>\n')
})

test('literal tag text and code are kept distinct from raw Markdown HTML', () => {
  assertMarkdownRoundTrip('Escaped \\<span> and `<span>`.\n')
  assertMarkdownRoundTrip('```html\n<div>code</div>\n```\n')
  const markdown = bikeToMarkdown(bike(row('&lt;span&gt;')))
  assert.equal(fromMarkdown(markdown).children[0].type, 'paragraph')
  assert.match(markdown, /\\</)
})

test('Markdown images remain editable syntax in Bike and survive export', () => {
  const markdown = '![Screenshot](.github/images/screenshot.png)\n'
  const native = markdownToBike(markdown)
  assert.match(native, /<span md-image="true">!\[Screenshot\]\(\.github\/images\/screenshot.png\)<\/span>/)
  assert.doesNotMatch(native, /<img/)
  assertMarkdownRoundTrip(markdown)
  assertMarkdownRoundTrip('Before ![Alt & text](https://example.com/a.png?x=1&y=2 "Title") after.\n')
  assertMarkdownRoundTrip('- ![List](list.png)\n\n> ![Quoted](quote.png)\n')
  assertMarkdownRoundTrip('[![Linked image](image.png)](https://example.com)\n')
  assertMarkdownRoundTrip('![](empty-alt.png) ![a \\[bracket\\]](<image with spaces.png>)\n')
  assertMarkdownRoundTrip('Literal \\![escaped](image.png) and `![code](image.png)`.\n')
  const edited = native.replace('screenshot.png', 'edited.png')
  assert.equal(bikeToMarkdown(edited), '![Screenshot](.github/images/edited.png)\n')
  assert.equal(bikeToMarkdown(native.replace('![Screenshot]', 'Screenshot')), 'Screenshot(.github/images/screenshot.png)\n')
  assert.throws(() => bikeToMarkdown(native.replace('![Screenshot]', 'Screenshot'), { strict: true }), /no longer valid/)
})

test('reference images resolve to inline syntax with their title preserved', () => {
  const markdown = '![Screenshot][shot]\n\n[shot]: image.png "Caption"\n'
  assert.equal(bikeToMarkdown(markdownToBike(markdown)), '![Screenshot](image.png "Caption")\n')
})

test('native serialization preserves structure and escapes attributes', () => {
  const rows = parseMarkdown('# Heading\n\n### Child\n\n[Link](https://example.com?a=1&b=2 "a & b")\n')
  assert.deepEqual(parseBike(writeBike(rows)), rows)
})

test('representative fixture has stable canonical Markdown', () => {
  const markdown = readFileSync('tools/bike-markdown/tests/fixtures/writing.md', 'utf8')
  const native = readFileSync('tools/bike-markdown/tests/fixtures/writing.bike', 'utf8')
  assert.equal(bikeToMarkdown(native, { strict: true }), markdown)
  assertMarkdownRoundTrip(markdown)
  assert.equal(writeMarkdown(parseBike(markdownToBike(markdown))), markdown)
})

test('tasks follow the current Bike @status spec', () => {
  assert.equal(bikeToMarkdown(bike(row('Done', 'task', '', 'data-status="done"')), { strict: true }), '- [x] Done\n')
  for (const status of ['todo', 'started', 'canceled']) {
    assert.equal(bikeToMarkdown(bike(row('Open', 'task', '', `data-status="${status}"`))), '- [ ] Open\n')
  }
  // Pre-@status documents marked completion with data-done.
  assert.equal(bikeToMarkdown(bike(row('Legacy', 'task', '', 'data-done="2024-05-01T10:00:00Z"'))), '- [x] Legacy\n')
  const native = markdownToBike('- [x] Done\n- [ ] Todo\n', { strict: true })
  assert.match(native, /<li data-type="task" data-status="done">\s*<p>Done<\/p>/)
  assert.doesNotMatch(native, /data-done/)
  assert.match(native, /<li data-type="task">\s*<p>Todo<\/p>/)
  assertMarkdownRoundTrip('- [x] Done\n- [ ] Todo\n')
})

test('documents re-saved by current Bike convert without fallbacks', () => {
  const source = `<?xml version="1.0" encoding="UTF-8"?>
<html>
  <head>
    <meta charset="utf-8"/>
    <script id="outline-metadata" type="text/json">{"ignore-words":["Bike"]}</script>
  </head>
  <body>
    <ul id="c43J5daN">
      <li id="aR3" data-type="heading" data-created="2026-12-01T10:00:00Z" data-modified="2026-12-02T10:00:00Z">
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
  assert.equal(bikeToMarkdown(source, { strict: true }), '# Project Notes\n\n- [ ] A task in progress\n')
  const fixture = readFileSync('tools/bike-markdown/tests/fixtures/writing.bike', 'utf8')
  assert.doesNotThrow(() => parseBike(fixture, new Diagnostics({ strict: true })))
})
