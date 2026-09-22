import { parseDocument } from 'htmlparser2'
import { isTag, isText, type AnyNode, type Element } from 'domhandler'
import type { PhrasingContent } from 'mdast'
import { ConversionError, imageMarkdown, makeRow, type OutlineRow, type RowType } from './model.js'
import { fromMarkdown } from 'mdast-util-from-markdown'

const rowTypes = new Set<RowType>(['body', 'heading', 'unordered', 'ordered', 'task', 'quote', 'code', 'hr'])

function elements(nodes: AnyNode[]): Element[] {
  return nodes.filter(isTag)
}

function structuralElements(nodes: AnyNode[]): Element[] {
  if (nodes.some(node => isText(node) && node.data.trim())) {
    throw new ConversionError('Unexpected text outside a Bike paragraph.')
  }
  return elements(nodes)
}

export function parseBike(source: string): OutlineRow[] {
  const document = parseDocument(source, { xmlMode: true, decodeEntities: true })
  const html = elements(document.children).find(node => node.name === 'html')
  const body = html && elements(html.children).find(node => node.name === 'body')
  if (!body) throw new ConversionError('Expected a native .bike document with an HTML body.')
  const children = structuralElements(body.children)
  if (children.length !== 1 || children[0].name !== 'ul') {
    throw new ConversionError('Expected one outline <ul> in the Bike document body.')
  }
  return parseList(children[0])
}

function parseList(list: Element): OutlineRow[] {
  return structuralElements(list.children).map(element => {
    if (element.name !== 'li') throw new ConversionError(`Unexpected <${element.name}> in Bike outline.`)
    const type = (element.attribs['data-type'] ?? 'body') as RowType
    if (!rowTypes.has(type)) throw new ConversionError(`Unsupported Bike row type: ${type}`)
    const children = structuralElements(element.children)
    const paragraphs = children.filter(node => node.name === 'p')
    const lists = children.filter(node => node.name === 'ul')
    if (paragraphs.length !== 1 || lists.length > 1 || children.length !== paragraphs.length + lists.length) {
      throw new ConversionError('Each Bike row must contain one <p> and at most one child <ul>.')
    }
    const row = makeRow(type, parseInline(paragraphs[0].children))
    const indent = element.attribs['data-indent'] ?? '1'
    if (!/^[1-9]\d*$/.test(indent) || !Number.isSafeInteger(Number(indent))) {
      throw new ConversionError(`Invalid Bike indentation: ${JSON.stringify(indent)}`)
    }
    row.indent = Number(indent)
    for (const [key, value] of Object.entries(element.attribs)) {
      if (key.startsWith('data-') && key !== 'data-type' && key !== 'data-indent') {
        row.attributes[key.slice(5)] = value
      }
    }
    row.children = lists.length ? parseList(lists[0]) : []
    return row
  })
}

function parseInline(nodes: AnyNode[], insideLink = false): PhrasingContent[] {
  const parsed = nodes.flatMap((node): PhrasingContent[] => {
    if (isText(node)) return node.data.split(/\r\n|[\r\n\u2028]/).flatMap((value, index): PhrasingContent[] =>
      index ? [{ type: 'break' }, { type: 'text', value }] : [{ type: 'text', value }])
    if (!isTag(node)) throw new ConversionError('Unsupported non-text content in a Bike paragraph.')
    const children = () => parseInline(node.children, insideLink)
    switch (node.name) {
      case 'strong': case 'b': return [{ type: 'strong', children: children() }]
      case 'em': case 'i': return [{ type: 'emphasis', children: children() }]
      case 's': case 'del': case 'strike': return [{ type: 'delete', children: children() }]
      case 'br': return [{ type: 'break' }]
      case 'code':
        if (node.children.some(child => !isText(child))) {
          throw new ConversionError('Nested formatting inside inline code is not supported.')
        }
        if (!node.children.length) throw new ConversionError('Empty inline code cannot be represented in Markdown.')
        return [{ type: 'inlineCode', value: node.children.filter(isText).map(child => child.data).join('') }]
      case 'a': {
        if (node.attribs.href === undefined) throw new ConversionError('Bike link has no destination.')
        const titles = new Set<string>()
        if (node.attribs.title !== undefined) titles.add(node.attribs.title)
        function collectTitles(nodes: AnyNode[]): void {
          for (const child of nodes.filter(isTag)) {
            if (child.name === 'span' && child.attribs.title !== undefined) titles.add(child.attribs.title)
            collectTitles(child.children)
          }
        }
        collectTitles(node.children)
        if (titles.size > 1) throw new ConversionError('A link has multiple different titles; Markdown supports one title per link.')
        return [{ type: 'link', url: node.attribs.href, title: [...titles][0] ?? null,
          children: parseInline(node.children, true) }]
      }
      case 'span':
        if (node.attribs['md-image'] === 'true' && Object.keys(node.attribs).length === 1) {
          if (node.children.some(child => !isText(child))) {
            throw new ConversionError('An image must contain literal Markdown syntax, without nested Bike formatting.')
          }
          const source = node.children.filter(isText).map(child => child.data).join('')
          const blocks = fromMarkdown(source).children
          const paragraph = blocks[0]
          if (blocks.length !== 1 || paragraph?.type !== 'paragraph' ||
            paragraph.children.length !== 1 || paragraph.children[0].type !== 'image') {
            throw new ConversionError('An image fragment is no longer valid Markdown image syntax. Use ![description](destination).')
          }
          return [paragraph.children[0]]
        }
        if (node.attribs['md-html'] === 'true' && Object.keys(node.attribs).length === 1) {
          if (node.children.some(child => !isText(child))) {
            throw new ConversionError('An inline HTML fragment must contain literal text, without nested Bike formatting.')
          }
          return [{ type: 'html', value: node.children.filter(isText).map(child => child.data).join('') }]
        }
        if (Object.keys(node.attribs).length === 0 ||
          (insideLink && Object.keys(node.attribs).length === 1 && node.attribs.title !== undefined)) return children()
        throw new ConversionError('Formatted Bike spans are not supported in Markdown.')
      default: throw new ConversionError(`Unsupported Bike inline formatting: <${node.name}>`)
    }
  })
  return mergeAdjacentFormatting(parsed)
}

function mergeAdjacentFormatting(nodes: PhrasingContent[]): PhrasingContent[] {
  const merged: PhrasingContent[] = []
  for (const node of nodes) {
    const previous = merged.at(-1)
    if (previous?.type === 'text' && node.type === 'text') {
      previous.value += node.value
    } else if ((previous?.type === 'strong' && node.type === 'strong') ||
      (previous?.type === 'emphasis' && node.type === 'emphasis') ||
      (previous?.type === 'delete' && node.type === 'delete')) {
      previous.children = mergeAdjacentFormatting([...previous.children, ...node.children])
    } else {
      merged.push(node)
    }
  }
  return merged
}

function escapeXML(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function inlineHTML(nodes: PhrasingContent[]): string {
  return nodes.map(node => {
    switch (node.type) {
      case 'text': return escapeXML(node.value)
      case 'html': return `<span md-html="true">${escapeXML(node.value)}</span>`
      case 'image': return `<span md-image="true">${escapeXML(imageMarkdown(node))}</span>`
      case 'strong': return `<strong>${inlineHTML(node.children)}</strong>`
      case 'emphasis': return `<em>${inlineHTML(node.children)}</em>`
      case 'delete': return `<s>${inlineHTML(node.children)}</s>`
      case 'inlineCode': return `<code>${escapeXML(node.value)}</code>`
      case 'break': return '\n'
      case 'link': return `<a href="${escapeXML(node.url)}"${node.title ? ` title="${escapeXML(node.title)}"` : ''}>${inlineHTML(node.children)}</a>`
      default: throw new ConversionError(`Unsupported Markdown inline content: ${node.type}`)
    }
  }).join('')
}

export function writeBike(rows: OutlineRow[]): string {
  function writeRows(items: OutlineRow[], depth: number): string {
    const pad = '  '.repeat(depth)
    return items.map(row => {
      const attributes: Record<string, string> = {}
      if (row.type !== 'body') attributes['data-type'] = row.type
      if (row.indent !== 1) attributes['data-indent'] = String(row.indent)
      for (const [key, value] of Object.entries(row.attributes)) attributes[`data-${key}`] = value
      const suffix = Object.entries(attributes).map(([key, value]) => ` ${key}="${escapeXML(value)}"`).join('')
      const children = row.children.length
        ? `\n${pad}  <ul>\n${writeRows(row.children, depth + 2)}${pad}  </ul>`
        : ''
      return `${pad}<li${suffix}>\n${pad}  <p>${inlineHTML(row.content)}</p>${children}\n${pad}</li>\n`
    }).join('')
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<html>\n  <head><meta charset="utf-8"/></head>\n  <body>\n    <ul>\n${writeRows(rows, 3)}    </ul>\n  </body>\n</html>\n`
}
