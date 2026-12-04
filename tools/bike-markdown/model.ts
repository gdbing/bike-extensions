import type { Image, PhrasingContent } from 'mdast'
import { toMarkdown } from 'mdast-util-to-markdown'

export type RowType = 'body' | 'heading' | 'unordered' | 'ordered' | 'task' | 'quote' | 'code' | 'hr' | 'note'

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

export interface ConvertOptions {
  /** Throw instead of falling back when content cannot be converted faithfully. */
  strict?: boolean
  /** Receives one message per kind of fallback, after conversion. */
  warn?: (message: string) => void
  /**
   * Structured Markdown: one line per Bike row, one tab per level of indentation, row attributes as
   * a trailing Pandoc-style `{key=value}` block. Preserves Bike's outline instead of mapping it to heading depth.
   */
  structured?: boolean
}

/** Collects best-effort fallbacks so conversion can continue instead of failing. */
export class Diagnostics {
  private readonly fallbacks = new Map<string, { count: number; example?: string }>()

  constructor(private readonly options: ConvertOptions = {}) {}

  fallback(message: string, row?: OutlineRow): void {
    const example = row ? JSON.stringify(rowText(row).slice(0, 80)) : undefined
    if (this.options.strict) throw new ConversionError(example ? `${message} (row ${example})` : message)
    const entry = this.fallbacks.get(message)
    if (entry) entry.count++
    else this.fallbacks.set(message, { count: 1, example })
  }

  flush(): void {
    for (const [message, { count, example }] of this.fallbacks) {
      const details = [count > 1 ? `${count} times` : '', example ? `${count > 1 ? 'first at' : 'at'} row ${example}` : '']
        .filter(Boolean).join('; ')
      this.options.warn?.(details ? `${message} (${details})` : message)
    }
    this.fallbacks.clear()
  }
}

export function makeRow(type: RowType, content: PhrasingContent[] = []): OutlineRow {
  return { type, content, indent: 1, attributes: {}, children: [] }
}
