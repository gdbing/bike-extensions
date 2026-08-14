export type RowType =
  | 'row'
  | 'body'
  | 'heading'
  | 'quote'
  | 'code'
  | 'note'
  | 'unordered'
  | 'ordered'
  | 'task'
  | 'hr'

interface FakeText {
  string: string
  readonly count: number
  replace(range: [number, number], value: string): void
  toMarkdown(): string
}

export interface FakeRow {
  id: string
  text: FakeText
  level: number
  parent?: FakeRow
  nextSibling?: FakeRow
  children: FakeRow[]
  type?: RowType
  attributes?: Record<string, string>
  format?: 'plain' | 'markdown'
  setAttribute?(key: string, value: string): void
  removeAttribute?(key: string): void
}

export class FakeOutline {
  root: FakeRow

  constructor(children: FakeRow[]) {
    this.root = createRow('', undefined, 'row', 0)
    for (const child of children) {
      this.appendChild(this.root, child)
    }
    this.relinkSiblings(this.root)
  }

  insertRows(
    rows: {
      text?: string
      type?: RowType
      attributes?: Record<string, string>
      format?: 'plain' | 'markdown'
    }[],
    parent: FakeRow = this.root,
    before?: FakeRow
  ): FakeRow[] {
    const newRows = rows.map(row => createRow(
      row.text ?? '',
      parent,
      row.type ?? 'row',
      undefined,
      row.attributes,
      row.format
    ))
    const children = parent.children

    if (before) {
      const index = children.indexOf(before)
      if (index === -1) {
        children.push(...newRows)
      } else {
        children.splice(index, 0, ...newRows)
      }
    } else {
      children.push(...newRows)
    }

    this.relinkSiblings(parent)
    return newRows
  }

  moveRows(rows: FakeRow[], parent: FakeRow = this.root, before?: FakeRow): void {
    const parents = new Set<FakeRow>()

    for (const row of rows) {
      const currentParent = row.parent
      if (!currentParent) continue
      currentParent.children = currentParent.children.filter(child => child !== row)
      parents.add(currentParent)
    }

    const insertParent = parent
    let insertIndex = before ? insertParent.children.indexOf(before) : insertParent.children.length
    if (insertIndex < 0) insertIndex = insertParent.children.length

    for (const row of rows) {
      row.parent = insertParent
      row.level = insertParent.level + 1
      insertParent.children.splice(insertIndex, 0, row)
      insertIndex += 1
    }

    parents.add(insertParent)
    for (const target of parents) {
      this.relinkSiblings(target)
    }
  }

  removeRows(rows: FakeRow[]): void {
    for (const row of rows) {
      const parent = row.parent
      if (!parent) continue
      parent.children = parent.children.filter(child => child !== row)
      this.relinkSiblings(parent)
    }
  }

  transaction(_options: { animate?: string }, fn: () => void): void {
    fn()
  }

  // Unused Outline methods for this test suite
  private appendChild(parent: FakeRow, child: FakeRow): void {
    child.parent = parent
    child.level = parent.level + 1
    parent.children.push(child)
  }

  private relinkSiblings(parent: FakeRow): void {
    for (let index = 0; index < parent.children.length; index += 1) {
      const current = parent.children[index]
      current.nextSibling = parent.children[index + 1]
      // Propagate level/parent to nested children for consistency
      for (const child of current.children) {
        child.parent = current
        child.level = current.level + 1
      }
      this.relinkSiblings(current)
    }
  }
}

let idCounter = 0
export function createRow(
  text: string,
  parent?: FakeRow,
  type: RowType = 'row',
  level?: number,
  rowAttributes?: Record<string, string>,
  format?: 'plain' | 'markdown'
): FakeRow {
  const fakeText: FakeText = {
    string: text,
    get count() {
      return Array.from(fakeText.string).length
    },
    replace(_range, value) {
      fakeText.string = value
    },
    toMarkdown() {
      return fakeText.string
    }
  }

  const attributes: Record<string, string> = rowAttributes ? { ...rowAttributes } : {}
  return {
    id: `row-${++idCounter}`,
    text: fakeText,
    type,
    level: level ?? (parent ? parent.level + 1 : 1),
    parent,
    children: [],
    nextSibling: undefined,
    attributes,
    format,
    setAttribute(key, value) {
      attributes[key] = value
    },
    removeAttribute(key) {
      delete attributes[key]
    }
  }
}
