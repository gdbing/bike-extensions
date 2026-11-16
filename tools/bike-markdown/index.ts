export { ConversionError, Diagnostics } from './model.js'
export type { ConvertOptions, OutlineRow, RowType } from './model.js'
export { parseBike, writeBike } from './bike.js'
export { parseMarkdown, writeMarkdown } from './markdown.js'

import { Diagnostics, type ConvertOptions } from './model.js'
import { parseBike, writeBike } from './bike.js'
import { parseMarkdown, writeMarkdown } from './markdown.js'

/** Best-effort by default: unsupported content falls back and is reported through `options.warn`. */
export function bikeToMarkdown(source: string, options: ConvertOptions = {}): string {
  const diagnostics = new Diagnostics(options)
  try {
    return writeMarkdown(parseBike(source, diagnostics), diagnostics)
  } finally {
    diagnostics.flush()
  }
}

/** Best-effort by default: unsupported content falls back and is reported through `options.warn`. */
export function markdownToBike(source: string, options: ConvertOptions = {}): string {
  const diagnostics = new Diagnostics(options)
  try {
    return writeBike(parseMarkdown(source, diagnostics))
  } finally {
    diagnostics.flush()
  }
}
