import type { Row } from 'bike/app'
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

function rootForRow(row: Row): Row {
  let root = row
  while (root.parent) {
    root = root.parent
  }
  return root
}

export function updateMarkerAttribute(row: Row): void {
  const root = rootForRow(row)
  let value: string | null = null

  walkVisibleMarkerRows(root, undefined, (marker) => {
    if (marker.row.id !== row.id) return
    value = resolveMarkerAttributeValue(marker.row.text.string)
  })
  applyMarkerAttribute(row, value)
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
