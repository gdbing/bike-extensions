import type { Outline, Row, RowTemplate } from 'bike/app'
import {
  isMarkdownCodeFence,
  parseMarkdownLine,
  parseMarkdownToRows,
  ParsedMarkdownRow
} from './markdown'

const STREAM_SPINNER = {
  interval: 100,
  frames: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
}

function createMarkerRow(outline: Outline, afterRow: Row, markerText: string): Row {
  let rootLevelRow = afterRow
  while (rootLevelRow.level > 1 && rootLevelRow.parent) {
    rootLevelRow = rootLevelRow.parent
  }

  return outline.insertRows(
    [{ text: markerText }],
    outline.root,
    rootLevelRow.nextSibling
  )[0]
}

export function insertStaticResponse(
  outline: Outline,
  afterRow: Row,
  text: string,
  markerText = '<assistant>'
): void {
  const targetRow = createMarkerRow(outline, afterRow, markerText)
  replaceRowsWithMarkdown(outline, targetRow, text)
}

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
      if (!token) continue

      if (!receivedContent) {
        receivedContent = true
        spinner.stop()
      }

      buffer += token
      while (buffer.includes('\n')) {
        const newlineIndex = buffer.indexOf('\n')
        let lineContent = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)

        if (lineContent.endsWith('\r')) {
          lineContent = lineContent.slice(0, -1)
        }

        finalizeLine(
          outline,
          streamRows.assistant,
          streamRows.current,
          currentRowContent + lineContent,
          state
        )
        currentRowContent = ''
        streamRows.current = outline.insertRows([{ text: '' }], streamRows.assistant)[0]
      }

      if (buffer) {
        currentRowContent += buffer
        outline.transaction({ animate: 'none' }, () => {
          replaceAllText(streamRows.current, currentRowContent)
        })
        buffer = ''
      }
    }
  } catch (error) {
    spinner.stop()
    if (!receivedContent) {
      outline.transaction({ animate: 'none' }, () => {
        replaceAllText(streamRows.current, '')
      })
    }
    removeMarkerIfEmpty(outline, streamRows.assistant)
    throw error
  }

  spinner.stop()
  if (currentRowContent.endsWith('\r')) {
    currentRowContent = currentRowContent.slice(0, -1)
  }
  finalizeLine(
    outline,
    streamRows.assistant,
    streamRows.current,
    currentRowContent,
    state
  )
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

function createStreamRows(outline: Outline, afterRow: Row, markerText: string): StreamRows {
  const assistant = createMarkerRow(outline, afterRow, markerText)
  const current = outline.insertRows([{ text: '' }], assistant)[0]
  return { assistant, current }
}

function startStreamSpinner(outline: Outline, row: Row): { stop: () => void } {
  let frameIndex = 0
  const renderFrame = () => {
    outline.transaction({ animate: 'none' }, () => {
      replaceAllText(row, STREAM_SPINNER.frames[frameIndex])
    })
    frameIndex = (frameIndex + 1) % STREAM_SPINNER.frames.length
  }

  renderFrame()
  const timer = setInterval(renderFrame, STREAM_SPINNER.interval)
  return { stop: () => clearInterval(timer) }
}

function finalizeLine(
  outline: Outline,
  assistantRow: Row,
  placeholder: Row,
  rawLine: string,
  state: StreamParseState
): void {
  const { indent, content } = splitIndent(rawLine, state)

  outline.transaction({ animate: 'none' }, () => {
    if (isMarkdownCodeFence(content)) {
      outline.removeRows([placeholder])
      state.inCodeFence = !state.inCodeFence
      return
    }

    const parsed = state.inCodeFence
      ? { text: content, type: 'code' as const }
      : parseMarkdownLine(content)

    insertFinalizedRow(
      outline,
      assistantRow,
      placeholder,
      indent,
      state.rowStack,
      {
        ...parsed,
        format: rowTextFormat(parsed)
      }
    )
  })
}

function splitIndent(
  line: string,
  state: StreamParseState
): { indent: number; content: string } {
  if (!state.indentUnit) {
    state.indentUnit = line.match(/^[\t ]+/)?.[0] ?? null
  }

  let indent = 0
  let content = line
  if (state.indentUnit) {
    while (content.startsWith(state.indentUnit)) {
      indent += 1
      content = content.slice(state.indentUnit.length)
    }
    if (!state.indentUnit.includes('\t')) {
      while (content.startsWith('\t')) {
        indent += 1
        content = content.slice(1)
      }
    }
  }

  return { indent, content }
}

function insertFinalizedRow(
  outline: Outline,
  assistantRow: Row,
  placeholder: Row,
  indent: number,
  stack: Row[],
  template: RowTemplate
): void {
  const clampedIndent = indent <= 0 ? 0 : Math.min(indent, stack.length)
  const parent = clampedIndent === 0
    ? assistantRow
    : stack[clampedIndent - 1] ?? assistantRow
  const before = placeholder.parent === parent ? placeholder : undefined
  const created = outline.insertRows([template], parent, before)[0]

  outline.removeRows([placeholder])
  stack.length = clampedIndent
  stack[clampedIndent] = created
}

function replaceRowsWithMarkdown(outline: Outline, parent: Row, markdown: string): void {
  const parsed = parseMarkdownToRows(markdown)
  if (parent.children.length) {
    outline.removeRows([...parent.children])
  }
  insertParsedRows(outline, parent, parsed)
}

function insertParsedRows(outline: Outline, parent: Row, rows: ParsedMarkdownRow[]): void {
  const templates: RowTemplate[] = rows.map(row => ({
    text: row.text,
    type: row.type,
    attributes: row.attributes,
    format: rowTextFormat(row)
  }))
  const inserted = outline.insertRows(templates, parent)

  for (let index = 0; index < inserted.length; index += 1) {
    const source = rows[index]
    if (source.children.length) {
      insertParsedRows(outline, inserted[index], source.children)
    }
  }
}

function rowTextFormat(row: Pick<RowTemplate, 'text' | 'type'>): 'plain' | 'markdown' {
  if (row.type === 'code') return 'plain'
  if (typeof row.text === 'string' && containsHtmlLikeTag(row.text)) return 'plain'
  return 'markdown'
}

function containsHtmlLikeTag(text: string): boolean {
  return /<(?:\/?[A-Za-z_:][^>\n]*|![^>\n]*|\?[^>\n]*)>/.test(text)
}

function replaceAllText(row: Row, value: string): void {
  row.text.replace([0, row.text.count], value)
}

function removeMarkerIfEmpty(outline: Outline, markerRow: Row): void {
  const hasMeaningfulContent = markerRow.children.some(rowHasVisibleContent)
  if (!hasMeaningfulContent) {
    outline.removeRows([markerRow])
  }
}

function rowHasVisibleContent(row: Row): boolean {
  if (row.text.string.trim().length > 0) return true

  const rowType = String(row.type ?? '')
  if (rowType.length > 0 && rowType !== 'row' && rowType !== 'body') return true

  return row.children.some(rowHasVisibleContent)
}
