import { AppExtensionContext, CommandContext, Row } from 'bike/app'

function selectRow(context: CommandContext, row: Row): boolean {
  const editor = context.editor
  const selection = context.selection ?? editor?.selection

  if (!editor || !selection) {
    return false
  }

  if (selection.type === 'block') {
    editor.selectRows(row)
  } else {
    editor.selectCaret(row, 0)
  }

  return true
}

function selectParent(context: CommandContext): boolean {
  const editor = context.editor
  const selection = context.selection ?? editor?.selection
  const parent = selection?.row.parent

  if (!editor || !selection || !parent || parent === editor.outline.root) {
    return false
  }

  return selectRow(context, parent)
}

function selectNextParent(context: CommandContext): boolean {
  const editor = context.editor
  const selection = context.selection ?? editor?.selection

  if (!editor || !selection) {
    return false
  }

  const currentLevel = selection.row.level
  let row = selection.row.nextInOutline

  while (row && row.level >= currentLevel) {
    row = row.nextInOutline
  }

  if (!row || row === editor.outline.root) {
    return false
  }

  return selectRow(context, row)
}

export function activate(_context: AppExtensionContext): void {
  bike.commands.addCommands({
    commands: {
      'navigation:select-parent': selectParent,
      'navigation:select-next-parent': selectNextParent
    }
  })

  for (const keymap of ['text-mode', 'block-mode'] as const) {
    bike.keybindings.addKeybindings({
      keymap,
      keybindings: {
        'ctrl-opt-p': 'navigation:select-parent',
        'ctrl-opt-n': 'navigation:select-next-parent'
      }
    })
  }
}
