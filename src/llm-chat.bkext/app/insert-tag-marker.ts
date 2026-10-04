import type { OutlineEditor, Selection } from 'bike/app'

/**
 * Insert an empty `<>` tag row and leave the caret between the brackets.
 * Unlike `<user>`, tags live inside a message, so the tag row is inserted in
 * place beside the selection instead of at the conversation container.
 */
export function insertTagMarker(editor: OutlineEditor, selection: Selection): boolean {
  const outline = editor.outline
  const selectedRows = selection.rows
  if (selectedRows.length === 0) return false

  const row = selection.row
  const isSingleRowSelection = selectedRows.length === 1
  const isRowEmpty = row.text.string.trim().length === 0
  const isCaretSelection = selection.type === 'caret' || selection.type === 'text'

  editor.transaction({ label: 'Insert Tag', animate: 'default' }, () => {
    if (isCaretSelection && isSingleRowSelection && isRowEmpty) {
      row.text.replace([0, row.text.count], '<>')
      editor.selectCaret(row, 1)
      return
    }

    const startRow = selection.type === 'block'
      ? selection.detail.startRow
      : selection.row
    const parent = startRow.parent
    if (!parent) return

    const tagRow = outline.insertRows([{ text: '<>' }], parent, startRow)[0]
    outline.moveRows(selectedRows, tagRow)
    editor.selectCaret(tagRow, 1)
  })

  return true
}
