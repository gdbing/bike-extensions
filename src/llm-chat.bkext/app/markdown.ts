import type { RowType } from 'bike/app'

export function isMarkdownCodeFence(line: string): boolean {
  return /^(?:`{3,}|~{3,})/.test(line.trim())
}

export function parseMarkdownLine(line: string): {
  text: string
  type?: RowType
  attributes?: Record<string, string>
} {
  const heading = line.match(/^#{1,6}\s+/)
  if (heading) {
    return { text: line.slice(heading[0].length), type: 'heading' }
  }

  if (/^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
    return { text: '', type: 'hr' }
  }

  const task = parseTaskPrefix(line)
  if (task) {
    return {
      text: task.text,
      type: 'task',
      attributes: task.checked ? { done: new Date().toISOString() } : undefined
    }
  }

  const ordered = line.match(/^(\d+)\.\s+/)
  if (ordered) {
    return { text: line.slice(ordered[0].length), type: 'ordered' }
  }

  const unordered = line.match(/^(?:-|\*|\u2022)\s+/)
  if (unordered) {
    return { text: line.slice(unordered[0].length), type: 'unordered' }
  }

  const quote = line.match(/^>\s?/)
  if (quote) {
    return { text: line.slice(quote[0].length), type: 'quote' }
  }

  return { text: line }
}

function parseTaskPrefix(line: string): { checked: boolean; text: string } | null {
  const bullet = line.match(/^(?:-|\*|\u2022)\s+\[( |x|X)\]\s+/)
  if (bullet) {
    return {
      checked: bullet[1].toLowerCase() === 'x',
      text: line.slice(bullet[0].length)
    }
  }

  const plain = line.match(/^\[( |x|X)\]\s+/)
  if (!plain) return null

  return {
    checked: plain[1].toLowerCase() === 'x',
    text: line.slice(plain[0].length)
  }
}
