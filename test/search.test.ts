import { afterEach, describe, expect, it, vi } from 'vitest'
import { datasetInfo, loadDataset, query, searchBody, validateIndex } from '../src/search.js'
import { UsageError } from '../src/workspaces.js'

afterEach(() => vi.unstubAllGlobals())

describe('bundled dataset', () => {
  const info = datasetInfo('ecommerce')
  it('exposes offline metadata without returning all documents', () => {
    expect(info.fields).toContain('name')
    expect(info.count).toBeGreaterThan(0)
    expect(info).not.toHaveProperty('documents')
    expect(() => datasetInfo('missing')).toThrow(UsageError)
  })

  it('creates an index, uses create-only operations with stable IDs and checks count', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ acknowledged: true }))
      .mockResolvedValueOnce(Response.json({ errors: false, items: Array(info.count).fill({}) }))
      .mockResolvedValueOnce(Response.json({ count: info.count }))
    vi.stubGlobal('fetch', fetch)
    expect(await loadDataset('sample')).toMatchObject({ index: 'sample', count: info.count })
    const [create, bulk, count] = fetch.mock.calls
    expect(create?.[1]?.method).toBe('PUT')
    expect(bulk?.[0]).toBe('http://127.0.0.1:9200/sample/_bulk?refresh=true')
    const lines = String(bulk?.[1]?.body).split('\n')
    expect(lines.pop()).toBe('')
    expect(lines).toHaveLength(info.count * 2)
    const ids = lines.filter((_, i) => i % 2 === 0).map((line) => JSON.parse(line).create._id)
    expect(new Set(ids).size).toBe(info.count)
    expect(count?.[0]).toBe('http://127.0.0.1:9200/sample/_count')
  })

  it('never sends documents to an existing index', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({ error: { type: 'resource_already_exists_exception' } }, { status: 400 }),
      )
    vi.stubGlobal('fetch', fetch)
    await expect(loadDataset('existing')).rejects.toThrow(/already exists/)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('does not hide partial failures behind HTTP 200', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ acknowledged: true }))
      .mockResolvedValueOnce(Response.json({ errors: true }))
    vi.stubGlobal('fetch', fetch)
    await expect(loadDataset('test')).rejects.toThrow(/test.*incomplete/)
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

it.each(['*', 'a,b', '.system', '../_bulk', 'x/_search', 'Foo', 'index?x=true'])(
  'rejects nonlocal index path %s',
  (name) => {
    expect(() => validateIndex(name)).toThrow(UsageError)
  },
)

it('requires exactly one search input', () => {
  expect(() => searchBody()).toThrow(UsageError)
  expect(() => searchBody('test', 'query.json')).toThrow(UsageError)
  expect(() => searchBody('   ')).toThrow(UsageError)
})

it('reports timeouts rather than returning partial hits', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ timed_out: true })))
  await expect(query('test', searchBody('running'))).rejects.toThrow(/incomplete/)
})
