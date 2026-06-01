import { Outline, Row } from 'bike/app'
import { parseMarkdownLineTokens, parseMarkdownToRows, ParsedMarkdownRow, TextAttributeRun, TextDeleteRange } from './markdown'

const STREAM_SPINNER = {
  interval: 100,
  frames: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
}

/**
 * Create a new marker row after the given row.
 */
function createMarkerRow(
  outline: Outline,
  afterRow: Row,
  markerText: string
): Row {
  // Find the root-level row containing or equal to afterRow
  let rootLevelRow: Row = afterRow
  while (rootLevelRow.level > 1 && rootLevelRow.parent) {
    rootLevelRow = rootLevelRow.parent
  }

  // Always create a new marker row to avoid concurrent streaming collisions.
  const newRows = outline.insertRows(
    [{ text: markerText }],
    outline.root,
    rootLevelRow.nextSibling
  )

  return newRows[0]
}

export function insertStaticResponse(
  outline: Outline,
  afterRow: Row,
  text: string,
  markerText = '<assistant>'
): void {
  const targetRow = createMarkerRow(outline, afterRow, markerText)

  const normalized = text.replace(/\r\n/g, '\n')
  replaceRowsWithMarkdown(outline, targetRow, normalized)
}

/**
 * Stream tokens from the generator into the outline under an <assistant> heading.
 */
export async function streamResponseToOutline(
  outline: Outline,
  afterRow: Row,
  tokenGenerator: AsyncGenerator<string, void, unknown>,
  markerText = '<assistant>'
): Promise<void> {
  const state: StreamParseState = {
    indentUnit: null,
    rowStack: [],
    inCodeFence: false
  }

  const streamRows = createStreamRows(outline, afterRow, markerText)
  const spinner = startStreamSpinner(outline, streamRows.current)
  let receivedContent = false

  let buffer = ''
  let currentRowContent = ''

  try {
    for await (const token of tokenGenerator) {
      if (!token) {
        continue
      }

      if (!receivedContent) {
        receivedContent = true
        spinner.stop()
      }
      const { assistant } = streamRows

      buffer += token

      // Split on newlines
      while (buffer.includes('\n')) {
        const newlineIndex = buffer.indexOf('\n')
        let lineContent = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)

        if (lineContent.endsWith('\r')) {
          lineContent = lineContent.slice(0, -1)
        }

        const finalContent = currentRowContent + lineContent
        currentRowContent = ''
        finalizeLine(outline, assistant, streamRows.current, finalContent, state)
        streamRows.current = outline.insertRows([{ text: '' }], assistant)[0]
      }

      // Update current row with remaining buffer (no newline yet)
      if (buffer) {
        currentRowContent += buffer
        const targetRow = streamRows.current
        outline.transaction({ animate: 'none' }, () => {
          replaceText(targetRow.text, [0, targetRow.text.string.length], currentRowContent)
        })
        buffer = ''
      }
    }
  } catch (error) {
    spinner.stop()
    if (!receivedContent) {
      clearSpinnerRow(outline, streamRows.current)
    }
    removeMarkerIfEmpty(outline, streamRows.assistant)
    throw error
  }

  spinner.stop()
  if (currentRowContent.endsWith('\r')) {
    currentRowContent = currentRowContent.slice(0, -1)
  }
  finalizeLine(outline, streamRows.assistant, streamRows.current, currentRowContent, state)
  removeMarkerIfEmpty(outline, streamRows.assistant)
}

type StreamParseState = {
  indentUnit: string | null
  rowStack: Row[]
  inCodeFence: boolean
}

type StreamRows = {
  assistant: Row
  current: Row
}

function createStreamRows(
  outline: Outline,
  afterRow: Row,
  markerText: string
): StreamRows {
  const assistant = createMarkerRow(outline, afterRow, markerText)
  const current = outline.insertRows([{ text: '' }], assistant)[0]
  return { assistant, current }
}

function startStreamSpinner(outline: Outline, row: Row): { stop: () => void } {
  let frameIndex = 0
  const renderFrame = () => {
    outline.transaction({ animate: 'none' }, () => {
      replaceText(row.text, [0, row.text.string.length], STREAM_SPINNER.frames[frameIndex])
    })
    frameIndex = (frameIndex + 1) % STREAM_SPINNER.frames.length
  }

  renderFrame()
  const timer = setInterval(renderFrame, STREAM_SPINNER.interval)
  return {
    stop: () => clearInterval(timer)
  }
}

function clearSpinnerRow(outline: Outline, row: Row): void {
  outline.transaction({ animate: 'none' }, () => {
    replaceText(row.text, [0, row.text.string.length], '')
  })
}

function finalizeLine(
  outline: Outline,
  assistantRow: Row,
  row: Row,
  rawLine: string,
  state: StreamParseState
): void {
  const { indent, content, indentLength } = splitIndent(rawLine, state)
  const trimmed = content.trim()

  outline.transaction({ animate: 'none' }, () => {
    if (row.text.string !== rawLine) {
      replaceText(row.text, [0, row.text.string.length], rawLine)
    }

    if (indentLength > 0) {
      replaceText(row.text, [0, indentLength], '')
    }

    if (trimmed.startsWith('```')) {
      outline.removeRows([row])
      state.inCodeFence = !state.inCodeFence
      return
    }

    placeRowByIndent(outline, assistantRow, row, indent, state.rowStack)

    if (state.inCodeFence) {
      row.type = 'code'
      return
    }

    const parsed = parseMarkdownLineTokens(content)
    applyDeleteRanges(row.text, parsed.deleteRanges)
    applyRowType(row, parsed.type)
    applyRowAttributes(row, parsed.attributes)
    if (parsed.runs?.length) {
      applyTextRuns(row.text, parsed.runs)
    }
  })
}

function splitIndent(
  line: string,
  state: StreamParseState
): { indent: number; content: string; indentLength: number } {
  if (!state.indentUnit) {
    const match = line.match(/^[\t ]+/)
    if (match) {
      state.indentUnit = match[0]
    }
  }

  let indent = 0
  let content = line
  const indentUnit = state.indentUnit

  if (indentUnit) {
    while (content.startsWith(indentUnit)) {
      indent += 1
      content = content.slice(indentUnit.length)
    }
    if (!indentUnit.includes('\t')) {
      while (content.startsWith('\t')) {
        indent += 1
        content = content.slice(1)
      }
    }
  }

  return { indent, content, indentLength: line.length - content.length }
}

function placeRowByIndent(
  outline: Outline,
  assistantRow: Row,
  row: Row,
  indent: number,
  stack: Row[]
): void {
  if (indent <= 0) {
    outline.moveRows([row], assistantRow)
    stack.length = 0
    stack[0] = row
    return
  }

  const clampedIndent = Math.min(indent, stack.length)
  const parent = stack[clampedIndent - 1] ?? assistantRow
  outline.moveRows([row], parent)
  stack.length = clampedIndent
  stack[clampedIndent] = row
}

function applyRowType(row: Row, type?: Row['type']): void {
  if (type) {
    row.type = type
  }
}

function applyRowAttributes(row: Row, attributes?: Record<string, string>): void {
  if (!attributes) return
  for (const [key, value] of Object.entries(attributes)) {
    row.setAttribute(key, value)
  }
}

function applyDeleteRanges(text: Row['text'], ranges: TextDeleteRange[]): void {
  if (!ranges.length) return
  const ordered = [...ranges].sort((a, b) => {
    if (a.start === b.start) return b.end - a.end
    return b.start - a.start
  })
  for (const range of ordered) {
    if (range.end <= range.start) continue
    replaceText(text, [range.start, range.end], '')
  }
}

function replaceRowsWithMarkdown(outline: Outline, parent: Row, markdown: string): void {
  const parsed = parseMarkdownToRows(markdown)
  if (parent.children.length) {
    outline.removeRows([...parent.children])
  }
  if (parsed.length === 0) {
    outline.insertRows([{ text: '' }], parent)
    return
  }
  insertParsedRows(outline, parent, parsed)
}

function insertParsedRows(
  outline: Outline,
  parent: Row,
  rows: ParsedMarkdownRow[]
): void {
  const templates = rows.map(row => ({
    text: row.text,
    type: row.type,
    attributes: row.attributes
  }))
  const inserted = outline.insertRows(templates, parent)

  for (let index = 0; index < inserted.length; index += 1) {
    const created = inserted[index]
    const source = rows[index]
    if (source.runs?.length) {
      applyTextRuns(created.text, source.runs)
    }
    if (source.children.length) {
      insertParsedRows(outline, created, source.children)
    }
  }
}

function applyTextRuns(text: Row['text'], runs: TextAttributeRun[]): void {
  for (const run of runs) {
    if (run.end <= run.start) continue
    text.addAttribute(run.name, run.value ?? '', toTextRange(text.string, [run.start, run.end]))
  }
}

function replaceText(
  text: Row['text'],
  range: [number, number],
  value: string
): void {
  text.replace(toTextRange(text.string, range), value)
}

function toTextRange(value: string, range: [number, number]): [number, number] {
  return [
    stringOffsetToTextOffset(value, range[0]),
    stringOffsetToTextOffset(value, range[1])
  ]
}

function stringOffsetToTextOffset(value: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, value.length))
  return splitTextCharacters(value.slice(0, clamped)).length
}

function splitTextCharacters(value: string): string[] {
  const Segmenter = (Intl as typeof Intl & {
    Segmenter?: new (
      locale: string | undefined,
      options: { granularity: 'grapheme' }
    ) => { segment(input: string): Iterable<{ segment: string }> }
  }).Segmenter

  if (!Segmenter) return Array.from(value)
  return Array.from(
    new Segmenter(undefined, { granularity: 'grapheme' }).segment(value),
    part => part.segment
  )
}

function removeMarkerIfEmpty(outline: Outline, markerRow: Row): void {
  const hasMeaningfulContent = markerRow.children.some(child => rowHasVisibleContent(child))
  if (!hasMeaningfulContent) {
    outline.removeRows([markerRow])
  }
}

function rowHasVisibleContent(row: Row): boolean {
  if (row.text.string.trim().length > 0) {
    return true
  }
  const rowType = String(row.type ?? '')
  if (rowType.length > 0 && rowType !== 'row' && rowType !== 'body') {
    return true
  }
  return row.children.some(child => rowHasVisibleContent(child))
}
