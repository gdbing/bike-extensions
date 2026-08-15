import type { Row } from 'bike/app'
import { isDescendant } from './outline-walk'

export interface ConversationMarker {
  row: Row
  name: string
}

export interface ConversationMarkerPlacement {
  container: Row
  boundary: Row
}

/**
 * Conversation markers may be direct children of the outline root or of a
 * heading reached from the root through headings only.
 */
export function isConversationContainer(row: Row): boolean {
  if (!row.parent) return true
  return row.type === 'heading' && isConversationContainer(row.parent)
}

export function conversationMarkerName(row: Row): string | null {
  if (row.type === 'heading' || row.type === 'note') return null
  if (!row.parent || !isConversationContainer(row.parent)) return null

  const match = row.text.string.trim().toLowerCase().match(/^<([^>]+)>$/)
  return match ? match[1] : null
}

/**
 * Find the conversation container that owns the row's surrounding document
 * unit. New markers belong beside that unit, never inside an ordinary row or
 * an existing marker.
 */
export function getConversationMarkerPlacement(row: Row): ConversationMarkerPlacement {
  let boundary = row
  let container = row.parent

  while (container && !isConversationContainer(container)) {
    boundary = container
    container = container.parent
  }

  if (!container) {
    throw new Error('Cannot place a conversation marker outside an outline.')
  }

  return { container, boundary }
}

export function walkConversationMarkers(
  root: Row,
  stopRow: Row | undefined,
  visit: (marker: ConversationMarker) => void
): void {
  const walkContainer = (container: Row): boolean => {
    let child = container.firstChild
    while (child) {
      const containsStop = stopRow
        ? isSameRow(child, stopRow) || isDescendant(stopRow, child)
        : false

      if (isConversationContainer(child)) {
        if (stopRow && isSameRow(child, stopRow)) return true
        if (walkContainer(child)) return true
        child = child.nextSibling
        continue
      }

      const name = conversationMarkerName(child)
      if (name) {
        visit({ row: child, name })
        if (containsStop) return true
        child = child.nextSibling
        continue
      }

      if (stopRow && containsStop) return true
      child = child.nextSibling
    }

    return false
  }

  walkContainer(root)
}

function isSameRow(a: Row, b: Row): boolean {
  return a.id === b.id
}
