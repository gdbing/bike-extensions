import type { Row } from 'bike/app'

export type RowIdentity = number | string

export function stableRowIdentity(row: Row): string {
  return row.ensuredPersistentId
}

export function rowMatchesIdentity(row: Row, identity: RowIdentity): boolean {
  if (typeof identity === 'number') {
    return row.id === identity
  }
  return row.persistentId === identity
}
