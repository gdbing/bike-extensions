import type { Row } from 'bike/app'

export interface VisibleMarkerRow {
  row: Row
  markerName: string
}

export function isDescendant(row: Row, ancestor: Row): boolean {
  const ancestorId = ancestor.id
  let parent = row.parent
  while (parent) {
    if (parent.id === ancestorId) {
      return true
    }
    parent = parent.parent
  }
  return false
}

export function nextRowAfterSubtree(row: Row): Row | undefined {
  let current: Row | undefined = row
  while (current) {
    if (current.nextSibling) {
      return current.nextSibling
    }
    current = current.parent
  }
  return undefined
}

export function walkVisibleMarkerRows(
  root: Row,
  stopRow: Row | undefined,
  visit: (marker: VisibleMarkerRow) => void
): void {
  const walkContainer = (container: Row): boolean => {
    let child: Row | undefined = container.firstChild
    while (child) {
      const containsStop = stopRow
        ? isSameRow(child, stopRow) || isDescendant(stopRow, child)
        : false

      if (child.type === 'heading') {
        if (stopRow && isSameRow(child, stopRow)) return true
        if (walkContainer(child)) return true
        child = child.nextSibling
        continue
      }

      const markerName = markerNameForRow(child)
      if (markerName) {
        visit({ row: child, markerName })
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

function markerNameForRow(row: Row): string | null {
  if (row.type === 'note') return null
  const markerMatch = row.text.string.trim().toLowerCase().match(/^<([^>]+)>$/)
  return markerMatch ? markerMatch[1] : null
}

function isSameRow(a: Row, b: Row): boolean {
  return a.id === b.id
}
