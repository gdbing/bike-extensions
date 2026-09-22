export { ConversionError } from './model.js'
export type { OutlineRow, RowType } from './model.js'
export { parseBike, writeBike } from './bike.js'
export { parseMarkdown, writeMarkdown } from './markdown.js'

import { parseBike, writeBike } from './bike.js'
import { parseMarkdown, writeMarkdown } from './markdown.js'

export function bikeToMarkdown(source: string): string {
  return writeMarkdown(parseBike(source))
}

export function markdownToBike(source: string): string {
  return writeBike(parseMarkdown(source))
}
