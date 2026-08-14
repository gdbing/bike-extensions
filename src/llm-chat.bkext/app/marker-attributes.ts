import type { Outline, OutlineChange, Row } from 'bike/app'
import { walkVisibleMarkerRows } from './outline-walk'

export const MARKER_ATTRIBUTE = 'llm-marker'

const NON_MESSAGE_MARKERS = new Set(['inline', 'model', 'config'])

function resolveMarkerAttributeValue(markerText: string): string | null {
  const normalized = markerText.trim().toLowerCase()
  const match = normalized.match(/^<([^>]+)>$/)
  if (!match) return null

  const markerName = match[1]
  if (markerName === 'user' || markerName === 'system' || markerName === 'error') {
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
  const value = isVisibleMarkerLocation(row)
    ? resolveMarkerAttributeValue(row.text.string)
    : null
  applyMarkerAttribute(row, value)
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

function isVisibleMarkerLocation(row: Row): boolean {
  let parent = row.parent
  while (parent?.parent) {
    if (parent.type !== 'heading') return false
    parent = parent.parent
  }
  return Boolean(parent)
}

export function updateMarkerAttributes(root: Row): void {
  const desiredValues = new Map<Row, string>()

  walkVisibleMarkerRows(root, undefined, (marker) => {
    const value = resolveMarkerAttributeValue(marker.row.text.string)
    if (value) {
      desiredValues.set(marker.row, value)
    }
  })

  let row = root.firstChild
  while (row) {
    applyMarkerAttribute(row, desiredValues.get(row) ?? null)
    row = row.nextInOutline
  }
}
