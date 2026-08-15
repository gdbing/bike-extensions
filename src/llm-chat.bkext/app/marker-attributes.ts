import type { Outline, OutlineChange, Row } from 'bike/app'
import {
  conversationMarkerName,
  walkConversationMarkers
} from './conversation-grammar'

export const MARKER_ATTRIBUTE = 'llm-marker'

const NON_MESSAGE_MARKERS = new Set(['inline', 'model', 'config'])

function markerAttributeValue(markerName: string): string {
  if (markerName === 'user' || markerName === 'system') {
    return markerName
  }
  if (NON_MESSAGE_MARKERS.has(markerName)) {
    return markerName
  }
  return 'assistant'
}

function applyMarkerAttribute(row: Row, value: string | null): void {
  const currentValue = row.attributes[MARKER_ATTRIBUTE]
  if (value) {
    if (currentValue !== value) {
      row.setAttribute(MARKER_ATTRIBUTE, value)
    }
    return
  }

  if (currentValue !== undefined) {
    row.removeAttribute(MARKER_ATTRIBUTE)
  }
}

export function clearMarkerAttribute(row: Row): void {
  applyMarkerAttribute(row, null)
}

export function updateMarkerAttribute(row: Row): void {
  const markerName = conversationMarkerName(row)
  applyMarkerAttribute(row, markerName ? markerAttributeValue(markerName) : null)
}

export function updateMarkerAttributesForChange(
  outline: Outline,
  change: OutlineChange
): void {
  switch (change.type) {
    case 'rowChanged': {
      if (
        change.change.type === 'setAttribute' &&
        change.change.name === MARKER_ATTRIBUTE
      ) {
        return
      }

      const row = outline.getRowById(change.rowId)
      if (!row) return
      if (
        change.change.type === 'setType' ||
        change.change.type === 'replacedTextAndSetType'
      ) {
        updateMarkerAttributesInSubtrees([row])
        return
      }
      if (change.change.type === 'replacedText') {
        updateMarkerAttribute(row)
      }
      return
    }
    case 'siblingsInserted':
      updateMarkerAttributesInSubtrees(change.siblings)
      return
    case 'siblingsMoved':
      updateMarkerAttributesInSubtrees(change.newSiblings)
      return
    case 'reload':
      updateMarkerAttributes(change.newOutline.root)
      return
  }
}

function updateMarkerAttributesInSubtrees(rows: readonly Row[]): void {
  for (const row of rows) {
    visitSubtree(row, updateMarkerAttribute)
  }
}

function visitSubtree(row: Row, visit: (row: Row) => void): void {
  visit(row)
  let child = row.firstChild
  while (child) {
    visitSubtree(child, visit)
    child = child.nextSibling
  }
}

export function updateMarkerAttributes(root: Row): void {
  const desiredValues = new Map<Row, string>()

  walkConversationMarkers(root, undefined, (marker) => {
    desiredValues.set(marker.row, markerAttributeValue(marker.name))
  })

  let row = root.firstChild
  while (row) {
    applyMarkerAttribute(row, desiredValues.get(row) ?? null)
    row = row.nextInOutline
  }
}
