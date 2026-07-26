import { AppExtensionContext, CommandContext } from 'bike/app'

function selectParent(context: CommandContext): boolean {
  const editor = context.editor
  const selection = context.selection ?? editor?.selection
  const parent = selection?.row.parent

  if (!editor || !selection || !parent || parent === editor.outline.root) {
    return false
  }

  if (selection.type === 'block') {
    editor.selectRows(parent)
  } else {
    editor.selectCaret(parent, 0)
  }

  return true
}

export function activate(_context: AppExtensionContext): void {
  bike.commands.addCommands({
    commands: {
      'navigation:select-parent': selectParent
    }
  })

  for (const keymap of ['text-mode', 'block-mode'] as const) {
    bike.keybindings.addKeybindings({
      keymap,
      keybindings: {
        'ctrl-opt-p': 'navigation:select-parent'
      }
    })
  }
}
