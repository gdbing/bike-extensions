import { fromMarkdown } from 'mdast-util-from-markdown'
import { toMarkdown } from 'mdast-util-to-markdown'
import { gfmFromMarkdown, gfmToMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import type { PhrasingContent } from 'mdast'
import { Diagnostics, makeRow, rowText, type OutlineRow, type RowType } from './model.js'

/*
 * Structured Markdown keeps Bike's outline: one line per row, one tab per level of effective
 * indentation, a Markdown prefix for the row type, and a trailing Pandoc-style attribute block.
 * Consecutive code rows sit inside a fence at their own indentation.
 */

const rowTypes = new Set<RowType>(['body', 'heading', 'unordered', 'ordered', 'task', 'quote', 'code', 'hr', 'note'])

/** A trailing Pandoc-style attribute block, preceded by whitespace or starting the line. */
const attributeBlock = /(^|[ \t])\{((?:[ \t]*(?:#[^\s{}]+|\.[^\s{}]+|[A-Za-z_][\w.:-]*=(?:"(?:[^"\\]|\\.)*"|[^\s{}"]*)))*)[ \t]*\}$/
const attributeToken = /#([^\s{}]+)|\.([^\s{}]+)|([A-Za-z_][\w.:-]*)=(?:"((?:[^"\\]|\\.)*)"|([^\s{}"]*))/g

function isDone(row: OutlineRow): boolean {
  return row.attributes.status === 'done'
}

// --- Export ---------------------------------------------------------------------------------

/** One line of inline Markdown; hard breaks become &#10; so a row never spans lines. */
function inlineLine(nodes: PhrasingContent[], d: Diagnostics, row: OutlineRow): string {
  const placeholder = '\uE000'
  function replaceBreaks(items: PhrasingContent[]): PhrasingContent[] {
    return items.map(node => node.type === 'break' ? { type: 'text', value: placeholder }
      : 'children' in node ? { ...node, children: replaceBreaks(node.children as PhrasingContent[]) } as PhrasingContent
      : node)
  }
  let line = toMarkdown({ type: 'paragraph', children: replaceBreaks(nodes) }, {
    extensions: [gfmToMarkdown()], emphasis: '*', strong: '*'
  }).trim().replaceAll(placeholder, '&#10;')
  if (/[\r\n]/.test(line)) {
    d.fallback('Joined inline content that spans several lines (such as multi-line inline HTML) into one line.', row)
    line = line.replace(/\r?\n/g, ' ')
  }
  return line
}

function attributeValue(value: string): string {
  return /^[^\s{}"\\]+$/.test(value) ? value : `"${value.replace(/["\\]/g, match => `\\${match}`)}"`
}

/** Appends the row's attributes; an empty block protects text that would otherwise read as one. */
function withAttributes(line: string, attributes: [string, string][], protect: boolean): string {
  const block = attributes.length
    ? `{${attributes.map(([key, value]) => `${key}=${attributeValue(value)}`).join(' ')}}`
    : protect || attributeBlock.test(line) ? '{}' : ''
  if (!block) return line
  return line ? `${line} ${block}` : block
}

function exportedAttributes(row: OutlineRow, omit: string[]): [string, string][] {
  return Object.entries(row.attributes).filter(([key]) => !omit.includes(key) && /^[A-Za-z_][\w.:-]*$/.test(key))
}

function sameFence(a: OutlineRow, b: OutlineRow): boolean {
  return b.type === 'code' && a.indent === b.indent &&
    a.attributes['md-code-language'] === b.attributes['md-code-language'] &&
    a.attributes['md-code-meta'] === b.attributes['md-code-meta']
}

export function writeStructured(rows: OutlineRow[], d = new Diagnostics()): string {
  const lines: string[] = []
  const push = (depth: number, line: string) => lines.push(`${'\t'.repeat(depth)}${line}`)

  function writeRows(items: OutlineRow[], parentLevel: number): void {
    let ordinal = 0
    for (let index = 0; index < items.length;) {
      const row = items[index]
      const level = parentLevel + row.indent
      const depth = level - 1
      // After an earlier sibling, extra tabs alone would make the row a child of that sibling;
      // {indent=N} then says which parent the row belongs to.
      const indentAttribute: [string, string][] = row.indent > 1 && index > 0 ? [['indent', String(row.indent)]] : []
      for (const key of Object.keys(row.attributes)) {
        if (!/^[A-Za-z_][\w.:-]*$/.test(key)) d.fallback(`Dropped Bike attribute "${key}", whose name cannot be written as a Markdown attribute.`, row)
      }
      ordinal = row.type === 'ordered' ? ordinal + 1 : 0
      if (row.type === 'code') {
        const group: OutlineRow[] = [row]
        index++
        while (!group.at(-1)!.children.length && index < items.length && sameFence(row, items[index])) group.push(items[index++])
        const texts = group.map(rowText)
        const longestRun = Math.max(2, ...texts.flatMap(text => (text.match(/`+/g) ?? []).map(run => run.length)))
        const fence = '`'.repeat(longestRun + 1)
        const language = row.attributes['md-code-language'] ?? ''
        const meta = row.attributes['md-code-meta']
        if (!language && meta) d.fallback('Wrote code fence metadata without a language as the fence language.', row)
        push(depth, `${fence}${[language, meta].filter(Boolean).join(' ')}`)
        group.forEach((item, position) => {
          const text = texts[position]
          if (/[\r\n]/.test(text)) d.fallback('Joined a code row containing line breaks into one line.', item)
          const attributes = [...(position ? [] : indentAttribute), ...exportedAttributes(item, ['md-code-language', 'md-code-meta'])]
          push(depth, withAttributes(text.replace(/\r?\n/g, ' '), attributes, false))
        })
        push(depth, fence)
        writeRows(group.at(-1)!.children, level)
        continue
      }
      index++
      let line: string
      let omit: string[] = []
      switch (row.type) {
        case 'heading': line = `# ${inlineLine(row.content, d, row)}`; break
        case 'unordered': line = `- ${inlineLine(row.content, d, row)}`; break
        case 'ordered': line = `${ordinal}. ${inlineLine(row.content, d, row)}`; break
        case 'quote': line = `> ${inlineLine(row.content, d, row)}`; break
        case 'task':
          line = `- [${isDone(row) ? 'x' : ' '}] ${inlineLine(row.content, d, row)}`
          if (isDone(row)) omit = ['status']
          break
        case 'note':
          line = `<!-- ${inlineLine(row.content, d, row).replace(/--+>/g, match => `${match.slice(0, -1)}&gt;`)} -->`
          break
        case 'hr':
          if (rowText(row).trim()) d.fallback('Dropped the text of a horizontal-rule row.', row)
          line = '---'
          break
        default: line = inlineLine(row.content, d, row)
      }
      line = line.trimEnd()
      const attributes = [...indentAttribute, ...exportedAttributes(row, omit)]
      // A bare blank line takes the depth of the next line on import, so a blank row that has
      // children, or that comes before a more indented top-level row, needs an empty block.
      const blankParent = row.type === 'body' && !line && (row.children.length > 0 ||
        (depth === 0 && (items[index]?.indent ?? 1) > 1))
      push(depth, withAttributes(line, attributes, blankParent))
      writeRows(row.children, level)
    }
  }

  writeRows(rows, 0)
  return lines.length ? `${lines.join('\n')}\n` : ''
}

// --- Import ---------------------------------------------------------------------------------

function parseAttributes(line: string, d: Diagnostics): { text: string; attributes: Record<string, string> } {
  const match = line.match(attributeBlock)
  if (!match) return { text: line, attributes: {} }
  const attributes: Record<string, string> = {}
  for (const token of match[2].matchAll(attributeToken)) {
    if (token[1] !== undefined) d.fallback('Dropped a Pandoc #identifier; Bike row ids are not converted.')
    else if (token[2] !== undefined) d.fallback('Dropped a Pandoc .class, which has no Bike row equivalent.')
    else attributes[token[3]] = token[4] !== undefined ? token[4].replace(/\\(.)/g, '$1') : token[5] ?? ''
  }
  // Remove only the one separating space, so code keeps its trailing whitespace.
  return { text: line.slice(0, match.index!), attributes }
}

function parseInline(source: string, d: Diagnostics): PhrasingContent[] {
  const text = source.trim()
  if (!text) return []
  // A leading guard keeps the text one paragraph, whatever block syntax it starts with.
  const guard = 'x '
  const guarded = guard + text
  const tree = fromMarkdown(guarded, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })
  const paragraph = tree.children[0]
  if (tree.children.length !== 1 || paragraph.type !== 'paragraph') {
    d.fallback('Kept a row that is not a single Markdown paragraph as literal text.')
    return [{ type: 'text', value: text }]
  }
  const sourceOf = (node: PhrasingContent) => guarded.slice(node.position?.start.offset ?? 0, node.position?.end.offset ?? 0)
  function convert(nodes: PhrasingContent[]): PhrasingContent[] {
    return nodes.flatMap((node): PhrasingContent[] => {
      switch (node.type) {
        case 'text': return node.value.split(/\r?\n/).flatMap((value, index): PhrasingContent[] =>
          index ? [{ type: 'break' }, ...(value ? [{ type: 'text', value } as const] : [])] : value ? [{ type: 'text', value }] : [])
        case 'inlineCode': case 'html': return [{ type: node.type, value: node.value }]
        case 'image': return [{ type: 'image', url: node.url, alt: node.alt ?? '', title: node.title ?? null }]
        case 'break': return [{ type: 'break' }]
        case 'strong': case 'emphasis': case 'delete': return [{ type: node.type, children: convert(node.children) }]
        case 'link':
          // Bike text is literal: a bare URL that GFM reads as a link stays text.
          // GFM literal autolinks carry no position; their text is the original source.
          if (!/^[[<]/.test(sourceOf(node))) return [{ type: 'text', value: rowText(makeRow('body', node.children)) }]
          return [{ type: 'link', url: node.url, title: node.title ?? null, children: convert(node.children) }]
        case 'linkReference': case 'imageReference': return [{ type: 'html', value: sourceOf(node) }]
        default:
          d.fallback(`Kept a Markdown ${node.type} as literal Markdown text.`)
          return [{ type: 'html', value: sourceOf(node) }]
      }
    })
  }
  const content = convert(paragraph.children)
  const first = content[0]
  if (first?.type === 'text' && first.value.startsWith(guard)) {
    first.value = first.value.slice(guard.length)
    if (!first.value) content.shift()
  }
  return content
}

interface Indentation { tabs: number; rest: string; spaces: boolean }

function measure(line: string): Indentation {
  const whitespace = line.match(/^[ \t]*/)![0]
  const tabs = [...whitespace].filter(char => char === '\t').length
  const spaces = whitespace.length - tabs
  return { tabs: tabs + Math.floor(spaces / 4), rest: line.slice(whitespace.length), spaces: spaces > 0 }
}

const fenceOpening = /^(`{3,}|~{3,})(.*)$/

export function parseStructured(source: string, d = new Diagnostics()): OutlineRow[] {
  const lines = source.split(/\r\n|\r|\n|\u2028/)
  if (lines.at(-1) === '') lines.pop()
  const roots: OutlineRow[] = []
  const stack: { row: OutlineRow; tabs: number }[] = []

  function place(row: OutlineRow, tabs: number, indent = 1): void {
    while (stack.length && stack.at(-1)!.tabs > tabs - indent) stack.pop()
    const parent = stack.at(-1)
    row.indent = tabs - (parent?.tabs ?? -1)
    ;(parent?.row.children ?? roots).push(row)
    stack.push({ row, tabs })
  }

  function nextDepth(from: number): number {
    for (let index = from; index < lines.length; index++) {
      if (lines[index].trim()) return measure(lines[index]).tabs
    }
    return 0
  }

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (!line.trim()) {
      place(makeRow('body'), line ? measure(line).tabs : nextDepth(index + 1))
      continue
    }
    const { tabs, rest, spaces } = measure(line)
    if (spaces) d.fallback('Read space indentation as tabs, four spaces per tab.')
    const fence = rest.match(fenceOpening)
    if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
      const info = fence[2].trim()
      const [language, ...metaWords] = info.split(/\s+/)
      const meta = info.slice(language.length).trim()
      const closing = new RegExp(`^${fence[1][0] === '`' ? '`' : '~'}{${fence[1].length},}[ \\t]*$`)
      const group: OutlineRow[] = []
      let firstIndent = 1
      let closed = false
      for (index++; index < lines.length; index++) {
        let content = lines[index]
        for (let removed = 0; removed < tabs && content.startsWith('\t'); removed++) content = content.slice(1)
        if (closing.test(content.trimStart()) && measure(lines[index]).tabs <= tabs) {
          closed = true
          break
        }
        const parsed = parseAttributes(content, d)
        const row = makeRow('code', parsed.text ? [{ type: 'text', value: parsed.text }] : [])
        if (language) row.attributes['md-code-language'] = language
        if (metaWords.length) row.attributes['md-code-meta'] = meta
        const indent = takeIndent(parsed.attributes, row)
        Object.assign(row.attributes, parsed.attributes)
        if (!group.length) firstIndent = indent
        group.push(row)
      }
      if (!closed) d.fallback('Closed a code fence that was still open at the end of the document.')
      if (!group.length) {
        const row = makeRow('code')
        if (language) row.attributes['md-code-language'] = language
        if (metaWords.length) row.attributes['md-code-meta'] = meta
        group.push(row)
      }
      group.forEach((row, position) => place(row, tabs, position ? 1 : firstIndent))
      continue
    }
    const { text, attributes } = parseAttributes(rest, d)
    let type: RowType = 'body'
    let content = text
    let checked: boolean | undefined
    let match: RegExpMatchArray | null
    if ((match = text.match(/^#+(?:[ \t]+|$)/))) {
      type = 'heading'
    } else if ((match = text.match(/^(?:[-*+]|\d{1,9}[.)])[ \t]+\[([ xX])\](?:[ \t]+|$)/))) {
      type = 'task'
      checked = match[1] !== ' '
      if (/^\d/.test(text)) attributes['md-ordered'] ??= 'true'
    } else if ((match = text.match(/^(?:-{3,}|\*{3,}|_{3,})[ \t]*$/))) {
      type = 'hr'
    } else if ((match = text.match(/^[-*+](?:[ \t]+|$)/))) {
      type = 'unordered'
    } else if ((match = text.match(/^\d{1,9}[.)](?:[ \t]+|$)/))) {
      type = 'ordered'
    } else if ((match = text.match(/^>(?:[ \t]+|$)/))) {
      type = 'quote'
    } else if ((match = text.match(/^<!--(?!-?>)(.*?)-->$/))) {
      type = 'note'
      content = match[1]
      match = null
    }
    if (match) content = text.slice(match[0].length)
    const row = makeRow(type, type === 'hr' ? [] : parseInline(content, d))
    const indent = takeIndent(attributes, row)
    for (const [key, value] of Object.entries(attributes)) {
      if (key === 'type') {
        if (rowTypes.has(value as RowType)) row.type = value as RowType
        else d.fallback(`Ignored unknown row type "${value}".`, row)
      } else {
        row.attributes[key] = value
      }
    }
    if (checked !== undefined) {
      const status = row.attributes.status
      if (checked && status === undefined) row.attributes.status = 'done'
      else if (checked && status !== 'done') d.fallback(`Kept status "${status}" on a task marked [x].`, row)
    }
    place(row, tabs, indent)
  }
  return roots

  /** Removes {indent=N}, which places a row N levels below its parent; tabs give the depth. */
  function takeIndent(attributes: Record<string, string>, row: OutlineRow): number {
    const value = attributes.indent
    if (value === undefined) return 1
    delete attributes.indent
    if (/^[1-9]\d{0,5}$/.test(value)) return Number(value)
    d.fallback(`Ignored invalid indentation ${JSON.stringify(value)}.`, row)
    return 1
  }
}
