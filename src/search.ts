import { readFileSync } from 'node:fs'
import { endpoints } from './stack.js'
import { UsageError } from './workspaces.js'

interface Dataset {
  name: string
  description: string
  examples: string[]
  definition: { mappings: { properties: Record<string, unknown> } }
  documents: { id: string; [key: string]: unknown }[]
}

const dataset: Dataset = JSON.parse(
  readFileSync(new URL('../resources/ecommerce.json', import.meta.url), 'utf8'),
)

export function datasetInfo(name: string) {
  if (name !== dataset.name)
    throw new UsageError(`Unknown dataset "${name}". Run searchlab dataset list.`)
  const { documents, definition, ...metadata } = dataset
  return {
    ...metadata,
    count: documents.length,
    fields: Object.keys(definition.mappings.properties),
  }
}

export function validateIndex(name: string) {
  if (!/^[a-z0-9][a-z0-9._-]{0,254}$/.test(name)) {
    throw new UsageError('Use a single lowercase index name starting with a letter or digit.')
  }
}

export function searchBody(text?: string, file?: string) {
  if ((text === undefined) === (file === undefined)) {
    throw new UsageError('Specify exactly one of --text <text> or --file <path>.')
  }
  if (file !== undefined) {
    const raw = readFileSync(file, 'utf8')
    try {
      const body = JSON.parse(raw)
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SyntaxError()
      return body
    } catch {
      throw new UsageError('Expected a JSON search object in the query file.')
    }
  }
  if (!text?.trim()) throw new UsageError('Provide non-empty search text.')
  return { query: { multi_match: { query: text, fields: ['*'], lenient: true } } }
}

export function localFetch(path: string, method = 'GET', body?: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(30000)
  return fetch(endpoints.opensearch + path, {
    method,
    body,
    redirect: 'error',
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    headers: {
      'content-type': path.endsWith('_bulk?refresh=true')
        ? 'application/x-ndjson'
        : 'application/json',
    },
  })
}

async function request(path: string, method = 'GET', body?: string) {
  const response = await localFetch(path, method, body)
  const data = await response.json()
  if (data.error?.type === 'resource_already_exists_exception') {
    throw new Error(
      `Index "${path.slice(1)}" already exists. Load a new copy with searchlab dataset load ecommerce --as <name>.`,
    )
  }
  if (!response.ok || data.timed_out || data._shards?.failed) {
    throw new Error(
      `OpenSearch ${method} ${path}: ${data.error?.reason ?? data.error ?? 'timed out or incomplete results'}`,
    )
  }
  return data
}

export async function loadDataset(index: string) {
  validateIndex(index)
  // Atomic create, never an existence check followed by an upsert.
  const created = await request(`/${index}`, 'PUT', JSON.stringify(dataset.definition))
  if (!created.acknowledged)
    throw new Error(`Creation of "${index}" was not acknowledged. Check searchlab index list.`)
  const lines = dataset.documents.flatMap(({ id, ...document }) => [
    JSON.stringify({ create: { _id: id } }),
    JSON.stringify(document),
  ])
  try {
    const response = await request(`/${index}/_bulk?refresh=true`, 'POST', lines.join('\n') + '\n')
    if (response.errors || response.items?.length !== dataset.documents.length) {
      throw new Error('Not all documents were accepted.')
    }
    const { count } = await request(`/${index}/_count`)
    if (count !== dataset.documents.length)
      throw new Error(`Expected ${dataset.documents.length} documents, got ${count}.`)
    return { index, count, example: `searchlab query ${index} --text "${dataset.examples[0]}"` }
  } catch (error) {
    throw new Error(`Index "${index}" may be incomplete. ${(error as Error).message}`)
  }
}

export async function listIndices() {
  const indices: Record<string, string>[] = await request(
    '/_cat/indices?format=json&h=index,health,docs.count,store.size&s=index',
  )
  return indices
    .filter((row) => !row.index?.startsWith('.'))
    .map((row) => ({
      index: row.index,
      health: row.health,
      count: Number(row['docs.count']),
      size: row['store.size'],
    }))
}

export async function inspectIndex(index: string) {
  validateIndex(index)
  const data = await request(`/${index}`)
  if (!Object.hasOwn(data, index))
    throw new Error(`Expected a concrete index, not an alias: ${index}`)
  const { count } = await request(`/${index}/_count`)
  return { index, count, settings: data[index].settings, mappings: data[index].mappings }
}

export async function query(index: string, body: object) {
  validateIndex(index)
  return request(`/${index}/_search`, 'POST', JSON.stringify(body))
}
