import { parseDocument } from 'htmlparser2'
import { isTag, isText, type AnyNode, type Element } from 'domhandler'
import type { PhrasingContent } from 'mdast'
import { ConversionError, Diagnostics, imageMarkdown, makeRow, type OutlineRow, type RowType } from './model.js'
import { fromMarkdown } from 'mdast-util-from-markdown'

const rowTypes = new Set<RowType>(['body', 'heading', 'unordered', 'ordered', 'task', 'quote', 'code', 'hr', 'note'])

function elements(nodes: AnyNode[]): Element[] {
  return nodes.filter(isTag)
}

function structuralElements(nodes: AnyNode[], diagnostics: Diagnostics): Element[] {
  if (nodes.some(node => isText(node) && node.data.trim())) {
    diagnostics.fallback('Ignored text outside a Bike paragraph.')
  }
  return elements(nodes)
}

function textContent(nodes: AnyNode[]): string {
  return nodes.map(node => isText(node) ? node.data : isTag(node) ? textContent(node.children) : '').join('')
}

export function parseBike(source: string, diagnostics = new Diagnostics()): OutlineRow[] {
  const document = parseDocument(source, { xmlMode: true, decodeEntities: true })
  const html = elements(document.children).find(node => node.name === 'html')
  const body = html && elements(html.children).find(node => node.name === 'body')
  if (!body) diagnostics.fallback('Expected a native .bike document with an HTML body; read it leniently.')
  const children = structuralElements((body ?? html ?? document).children, diagnostics)
  const lists = children.filter(node => node.name === 'ul')
  if (lists.length !== 1 || children.length !== 1) {
    diagnostics.fallback(lists.length ? 'Expected one outline <ul> in the Bike document body; read all of them.'
      : 'Found no outline <ul> in the Bike document.')
  }
  return lists.flatMap(list => parseList(list, diagnostics))
}

function parseList(list: Element, diagnostics: Diagnostics): OutlineRow[] {
  return structuralElements(list.children, diagnostics).flatMap(element => {
    if (element.name !== 'li') {
      diagnostics.fallback(`Ignored unexpected <${element.name}> in Bike outline.`)
      return []
    }
    const children = structuralElements(element.children, diagnostics)
    const paragraphs = children.filter(node => node.name === 'p')
    const lists = children.filter(node => node.name === 'ul')
    if (paragraphs.length !== 1 || lists.length > 1 || children.length !== paragraphs.length + lists.length) {
      diagnostics.fallback('Read a Bike row without exactly one <p> and at most one child <ul> leniently.')
    }
    const content = paragraphs.flatMap((paragraph, index): PhrasingContent[] =>
      [...(index ? [{ type: 'break' } as const] : []), ...parseInline(paragraph.children, diagnostics)])
    let type = (element.attribs['data-type'] ?? 'body') as RowType
    const row = makeRow(type, mergeAdjacentFormatting(content))
    if (!rowTypes.has(type)) {
      diagnostics.fallback(`Exported Bike ${type} rows as paragraphs.`, row)
      row.type = type = 'body'
    }
    const indent = element.attribs['data-indent'] ?? '1'
    if (/^[1-9]\d*$/.test(indent) && Number.isSafeInteger(Number(indent))) {
      row.indent = Number(indent)
    } else {
      diagnostics.fallback(`Ignored invalid Bike indentation ${JSON.stringify(indent)}.`, row)
    }
    for (const [key, value] of Object.entries(element.attribs)) {
      if (key.startsWith('data-') && key !== 'data-type' && key !== 'data-indent') {
        row.attributes[key.slice(5)] = value
      }
    }
    if (row.attributes.done !== undefined) {
      // Bike 2 replaced the done attribute (which held a completion date) with status="done".
      row.attributes.status ??= 'done'
      delete row.attributes.done
    }
    row.children = lists.flatMap(list => parseList(list, diagnostics))
    return [row]
  })
}

function parseInline(nodes: AnyNode[], diagnostics: Diagnostics, insideLink = false): PhrasingContent[] {
  const parsed = nodes.flatMap((node): PhrasingContent[] => {
    if (isText(node)) return node.data.split(/\r\n|[\r\n\u2028]/).flatMap((value, index): PhrasingContent[] =>
      index ? [{ type: 'break' }, { type: 'text', value }] : [{ type: 'text', value }])
    if (!isTag(node)) return []
    const children = () => parseInline(node.children, diagnostics, insideLink)
    switch (node.name) {
      case 'strong': case 'b': return [{ type: 'strong', children: children() }]
      case 'em': case 'i': return [{ type: 'emphasis', children: children() }]
      case 's': case 'del': case 'strike': return [{ type: 'delete', children: children() }]
      case 'mark': return [{ type: 'html', value: '<mark>' }, ...children(), { type: 'html', value: '</mark>' }]
      case 'br': return [{ type: 'break' }]
      case 'code': {
        if (node.children.some(child => !isText(child))) diagnostics.fallback('Removed formatting inside inline code.')
        const value = textContent(node.children)
        return value ? [{ type: 'inlineCode', value }] : []
      }
      case 'a': {
        if (node.attribs.href === undefined) {
          diagnostics.fallback('Kept only the text of a Bike link with no destination.')
          return children()
        }
        const titles = new Set<string>()
        if (node.attribs.title !== undefined) titles.add(node.attribs.title)
        function collectTitles(nodes: AnyNode[]): void {
          for (const child of nodes.filter(isTag)) {
            if (child.name === 'span' && child.attribs.title !== undefined) titles.add(child.attribs.title)
            collectTitles(child.children)
          }
        }
        collectTitles(node.children)
        if (titles.size > 1) diagnostics.fallback('Kept the first of several titles on one link; Markdown supports one title per link.')
        return [{ type: 'link', url: node.attribs.href, title: [...titles][0] ?? null,
          children: parseInline(node.children, diagnostics, true) }]
      }
      case 'span': {
        const image = node.attribs['md-image'] === 'true'
        const html = !image && node.attribs['md-html'] === 'true'
        const unsupported = Object.keys(node.attribs).filter(name =>
          !(image && name === 'md-image') && !(html && name === 'md-html') && !(insideLink && name === 'title'))
        for (const name of unsupported) {
          diagnostics.fallback(`Dropped Bike text attribute "${name}", which has no Markdown equivalent; kept its text.`)
        }
        if (image || html) {
          if (node.children.some(child => !isText(child))) {
            diagnostics.fallback(`Removed formatting inside ${image ? 'Markdown image syntax' : 'an inline HTML fragment'}.`)
          }
          const source = textContent(node.children)
          if (html) return [{ type: 'html', value: source }]
          const blocks = fromMarkdown(source).children
          const paragraph = blocks[0]
          if (blocks.length !== 1 || paragraph?.type !== 'paragraph' ||
            paragraph.children.length !== 1 || paragraph.children[0].type !== 'image') {
            diagnostics.fallback('Exported an image fragment that is no longer valid ![description](destination) syntax as text.')
            return [{ type: 'text', value: source }]
          }
          return [paragraph.children[0]]
        }
        return children()
      }
      default:
        diagnostics.fallback(`Dropped unsupported Bike inline formatting <${node.name}>; kept its text.`)
        return children()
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
