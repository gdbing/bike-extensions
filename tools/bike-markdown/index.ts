export { ConversionError, Diagnostics } from './model.js'
export type { ConvertOptions, OutlineRow, RowType } from './model.js'
export { parseBike, writeBike } from './bike.js'
export { parseMarkdown, writeMarkdown } from './markdown.js'
export { parseStructured, writeStructured } from './structured.js'

import { Diagnostics, type ConvertOptions } from './model.js'
import { parseBike, writeBike } from './bike.js'
import { parseMarkdown, writeMarkdown } from './markdown.js'
import { parseStructured, writeStructured } from './structured.js'

/** Best-effort by default: unsupported content falls back and is reported through `options.warn`. */
export function bikeToMarkdown(source: string, options: ConvertOptions = {}): string {
  const diagnostics = new Diagnostics(options)
  try {
    const rows = parseBike(source, diagnostics)
    return options.structured ? writeStructured(rows, diagnostics) : writeMarkdown(rows, diagnostics)
  } finally {
    diagnostics.flush()
  }
}

/** Best-effort by default: unsupported content falls back and is reported through `options.warn`. */
export function markdownToBike(source: string, options: ConvertOptions = {}): string {
  const diagnostics = new Diagnostics(options)
  try {
    return writeBike(options.structured ? parseStructured(source, diagnostics) : parseMarkdown(source, diagnostics))
  } finally {
    diagnostics.flush()
  }
}
