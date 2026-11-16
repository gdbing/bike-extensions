import { fromMarkdown } from 'mdast-util-from-markdown'
import { toMarkdown } from 'mdast-util-to-markdown'
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import type { BlockContent, Definition, Heading, List, ListItem, Nodes, PhrasingContent, Root, RootContent } from 'mdast'
import { Diagnostics, makeRow, rowText, type OutlineRow } from './model.js'
import { validateMarkdownOutput } from './markdown-validation.js'
import { htmlHeadingLevel, setHTMLHeadingLevel } from './html-heading.js'

function listKind(row: OutlineRow): 'ordered' | 'unordered' | undefined {
  if (row.type === 'ordered' || (row.type === 'task' && row.attributes['md-ordered'] === 'true')) return 'ordered'
  if (row.type === 'unordered' || row.type === 'task') return 'unordered'
  return undefined
}

function paragraph(row: OutlineRow): BlockContent {
  return { type: 'paragraph', children: row.content }
}

function sameCodeBlock(a: OutlineRow, b: OutlineRow): boolean {
  return b.type === 'code' && a.indent === b.indent &&
    a.attributes['md-code-block'] === b.attributes['md-code-block'] &&
    a.attributes['md-code-language'] === b.attributes['md-code-language'] &&
    a.attributes['md-code-meta'] === b.attributes['md-code-meta']
}

/** Inline content serialized as Markdown, for literal blocks such as deep headings and note comments. */
function inlineMarkdown(nodes: PhrasingContent[]): string {
  return toMarkdown({ type: 'paragraph', children: nodes }, {
    extensions: [gfmToMarkdown()], emphasis: '*', strong: '*'
  }).trim()
}

const noteComment = /^<!--(?!-?>)([^\n]*?)-->$/

/** Markdown has six heading levels; deeper headings keep adding #s, which Markdown reads as a paragraph. */
const deepHeading = /^(#{7,})[ \t]+/

function deepHeadingDepth(block: RootContent): number | undefined {
  if (block.type !== 'paragraph' || block.children[0]?.type !== 'text') return undefined
  return block.children[0].value.match(deepHeading)?.[1].length
}

function exportRows(rows: OutlineRow[], parentLevel: number, d: Diagnostics, insideList = false): BlockContent[] {
  const blocks: BlockContent[] = []
  for (let index = 0; index < rows.length;) {
    const row = rows[index]
    const level = parentLevel + row.indent
    if (row.type === 'body' && row.attributes['md-html'] === 'block') {
      blocks.push({ type: 'html', value: rowText(row) })
      blocks.push(...exportRows(row.children, level, d, insideList))
      index++
      continue
    }
    const kind = listKind(row)
    if (kind) {
      if (insideList && row.indent !== 1) {
        d.fallback('Flattened a nested list that skips indentation levels; Markdown needs a parent item at each level.', row)
      }
      const items: ListItem[] = []
      let start = Number(row.attributes['md-list-start'] ?? 1)
      if (!Number.isSafeInteger(start) || start < 0 || start > 999999999) {
        d.fallback('Started an ordered list with an invalid start number at 1.', row)
        start = 1
      }
      while (index < rows.length && listKind(rows[index]) === kind) {
        const item = rows[index++]
        if (item.indent !== row.indent) {
          d.fallback('Flattened sibling list items with different indentation into one list.', item)
        }
        const children = exportRows(item.children, parentLevel + item.indent, d, true)
        if (item.content.length) children.unshift(paragraph(item))
        items.push({
          type: 'listItem',
          checked: item.type === 'task' ? Object.hasOwn(item.attributes, 'done') : null,
          spread: item.attributes['md-list-spread'] === 'true' || children.filter(child => child.type === 'paragraph').length > 1,
          children
        })
      }
      const list: List = { type: 'list', ordered: kind === 'ordered', spread: items.some(item => item.spread), children: items }
      if (list.ordered) list.start = start
      blocks.push(list)
      continue
    }
    if (row.type === 'code') {
      const lines: string[] = []
      let last = row
      do {
        last = rows[index++]
        lines.push(rowText(last))
      } while (!last.children.length && index < rows.length && sameCodeBlock(row, rows[index]))
      blocks.push({
        type: 'code', value: lines.join('\n'),
        lang: row.attributes['md-code-language'] ?? null,
        meta: row.attributes['md-code-meta'] ?? null
      })
      blocks.push(...exportRows(last.children, level, d, insideList))
      continue
    }
    if (row.type === 'quote') {
      const children: BlockContent[] = []
      do {
        const quoted = rows[index++]
        if (quoted.content.length) children.push(paragraph(quoted))
        children.push(...exportRows(quoted.children, level, d, insideList))
      } while (index < rows.length && rows[index].type === 'quote' &&
        rows[index].indent === row.indent)
      blocks.push({ type: 'blockquote', children })
      continue
    }
    index++
    if (row.type === 'heading') {
      const html = row.attributes['md-html'] === 'heading'
      const source = rowText(row)
      if (html && htmlHeadingLevel(source) === undefined) {
        d.fallback('Exported an HTML heading row that is no longer one complete HTML heading as literal HTML.', row)
        blocks.push({ type: 'html', value: source })
      } else if (level > 6 && html) {
        d.fallback('Wrote HTML headings deeper than <h6> as <h6>.', row)
        blocks.push({ type: 'html', value: setHTMLHeadingLevel(source, 6) })
      } else if (level > 6) {
        blocks.push({ type: 'html', value: `${'#'.repeat(level)} ${inlineMarkdown(row.content)}`.trimEnd() })
      } else if (html) {
        blocks.push({ type: 'html', value: setHTMLHeadingLevel(source, level) })
      } else {
        blocks.push({ type: 'heading', depth: level as Heading['depth'], children: row.content })
      }
    } else if (row.type === 'note') {
      if (row.content.length) blocks.push({ type: 'html', value: `<!-- ${inlineMarkdown(row.content).replace(/--+>/g, match => `${match.slice(0, -1)}&gt;`)} -->` })
    } else if (row.type === 'hr') {
      if (rowText(row).trim()) blocks.push(paragraph(row))
      blocks.push({ type: 'thematicBreak' })
    } else if (row.content.length) {
      blocks.push(paragraph(row))
    }
    blocks.push(...exportRows(row.children, level, d, insideList))
  }
  return blocks
}

export function writeMarkdown(rows: OutlineRow[], d = new Diagnostics()): string {
  const tree: Root = { type: 'root', children: exportRows(rows, 0, d) }
  const markdown = toMarkdown(tree, {
    extensions: [gfmToMarkdown()],
    bullet: '-', emphasis: '*', strong: '*', fences: true,
    listItemIndent: 'one', incrementListMarker: true, rule: '-', ruleRepetition: 3
  })
  if (!validateMarkdownOutput(tree, markdown)) {
    d.fallback('The Markdown may not exactly match the Bike formatting. This is a converter bug; please report the document.')
  }
  return markdown
}

export function parseMarkdown(source: string, d = new Diagnostics()): OutlineRow[] {
  const tree = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })
  const definitions = collectDefinitions(tree)
  let codeBlockNumber = 0

  /** The node's original Markdown, without container prefixes such as list indentation or "> ". */
  function sourceOf(node: Nodes): string {
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined) return ''
    const lineStart = source.lastIndexOf('\n', start - 1) + 1
    const prefix = source.slice(lineStart, start)
    return source.slice(start, end).split('\n').map((line, index) =>
      index && line.startsWith(prefix) ? line.slice(prefix.length) : index && prefix.trim() && line.startsWith(prefix.trimEnd()) ? line.slice(prefix.trimEnd().length) : line).join('\n')
  }

  function inline(nodes: PhrasingContent[]): PhrasingContent[] {
    return nodes.map(node => {
      switch (node.type) {
        case 'text': return { type: 'text', value: node.value.replace(/\r?\n/g, ' ') }
        case 'inlineCode': case 'html': return { type: node.type, value: node.value }
        case 'image': return { type: 'image', url: node.url, alt: node.alt ?? '', title: node.title ?? null }
        case 'break': return { type: 'break' }
        case 'strong': case 'emphasis': case 'delete':
          return { type: node.type, children: inline(node.children) }
        case 'link': return { type: 'link', url: node.url, title: node.title ?? null, children: inline(node.children) }
        case 'linkReference': {
          const definition = definitions.get(node.identifier.toUpperCase())
          if (!definition) return { type: 'html', value: sourceOf(node) }
          return { type: 'link', url: definition.url, title: definition.title, children: inline(node.children) }
        }
        case 'imageReference': {
          const definition = definitions.get(node.identifier.toUpperCase())
          if (!definition) return { type: 'html', value: sourceOf(node) }
          return { type: 'image', url: definition.url, alt: node.alt ?? '', title: definition.title ?? null }
        }
        default:
          d.fallback(`Kept a Markdown ${node.type} as literal Markdown text.`)
          return { type: 'html', value: sourceOf(node) }
      }
    })
  }

  function sections(blocks: RootContent[], baseLevel: number): OutlineRow[] {
    const roots: OutlineRow[] = []
    const headings: { row: OutlineRow; level: number }[] = []
    for (const block of blocks) {
      if (block.type === 'definition') continue
      const sourceDepth = block.type === 'heading' ? block.depth
        : block.type === 'html' ? htmlHeadingLevel(block.value) : deepHeadingDepth(block)
      if (sourceDepth !== undefined && (block.type === 'heading' || block.type === 'html' || block.type === 'paragraph')) {
        let depth = sourceDepth
        while (headings.length && headings.at(-1)!.level >= depth) headings.pop()
        const parent = headings.at(-1)
        const parentLevel = parent?.level ?? baseLevel
        if (depth <= parentLevel) {
          d.fallback(`Nested a level ${depth} heading one level inside its list item or quote.`)
          depth = parentLevel + 1
        }
        const content = block.type === 'html' ? [{ type: 'text', value: block.value } as const]
          : block.type === 'paragraph' ? inline(withoutDeepHeadingMarker(block.children)) : inline(block.children)
        const row = makeRow('heading', content)
        if (block.type === 'html') row.attributes['md-html'] = 'heading'
        row.indent = depth - parentLevel
        ;(parent?.row.children ?? roots).push(row)
        headings.push({ row, level: depth })
      } else {
        const parent = headings.at(-1)
        ;(parent?.row.children ?? roots).push(...importBlock(block, parent?.level ?? baseLevel))
      }
    }
    return roots
  }

  function importBlock(block: RootContent, parentLevel: number): OutlineRow[] {
    switch (block.type) {
      case 'html': {
        const note = block.value.trim().match(noteComment)
        const parsed = note && fromMarkdown(note[1].trim(), { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children
        if (parsed && (parsed.length === 0 || (parsed.length === 1 && parsed[0].type === 'paragraph'))) {
          return [makeRow('note', parsed[0]?.type === 'paragraph' ? inline(parsed[0].children) : [])]
        }
        const row = makeRow('body', [{ type: 'text', value: block.value }])
        row.attributes['md-html'] = 'block'
        return [row]
      }
      case 'paragraph': return [makeRow('body', inline(block.children))]
      case 'thematicBreak': return [makeRow('hr')]
      case 'code': {
        const group = String(++codeBlockNumber)
        return block.value.split('\n').map(line => {
          const row = makeRow('code', [{ type: 'text', value: line }])
          row.attributes['md-code-block'] = group
          if (block.lang) row.attributes['md-code-language'] = block.lang
          if (block.meta) row.attributes['md-code-meta'] = block.meta
          return row
        })
      }
      case 'list': return block.children.map((item, index) => {
        const first = item.children[0]
        const checked = item.checked !== undefined && item.checked !== null
        const row = makeRow(checked ? 'task' : block.ordered ? 'ordered' : 'unordered',
          first?.type === 'paragraph' ? inline(first.children) : [])
        if (item.checked) row.attributes.done = 'true'
        if (checked && block.ordered) row.attributes['md-ordered'] = 'true'
        if (index === 0 && block.ordered && block.start !== null && block.start !== undefined) {
          row.attributes['md-list-start'] = String(block.start)
        }
        if (block.spread || item.spread) row.attributes['md-list-spread'] = 'true'
        row.children = sections(item.children.slice(first?.type === 'paragraph' ? 1 : 0), parentLevel + 1)
        return row
      })
      case 'blockquote': {
        const first = block.children[0]
        const row = makeRow('quote', first?.type === 'paragraph' ? inline(first.children) : [])
        row.children = sections(block.children.slice(first?.type === 'paragraph' ? 1 : 0), parentLevel + 1)
        return [row]
      }
      default: {
        d.fallback(`Kept a Markdown ${block.type} as literal Markdown text.`)
        const row = makeRow('body', [{ type: 'text', value: sourceOf(block) }])
        row.attributes['md-html'] = 'block'
        return [row]
      }
    }
  }

  return sections(tree.children, 0)
}

function withoutDeepHeadingMarker(nodes: PhrasingContent[]): PhrasingContent[] {
  const [first, ...rest] = nodes
  if (first?.type !== 'text') return nodes
  const value = first.value.replace(deepHeading, '')
  return value ? [{ ...first, value }, ...rest] : rest
}

function collectDefinitions(root: Root): Map<string, Definition> {
  const definitions = new Map<string, Definition>()
  function visit(node: Root | RootContent | ListItem): void {
    if (node.type === 'definition') {
      const key = node.identifier.toUpperCase()
      if (!definitions.has(key)) definitions.set(key, node)
    } else if (node.type === 'root' || node.type === 'blockquote' || node.type === 'listItem' || node.type === 'list') {
      node.children.forEach(visit)
    }
  }
  visit(root)
  return definitions
}
