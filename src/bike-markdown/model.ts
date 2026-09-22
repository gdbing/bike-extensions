import type { Image, PhrasingContent } from 'mdast'
import { toMarkdown } from 'mdast-util-to-markdown'

export type RowType = 'body' | 'heading' | 'unordered' | 'ordered' | 'task' | 'quote' | 'code' | 'hr'

export interface OutlineRow {
  type: RowType
  indent: number
  content: PhrasingContent[]
  attributes: Record<string, string>
  children: OutlineRow[]
}

export class ConversionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConversionError'
  }
}

export function rowText(row: OutlineRow): string {
  return inlineText(row.content)
}

export function inlineText(nodes: PhrasingContent[]): string {
  return nodes.map(node => {
    if ('value' in node) return node.value
    if (node.type === 'image') return imageMarkdown(node)
    if (node.type === 'break') return '\n'
    if ('children' in node) return inlineText(node.children)
    throw new ConversionError(`Unsupported inline content: ${node.type}`)
  }).join('')
}

export function imageMarkdown(image: Image): string {
  return toMarkdown({ type: 'root', children: [{ type: 'paragraph', children: [image] }] }).trimEnd()
}

export function makeRow(type: RowType, content: PhrasingContent[] = []): OutlineRow {
  return { type, content, indent: 1, attributes: {}, children: [] }
}

export function failAtRow(row: OutlineRow, message: string): never {
  throw new ConversionError(`${message} (row ${JSON.stringify(rowText(row).slice(0, 80))})`)
}
