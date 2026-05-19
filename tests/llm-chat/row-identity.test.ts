import assert from 'node:assert/strict'
import { rowMatchesIdentity, stableRowIdentity } from '../../src/llm-chat.bkext/app/row-identity'
import { test } from './test-harness'

test('stableRowIdentity uses the Bike persistent row id', () => {
  const row = {
    id: 42,
    persistentId: 'existing-pid',
    ensuredPersistentId: 'stable-pid'
  }

  assert.equal(stableRowIdentity(row as any), 'stable-pid')
})

test('rowMatchesIdentity supports runtime numeric ids and persistent ids', () => {
  const row = {
    id: 42,
    persistentId: 'stable-pid'
  }

  assert.equal(rowMatchesIdentity(row as any, 42), true)
  assert.equal(rowMatchesIdentity(row as any, 7), false)
  assert.equal(rowMatchesIdentity(row as any, 'stable-pid'), true)
  assert.equal(rowMatchesIdentity(row as any, 'other-pid'), false)
})
