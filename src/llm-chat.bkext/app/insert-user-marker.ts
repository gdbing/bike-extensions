import type { Affinity, OutlineEditor, Row, Selection } from 'bike/app'
import { getConversationMarkerPlacement } from './conversation-grammar'

export function insertUserMarker(editor: OutlineEditor, selection: Selection): boolean {
  const outline = editor.outline
  const selectedRows = selection.rows
  if (selectedRows.length === 0) return false

  const row = selection.row
  const isSingleRowSelection = selectedRows.length === 1
  const isRowEmpty = row.text.string.trim().length === 0
  const isCaretSelection = selection.type === 'caret' || selection.type === 'text'
  const selectionSnapshot = snapshotSelection(selection)

  editor.transaction({ label: 'Insert <user>', animate: 'default' }, () => {
    if (isCaretSelection && isSingleRowSelection && isRowEmpty) {
      const placement = getConversationMarkerPlacement(row)
      if (row.parent?.id !== placement.container.id) {
        outline.moveRows(
          [row],
          placement.container,
          placement.boundary.nextSibling
        )
      }

      row.text.replace([0, row.text.count], '<user>')
      const childRow = outline.insertRows([{ text: '' }], row, row.firstChild)[0]
      editor.selectCaret(childRow, 0)
      return
    }

    const startRow = selection.type === 'block'
      ? selection.detail.startRow
      : selection.row
    const placement = getConversationMarkerPlacement(startRow)
    const markerRow = outline.insertRows(
      [{ text: '<user>' }],
      placement.container,
      placement.boundary
    )[0]
    outline.moveRows(selectedRows, markerRow)
    restoreSelection(editor, selectionSnapshot)
  })

  return true
}

type SelectionSnapshot =
  | { type: 'caret'; row: Row; char: number; runAffinity?: Affinity; lineAffinity: Affinity }
  | { type: 'text'; row: Row; anchor: number; head: number }
  | { type: 'block'; anchorRow: Row; headRow: Row }
  | null

function snapshotSelection(selection: Selection): SelectionSnapshot {
  if (selection.type === 'caret') {
    return {
      type: 'caret',
      row: selection.row,
      char: selection.detail.char,
      runAffinity: selection.detail.runAffinity,
      lineAffinity: selection.detail.lineAffinity
    }
  }

  if (selection.type === 'text') {
    return {
      type: 'text',
      row: selection.row,
      anchor: selection.detail.anchorChar,
      head: selection.detail.headChar
    }
  }

  if (selection.type === 'block') {
    return {
      type: 'block',
      anchorRow: selection.detail.anchorRow,
      headRow: selection.detail.headRow
    }
  }

  return null
}

function restoreSelection(editor: OutlineEditor, selection: SelectionSnapshot): void {
  if (!selection) return

  if (selection.type === 'caret') {
    editor.selectCaret(
      selection.row,
      selection.char,
      selection.runAffinity,
      selection.lineAffinity
    )
    return
  }

  if (selection.type === 'text') {
    editor.selectText(selection.row, selection.anchor, selection.head)
    return
  }

  if (selection.type === 'block') {
    editor.selectRows(selection.anchorRow, selection.headRow)
  }
}
