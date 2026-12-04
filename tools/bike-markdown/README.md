# Bike ↔ Markdown

A standalone converter between native `.bike` files and ordinary Markdown.
By default it interprets outline indentation as heading depth; `--structured`
keeps the outline's indentation instead. It does not use Bike's built-in
Markdown or former `.bikemd` file conversion.

The standalone tool lives under `tools/`, outside the extension build's `src/`
search paths. Its Node-based tests must not be bundled into Bike extensions.

## Usage

Run from this repository with Node.js 22 or newer:

```sh
npm run convert -- to-md input.bike -o output.md
npm run convert -- to-bike input.md -o output.bike
```

Existing output files are protected. Add `--force` to replace a destination.
The converter refuses to overwrite the source, including through a symbolic
link or hard link. Conversion errors are reported before the output is opened.

Without `-o`, the result goes to standard output. For pipelines, build once and
invoke the program directly to avoid npm's own status messages:

```sh
npm run build:bike-markdown
node out/bike-markdown/cli.js to-md input.bike > output.md
cat input.md | node out/bike-markdown/cli.js to-bike - > output.bike
```

Shell redirection uses the shell's overwrite behavior. Prefer `-o` when you want
the converter's overwrite protection.

## Structured mode

Add `--structured` (or `{ structured: true }` to the library functions) to keep
Bike's outline as it is instead of turning it into an ordinary document:

```sh
npm run convert -- to-md input.bike --structured -o output.md
npm run convert -- to-bike input.md --structured -o output.bike
```

- Each row is one line, and no blank lines are added between rows.
- Rows are indented one tab per level of effective indentation, so a row with
  `data-indent="2"` sits two tabs deeper than its parent. After an earlier
  sibling, such a row also gets `{indent=2}`; otherwise it would read back as a
  child of that sibling.
- The row type is a prefix: `# ` heading (always one `#`), `- ` unordered,
  `1. ` ordered, `- [ ] `/`- [x] ` task, `> ` quote, `<!-- … -->` note, `---`
  rule. Body rows have no prefix. Inline formatting is ordinary Markdown.
- Row attributes become a trailing Pandoc-style block, as in Bike's own
  Markdown format: `Text {created=2026-12-01T10:00:00Z label="two words"}`.
  `- [x]` already means `status=done`, so it needs no block. Text that ends
  with something that looks like a block gets an empty `{}` after it.
- Consecutive code rows sit inside a fence at their own indentation. The
  fence carries the language and metadata; code lines are written verbatim.
- A blank row is a line holding only its indentation tabs. If an editor strips
  the tabs, a bare blank line takes the depth of the next non-blank line. A
  blank row with children is written as `{}`.
- Hard line breaks inside a row are written as `&#10;`.

Import is lenient: space indentation counts four spaces per tab, unknown
Pandoc `#id` and `.class` attributes are dropped, and unclosed fences are
closed at the end, each with a warning. Structured mode round-trips every row,
its type, indentation and attributes; like the default mode, it does not keep
Bike row ids or document metadata.

## Conversion rules

| Bike | Markdown |
| --- | --- |
| Heading row | `#`, `##`, … according to effective indentation; levels past six keep adding `#`s, which Markdown shows as a paragraph |
| Note row | `<!-- comment -->`; on import, a standalone one-line comment becomes a Note row |
| Highlight | Inline `<mark>…</mark>` HTML |
| Table (Markdown) | Kept verbatim as a literal row |
| Body row | One paragraph; body indentation does not add Markdown indentation |
| Strong, emphasis, code, link | `**bold**`, `*italic*`, backticks, inline links |
| Strikethrough | `~~text~~` |
| Unordered / ordered rows | Dash / numbered list items |
| Task row | `- [x]` for `status="done"`, otherwise `- [ ]`; older `data-done` documents read as done |
| Quote row | Blockquote; child quote rows nest |
| Consecutive sibling Code rows | One fenced code block; one line per row |
| Horizontal rule | `---` |

Embedded Markdown HTML is preserved literally. HTML blocks become body rows
containing their original source; inline tags and comments remain literal text
alongside ordinary rich text. The converter does not render or execute this
HTML. It escapes the source in the native Bike XML and marks HTML blocks with
`data-md-html="block"` and inline fragments with a `md-html` text attribute,
so exporting restores the original HTML instead of escaping it as Markdown.
Literal tag text that was escaped or inside code in Markdown stays literal.

A complete, standalone `<h1>` through `<h6>` HTML block becomes a Heading row,
with the literal tags still visible. It organizes subsequent sections just like
a Markdown heading. Export emits the HTML without a `#` prefix, preserving its
attributes (including `align="center"`). If its outline indentation changes,
export updates the opening and closing heading levels. This is marked by
`data-md-html="heading"`. Wrapped headings and blocks containing several HTML
elements remain ordinary literal HTML; put a heading in its own block,
separated by blank lines, to give it structural meaning.

Markdown images appear as editable `![description](destination)` text in Bike,
both on their own and within paragraphs. A `md-image` text attribute lets export
restore image syntax without escaping it as prose. Alt text, destinations and
titles are preserved; reference-style images are expanded to inline syntax.
Images are not fetched or rendered, and relative paths remain unchanged.

The invisible outline root has effective level zero. Each row adds its
`data-indent` value, defaulting to one, to its parent's effective level. Bike's
runtime `row.level` does **not** include this extra indentation.

On import, headings become children of the nearest preceding lower-level
heading. Skipped levels use `data-indent`; no filler rows are inserted.
Headings at any level may start the document. Bike allows extra indentation on
top-level rows, so a document starting at `##` gets a top-level heading row
with `data-indent="2"`. Skipped levels are supported;
documents without headings are also accepted.
Content becomes children of its current heading. On export, ordinary body
children become subsequent paragraphs, while heading levels still count all
their ancestors, including body rows.

Explicit list rows create lists. Child list rows nest, and body children within
an item become continuation paragraphs. Heading indentation does not introduce
extra list levels. Adjacent items of the same ordered/unordered kind form one
list. Ordered-list starting numbers are preserved on import.

Consecutive sibling quote rows become paragraphs in one blockquote, and all
their children remain inside it. On import, the first quoted paragraph becomes
the quote row and the remaining blocks become its children.

Code preserves whitespace, blank lines, language labels and fence metadata.
Imported rows carry `md-code-block`, `md-code-language` and `md-code-meta`
attributes so adjacent separate code blocks stay separate. New hand-written
sibling Code rows with matching attributes form one block.

Markdown soft line wrapping becomes spaces within a single paragraph. Explicit
hard line breaks use literal newlines inside Bike's `<p>` element; Bike 2 drops
`<br/>` when importing native documents. Blank body rows are organizational
spacing and do not produce extra Markdown paragraphs.

## Scope and limits

The output uses CommonMark plus GFM checkboxes, strikethrough and autolinks.
It normalizes marker choices, spacing and link-reference syntax. Markdown is
reparsed after export to check that the writer preserved the intended content.

Conversion is best-effort and does not refuse documents. Content the other
format cannot represent falls back to the closest equivalent, and the CLI
prints one warning per kind of fallback on standard error:

| Content | Fallback |
| --- | --- |
| Unknown Bike row types | Ordinary paragraphs |
| HTML heading rows deeper than six levels | `<h6>` |
| Span attributes and inline tags without a Markdown equivalent | Dropped; text and nested formatting kept |
| Formatting inside inline code; empty inline code | Plain code text; dropped |
| Links with no destination; several titles | Link text only; first title |
| Edited `md-image` or HTML heading rows that are no longer valid | Literal text |
| Horizontal-rule rows with text | The text, then `---` |
| Lists skipping indentation levels or with mismatched sibling indentation | Flattened to the nearest level Markdown can show |
| Markdown tables, footnotes and other unsupported syntax | Kept verbatim as literal rows or text, restored on export |
| Headings inside lists or quotes that cannot keep their level | Nested one level inside the container |

After writing Markdown, the converter reparses it to check that it preserved
the intended content. A mismatch is reported as a converter bug, but the
output is still written.

Pass `--strict` (or `{ strict: true }` to the library functions) to turn every
fallback into an error, in either mode. The tests use strict mode for round trips.

Bike row IDs, document metadata, arbitrary row attributes and editor state do
not survive a Markdown round trip. Internal Bike links retain their literal
URLs; they are not rewritten to Markdown heading anchors. This is document
conversion, not synchronization of existing document identities.

Only `.bike` files contain the small `md-*` attributes used to retain code
block boundaries, ordered-list starts and list spacing. Markdown output has no
Bike-specific metadata.

## Examples and verification

[`tests/fixtures/writing.bike`](tests/fixtures/writing.bike) and
[`tests/fixtures/writing.md`](tests/fixtures/writing.md) are a corresponding
example pair, covering skipped headings, rich text, lists, quotes and code.
[`tests/fixtures/writing-structured.md`](tests/fixtures/writing-structured.md)
is the same outline in structured mode.

```sh
npm run test:bike-markdown
```

To additionally verify parsing and saving through the running Bike 2 beta:

```sh
npm run test:bike-markdown:live
```

This uses Bike's scripting API and temporary in-memory outlines. It does not
edit open documents. The default app path is `/Applications/Bike-2.app`; pass
an alternative path as an argument if necessary.

## Shared library

The library in `index.ts` exports `bikeToMarkdown` and `markdownToBike`, plus
the individual parsers and writers (`parseStructured` and `writeStructured` for
structured mode). Its conversion code does not use Node's
filesystem or Bike APIs. A future Bike extension can adapt live rows to the
same `OutlineRow` model without changing the conversion rules. Only the CLI
and verification scripts require Node/macOS APIs.
