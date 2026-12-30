import assert from 'node:assert/strict'
import test from 'node:test'
import { renameWithRetry } from '../src/util/fs.ts'

test('renameWithRetry retries transient Windows EPERM/EBUSY/EACCES and fails fast on ENOENT', async () => {
  const codes = ['EPERM', 'EBUSY', 'EACCES']
  let attempts = 0
  await renameWithRetry('a', 'b', 5, async () => {
    const code = codes[attempts++]
    if (code) {
      const err = Object.assign(new Error(`transient ${code}`), { code })
      throw err
    }
  })
  assert.equal(attempts, 4)

  let nonRetryAttempts = 0
  await assert.rejects(
    () =>
      renameWithRetry('a', 'b', 5, async () => {
        nonRetryAttempts++
        throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      }),
    { code: 'ENOENT' },
  )
  assert.equal(nonRetryAttempts, 1)

  let exhaustedAttempts = 0
  await assert.rejects(
    () =>
      renameWithRetry('a', 'b', 2, async () => {
        exhaustedAttempts++
        throw Object.assign(new Error('still locked'), { code: 'EPERM' })
      }),
    { code: 'EPERM' },
  )
  assert.equal(exhaustedAttempts, 2)
})
