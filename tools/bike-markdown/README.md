# Bike ↔ Markdown

A standalone converter between native `.bike` files and ordinary Markdown.
It interprets outline indentation as heading depth. It does not use Bike's
built-in Markdown or former `.bikemd` file conversion.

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

## Conversion rules

| Bike | Markdown |
| --- | --- |
| Heading row | `#` through `######`, according to effective indentation |
| Body row | One paragraph; body indentation does not add Markdown indentation |
| Strong, emphasis, code, link | `**bold**`, `*italic*`, backticks, inline links |
| Strikethrough | `~~text~~` |
| Unordered / ordered rows | Dash / numbered list items |
| Task row | `- [ ]` or `- [x]` |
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
The outermost heading must be level one (`#` or standalone `<h1>`). Documents
starting at `##` or deeper are rejected because Bike discards extra indentation
on top-level rows. Skipped levels beneath an existing heading are supported;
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

Unsupported content produces an error instead of being silently discarded:

- Markdown tables and footnotes.
- Bike Note rows, highlights and unrecognized inline formatting.
- Headings deeper than six levels.
- Headings inside lists or quotes whose absolute level cannot fit beneath the
  containing Bike row. For example, a level-one heading inside a quote cannot
  also occupy outline level one.
- List children that skip indentation levels, or consecutive sibling list
  items with different relative indentation. Nest these beneath an explicit
  parent list item before exporting.
- Inline formatting or adjacent block boundaries that Markdown cannot
  faithfully represent.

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
the individual parsers and writers. Its conversion code does not use Node's
filesystem or Bike APIs. A future Bike extension can adapt live rows to the
same `OutlineRow` model without changing the conversion rules. Only the CLI
and verification scripts require Node/macOS APIs.
