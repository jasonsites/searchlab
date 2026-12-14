import { matchesGlob } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { ProxySession } from './proxy.js'
import { localFetch, validateIndex } from './search.js'

const host = 'http://search-auth-proxy:9200'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function remoteIndices(proxy: ProxySession) {
  const result = await proxy.read('/_cat/indices?format=json&h=index&s=index&expand_wildcards=open')
  if (!Array.isArray(result)) throw new Error('Invalid remote index list.')
  return result
    .map((row) => {
      if (typeof row?.index !== 'string') throw new Error('Invalid remote index name.')
      return { index: row.index as string }
    })
    .filter((row) => !row.index.startsWith('.'))
}

// Never copy cluster identity, allocation policies, pipelines or aliases.
const portable = [
  'analysis',
  'similarity',
  'mapping',
  'max_ngram_diff',
  'max_shingle_diff',
  'knn',
  'knn.algo_param',
  'sort',
  'query',
  'highlight',
  'max_result_window',
]

export function definitionFor(
  settings: Record<string, unknown>,
  mappings: Record<string, unknown>,
) {
  const issues: string[] = []
  if (String(settings.hidden) === 'true') issues.push('Hidden indices are not supported.')
  if (record(mappings._source) && String(mappings._source.enabled) === 'false')
    issues.push('Source documents are unavailable (_source is disabled).')
  if (
    record(mappings._source) &&
    [mappings._source.includes, mappings._source.excludes].some((value) =>
      Array.isArray(value) ? value.length > 0 : Boolean(value),
    )
  )
    issues.push(
      'Filtered _source cannot reproduce all indexed fields. Choose an unfiltered source.',
    )
  if (record(settings.analysis)) {
    const plugins = new Set<string>()
    for (const group of Object.values(settings.analysis)) {
      if (!record(group)) continue
      for (const component of Object.values(group)) {
        if (!record(component)) continue
        const plugin = /^(phonetic|icu|kuromoji|nori|smartcn|stempel|ukrainian)(?:_|$)/.exec(
          String(component.type),
        )
        if (plugin) plugins.add(`analysis-${plugin[1]}`)
        if (Object.keys(component).some((key) => key.endsWith('_path')))
          issues.push('File-based analysis needs external resources and cannot be cloned.')
      }
    }
    for (const plugin of plugins) issues.push(`Missing stock OpenSearch plugin: ${plugin}.`)
  }
  const index = Object.fromEntries(
    Object.entries(settings).filter(([key]) => portable.includes(key)),
  )
  return {
    definition: { settings: { ...index, number_of_shards: 1, number_of_replicas: 0 }, mappings },
    issues,
  }
}

async function readSource(proxy: ProxySession, index: string) {
  validateIndex(index)
  const result = await proxy.read(`/${index}`)
  if (!record(result) || Object.keys(result).length !== 1 || !Object.hasOwn(result, index))
    throw new Error('Expected a single concrete remote index, not an alias.')
  const source = result[index]
  if (
    !record(source) ||
    !record(source.settings) ||
    !record(source.settings.index) ||
    !record(source.mappings)
  )
    throw new Error('Remote index settings or mappings are missing.')
  const counts = await proxy.read(`/${index}/_count`)
  if (
    !record(counts) ||
    typeof counts.count !== 'number' ||
    !Number.isSafeInteger(counts.count) ||
    counts.count < 0
  )
    throw new Error('Remote count is unavailable.')
  return { index, count: counts.count, settings: source.settings.index, mappings: source.mappings }
}

export async function inspectRemote(proxy: ProxySession, index: string) {
  const source = await readSource(proxy, index)
  const { issues } = definitionFor(source.settings, source.mappings)
  return { ...source, issues }
}

// The local API may embed upstream error bodies or documents. Report only
// status and controlled hints, never raw task errors or failed bulk items.
async function local(path: string, method = 'GET', body?: object, signal?: AbortSignal) {
  const response = await localFetch(path, method, JSON.stringify(body), signal)
  if (!response.ok) throw new Error(`Local ${method} ${path} failed (HTTP ${response.status}).`)
  const result = await response.json()
  if (result.timed_out || result._shards?.failed)
    throw new Error('Local operation timed out or returned partial results.')
  return result
}

export function checkCopy(result: unknown, expected: number) {
  if (
    !record(result) ||
    !Array.isArray(result.failures) ||
    result.timed_out !== false ||
    result.failures.length ||
    result.version_conflicts !== 0 ||
    result.updated !== 0 ||
    result.created !== expected ||
    result.total !== expected ||
    result.canceled ||
    result.cancelled
  ) {
    const created =
      record(result) && Number.isSafeInteger(result.created) ? result.created : 'unknown'
    const failures =
      record(result) && Array.isArray(result.failures) ? result.failures.length : 'unknown'
    throw new Error(
      `Reindex failed: copied ${created} of ${expected}; failures: ${failures}; timed out: ${record(result) && result.timed_out === true}.`,
    )
  }
  return { count: expected, batches: result.batches, failures: 0, timedOut: false }
}

async function copy(
  source: string,
  target: string,
  expected: number,
  signal: AbortSignal,
  limit?: number,
) {
  signal.throwIfAborted()
  const { task } = await local('/_reindex?wait_for_completion=false&refresh=true', 'POST', {
    source: { remote: { host }, index: source, size: Math.min(limit ?? 100, 100) },
    dest: { index: target, op_type: 'create' },
    max_docs: limit,
  })
  if (typeof task !== 'string' || !/^[\w-]+:\d+$/.test(task))
    throw new Error('Missing reindex task ID.')
  const path = `/_tasks/${task}`
  let completed = false
  try {
    for (;;) {
      signal.throwIfAborted()
      const job = await local(path, 'GET', undefined, signal)
      if (typeof job.completed !== 'boolean') throw new Error('Invalid reindex task response.')
      if (job.completed) {
        completed = true
        if (job.error) {
          // OpenSearch skips refresh=true when a later scroll request fails.
          // Make successful batches visible to the next index inspection.
          await local(`/${target}/_refresh`, 'POST')
          const copied = Number(job.task?.status?.created)
          throw new Error(
            `Reindex task failed (copied ${Number.isSafeInteger(copied) ? copied : 'unknown'}). Check source permissions, session expiry and upstream timeouts.`,
          )
        }
        const summary = checkCopy(job.response, expected)
        const { count } = await local(`/${target}/_count`)
        if (count !== expected) throw new Error(`Local count does not match ${expected}.`)
        return summary
      }
      await delay(500, undefined, { signal })
    }
  } finally {
    if (!completed) await local(`${path}/_cancel`, 'POST')
  }
}

async function matchesTemplate(target: string) {
  // Simulating our own definition does not account for templates applied on PUT.
  const effective = await local(`/_index_template/_simulate_index/${target}`, 'POST')
  if (effective.template) return true
  // The simulation API only resolves composable templates, not legacy templates.
  const legacy = await local('/_template?filter_path=*.index_patterns')
  return Object.values(legacy).some(
    (template) =>
      record(template) &&
      Array.isArray(template.index_patterns) &&
      template.index_patterns.some((pattern) => matchesGlob(target, pattern)),
  )
}

export async function clone(
  proxy: ProxySession,
  remote: string,
  index: string,
  target: string,
  dryRun: boolean,
  limit?: number,
) {
  validateIndex(target)
  const source = await readSource(proxy, index)
  const { definition, issues } = definitionFor(source.settings, source.mappings)
  const exists = await localFetch(`/${target}`, 'HEAD')
  if (exists.ok) issues.push(`Index "${target}" already exists. Choose another --as name.`)
  else if (exists.status !== 404) throw new Error('Cannot check the destination index.')
  else if (await matchesTemplate(target))
    issues.push('A local index template could alter this copy. Choose an unmatched --as name.')
  const { nodes } = await local('/_nodes/settings?filter_path=nodes.*.settings.reindex')
  const node = nodes && Object.values(nodes)[0]
  if (
    !record(node) ||
    !record(node.settings) ||
    !record(node.settings.reindex) ||
    !record(node.settings.reindex.remote) ||
    node.settings.reindex.remote.allowlist !== 'search-auth-proxy:9200'
  )
    issues.push(
      'Proxy is not allowlisted. Run searchlab down and searchlab up to update the stack.',
    )

  // This validates analyzer factories and mappings on the actual destination
  // without installing a template or creating a throwaway index.
  const simulation = await localFetch(
    '/_index_template/_simulate',
    'POST',
    JSON.stringify({ index_patterns: [target], priority: 99999, template: definition }),
  )
  if (simulation.status === 400)
    issues.push(
      'Local OpenSearch rejected the planned settings or mappings. Check analysis plugins and field types.',
    )
  else if (!simulation.ok)
    throw new Error(`Cannot validate the index definition (HTTP ${simulation.status}).`)
  await simulation.body?.cancel()
  const expected = Math.min(limit ?? source.count, source.count)
  const plan = { remote, index, target, limit, expected, dryRun }
  if (dryRun) return { ...plan, definition, issues }
  if (issues.length) throw new Error(issues.join(' '))
  proxy.signal.throwIfAborted()
  try {
    const created = await local(`/${target}`, 'PUT', definition)
    if (!created.acknowledged) throw new Error('Index creation was not acknowledged.')
    return { ...plan, ...(await copy(index, target, expected, proxy.signal, limit)) }
  } catch (error) {
    const reason = proxy.signal.aborted ? 'Interrupted.' : (error as Error).message
    throw new Error(`Index "${target}" may be incomplete. ${reason}`)
  }
}
