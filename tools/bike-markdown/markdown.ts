import { fromMarkdown } from 'mdast-util-from-markdown'
import { toMarkdown } from 'mdast-util-to-markdown'
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import type { BlockContent, Definition, Heading, List, ListItem, PhrasingContent, Root, RootContent } from 'mdast'
import { ConversionError, failAtRow, makeRow, rowText, type OutlineRow } from './model.js'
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

function exportRows(rows: OutlineRow[], parentLevel: number, insideList = false): BlockContent[] {
  const blocks: BlockContent[] = []
  for (let index = 0; index < rows.length;) {
    const row = rows[index]
    const level = parentLevel + row.indent
    if (row.type === 'body' && row.attributes['md-html'] === 'block') {
      blocks.push({ type: 'html', value: rowText(row) })
      blocks.push(...exportRows(row.children, level, insideList))
      index++
      continue
    }
    const kind = listKind(row)
    if (kind) {
      if (insideList && row.indent !== 1) {
        failAtRow(row, 'A nested list skips indentation levels; Markdown requires a parent item at each level')
      }
      const items: ListItem[] = []
      const start = Number(row.attributes['md-list-start'] ?? 1)
      if (!Number.isSafeInteger(start) || start < 0 || start > 999999999) failAtRow(row, 'Invalid ordered-list start')
      while (index < rows.length && listKind(rows[index]) === kind) {
        const item = rows[index++]
        if (item.indent !== row.indent) {
          failAtRow(item, 'Sibling list items have different indentation; nest the item beneath its parent list item')
        }
        const children = exportRows(item.children, level, true)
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
      blocks.push(...exportRows(last.children, level, insideList))
      continue
    }
    if (row.type === 'quote') {
      const children: BlockContent[] = []
      do {
        const quoted = rows[index++]
        if (quoted.content.length) children.push(paragraph(quoted))
        children.push(...exportRows(quoted.children, level, insideList))
      } while (index < rows.length && rows[index].type === 'quote' &&
        rows[index].indent === row.indent)
      blocks.push({ type: 'blockquote', children })
      continue
    }
    index++
    if (row.type === 'heading') {
      if (level > 6) failAtRow(row, `Heading level ${level} exceeds Markdown's six levels`)
      if (row.attributes['md-html'] === 'heading') {
        const source = rowText(row)
        if (htmlHeadingLevel(source) === undefined) failAtRow(row, 'Expected one complete HTML heading, such as <h1>Title</h1>')
        blocks.push({ type: 'html', value: setHTMLHeadingLevel(source, level) })
      } else {
        blocks.push({ type: 'heading', depth: level as Heading['depth'], children: row.content })
      }
    } else if (row.type === 'hr') {
      if (rowText(row).trim()) failAtRow(row, 'A horizontal-rule row contains text that Markdown cannot preserve')
      blocks.push({ type: 'thematicBreak' })
    } else if (row.content.length) {
      blocks.push(paragraph(row))
    }
    blocks.push(...exportRows(row.children, level, insideList))
  }
  return blocks
}

export function writeMarkdown(rows: OutlineRow[]): string {
  const tree: Root = { type: 'root', children: exportRows(rows, 0) }
  const markdown = toMarkdown(tree, {
    extensions: [gfmToMarkdown()],
    bullet: '-', emphasis: '*', strong: '*', fences: true,
    listItemIndent: 'one', incrementListMarker: true, rule: '-', ruleRepetition: 3
  })
  validateMarkdownOutput(tree, markdown)
  return markdown
}

export function parseMarkdown(source: string): OutlineRow[] {
  const tree = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })
  const definitions = collectDefinitions(tree)
  let codeBlockNumber = 0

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
          if (!definition) throw new ConversionError(`Missing link definition: ${node.identifier}`)
          return { type: 'link', url: definition.url, title: definition.title, children: inline(node.children) }
        }
        case 'imageReference': {
          const definition = definitions.get(node.identifier.toUpperCase())
          if (!definition) throw new ConversionError(`Missing image definition: ${node.identifier}`)
          return { type: 'image', url: definition.url, alt: node.alt ?? '', title: definition.title ?? null }
        }
        default: throw unsupported(node)
      }
    })
  }

  function sections(blocks: RootContent[], baseLevel: number): OutlineRow[] {
    const roots: OutlineRow[] = []
    const headings: { row: OutlineRow; level: number }[] = []
    for (const block of blocks) {
      if (block.type === 'definition') continue
      const depth = block.type === 'heading' ? block.depth : block.type === 'html' ? htmlHeadingLevel(block.value) : undefined
      if (depth !== undefined && (block.type === 'heading' || block.type === 'html')) {
        while (headings.length && headings.at(-1)!.level >= depth) headings.pop()
        const parent = headings.at(-1)
        const parentLevel = parent?.level ?? baseLevel
        if (parentLevel === 0 && depth !== 1) {
          throw new ConversionError(`Heading level ${depth} at line ${block.position?.start.line ?? '?'} has no parent heading. Start with # or a standalone <h1>...</h1> block; Bike cannot preserve extra indentation on top-level rows.`)
        }
        if (depth <= parentLevel) {
          throw new ConversionError(`Heading level ${depth} at line ${block.position?.start.line ?? '?'} cannot fit inside a container at outline level ${parentLevel}.`)
        }
        const row = makeRow('heading', block.type === 'html' ? [{ type: 'text', value: block.value }] : inline(block.children))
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
      default: throw unsupported(block)
    }
  }

  return sections(tree.children, 0)
}

function unsupported(node: { type: string; position?: { start: { line: number } } }): ConversionError {
  return new ConversionError(`Unsupported Markdown ${node.type}${node.position ? ` at line ${node.position.start.line}` : ''}.`)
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
