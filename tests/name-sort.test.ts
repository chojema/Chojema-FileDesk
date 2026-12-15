import { test } from 'node:test'
import assert from 'node:assert/strict'
import { names, nameSortKey } from '../src/renderer/src/name-sort'

const compareNames = (a: string, b: string) => names.compare(nameSortKey(a), nameSortKey(b))

test('names sort by numeric value, Latin, then Hangul', () => {
  const expected = ['0e', '0가', '02', '15', 'a2', 'A10', 'Z', '가', '나2', '나10']
  assert.deepEqual([...expected].reverse().sort(compareNames), expected)
  assert.equal(compareNames('FILE.txt', 'file.txt'), 0)
  assert.equal(compareNames('한글', '한글'.normalize('NFD')), 0)
})

test('common Explorer punctuation sorts consistently at the start and inside names', () => {
  for (const prefix of ['', '자료']) {
    const expected = ['!', '#', '$', '(', '@', '[', '_', '~', '+', '=', '2', 'B', '가'].map(s => prefix + s + '1.txt')
    assert.deepEqual([...expected].reverse().sort(compareNames), expected)
  }
})
