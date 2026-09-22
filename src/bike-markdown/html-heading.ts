import { parseDocument } from 'htmlparser2'
import { isTag, isText } from 'domhandler'

/** Recognize only a complete, standalone heading; keep its source untouched. */
export function htmlHeadingLevel(source: string): number | undefined {
  const trimmed = source.trim()
  const opening = trimmed.match(/^<h([1-6])(?=[\s>])/i)
  if (!opening || !new RegExp(`</h${opening[1]}\\s*>$`, 'i').test(trimmed)) return undefined
  const nodes = parseDocument(trimmed).children.filter(node => !isText(node) || node.data.trim())
  if (nodes.length !== 1 || !isTag(nodes[0]) || nodes[0].name !== `h${opening[1]}`) return undefined
  return Number(opening[1])
}

export function setHTMLHeadingLevel(source: string, level: number): string {
  return source.replace(/^(\s*<h)[1-6](?=[\s>])/i, `$1${level}`)
    .replace(/(<\/h)[1-6](\s*>\s*)$/i, `$1${level}$2`)
}
