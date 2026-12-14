import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parse } from '../src/args.js'
import { checkCopy, definitionFor, inspectRemote } from '../src/clone.js'
import { session } from '../src/proxy.js'
import { Remotes } from '../src/remotes.js'
import { UsageError, Workspaces } from '../src/workspaces.js'

it.each([
  'remote inspect staging',
  'remote list extra',
  'remote add staging --region us-east-1',
  'remote indices staging --allow-custom-endpoint',
  'remote indices staging --endpoint https://invalid',
  'clone catalog',
  'clone catalog --from test --limit 0',
  'clone catalog --from test --limit 2.5',
  'clone catalog --from test --limit 9007199254740992',
  'clone catalog --from test --secret foo',
  'clone catalog --from test extra',
])('rejects invalid remote syntax: %s', (input) => {
  expect(() => parse(input.split(' '))).toThrow(UsageError)
})

it('parses a single source index and requires an explicit remote', () => {
  expect(parse(['remote', 'inspect', 'dev', 'catalog'])).toMatchObject({
    arg: 'dev',
    index: 'catalog',
  })
  expect(parse(['clone', 'catalog', '--from', 'dev', '--limit', '101', '--dry-run'])).toMatchObject(
    {
      arg: 'catalog',
      values: { from: 'dev', limit: '101', 'dry-run': true },
    },
  )
})

it('only stores validated connection metadata, scoped to the selected workspace', () => {
  const home = mkdtempSync(join(tmpdir(), 'searchlab-remote-'))
  try {
    const store = new Workspaces(home)
    const remotes = new Remotes(store.config, store.current())
    for (const url of [
      'http://domain.invalid',
      'https://name:pwd@example.org',
      'https://example.org/path',
      'https://example.org?token=abc',
      'https://example.org#fragment',
      'https://name.us-east-1.aoss.amazonaws.com',
    ]) {
      expect(() => remotes.add('dev', url, 'us-east-1')).toThrow(UsageError)
    }
    expect(() => remotes.add('../dev', 'https://domain.invalid', 'us-east-1')).toThrow(UsageError)
    expect(() => remotes.add('dev', 'https://domain.invalid', '')).toThrow(UsageError)
    const endpoint = 'https://search-example-id.us-east-1.es.amazonaws.com'
    const dev = remotes.add('dev', `${endpoint}/`, 'us-east-1')
    expect(JSON.parse(readFileSync(join(remotes.directory, 'dev.json'), 'utf8'))).toEqual({
      name: 'dev',
      endpoint,
      region: 'us-east-1',
    })
    expect(remotes.list()).toEqual([dev])
    expect(new Remotes(store.config, store.create('another')).list()).toEqual([])
    remotes.remove('dev')
    expect(() => remotes.get('dev')).toThrow(/Unknown remote/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it('restricts AWS signing to managed endpoints in the selected region', () => {
  const home = mkdtempSync(join(tmpdir(), 'searchlab-endpoints-'))
  try {
    const store = new Workspaces(home)
    const remotes = new Remotes(store.config, store.current())
    for (const [region, host] of [
      ['us-east-1', 'vpc-example-id.us-east-1.es.amazonaws.com'],
      ['us-west-2', 'search-example-id.us-west-2.aos.on.aws'],
      ['cn-north-1', 'search-example-id.cn-north-1.es.amazonaws.com.cn'],
    ] as const) {
      const remote = remotes.add('dev', `https://${host}`, region)
      expect(remotes.get('dev')).toEqual(remote)
      remotes.remove('dev')
    }
    for (const host of [
      'search-example-id.us-west-2.es.amazonaws.com',
      'example.us-east-1.aoss.amazonaws.com',
      'example.us-east-1.aoss.on.aws',
      'example.s3.amazonaws.com',
      'search-example-id.us-east-1.es.amazonaws.com.cn',
    ]) {
      expect(() => remotes.add('dev', `https://${host}`, 'us-east-1', true)).toThrow(UsageError)
    }
    const lookalike = 'https://search-example-id.us-east-1.es.amazonaws.com.invalid'
    expect(() => remotes.add('dev', lookalike, 'us-east-1')).toThrow(/--allow-custom-endpoint/)
    const custom = remotes.add('dev', 'https://example.invalid/', 'us-east-1', true)
    expect(remotes.get('dev')).toEqual(custom)
    const file = join(remotes.directory, 'dev.json')
    writeFileSync(file, JSON.stringify({ ...custom, endpoint: 'https://another.invalid' }))
    expect(() => remotes.get('dev')).toThrow(/Invalid configuration/)
    const legacy = { name: 'dev', endpoint: custom.endpoint, region: custom.region }
    writeFileSync(file, JSON.stringify(legacy))
    expect(() => remotes.get('dev')).toThrow(/Invalid configuration/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it('rejects static or expired credentials and selects only temporary session fields', () => {
  const pair = { AWS_ACCESS_KEY_ID: 'dummy', AWS_SECRET_ACCESS_KEY: 'dummy' }
  expect(() => session(pair)).toThrow(/temporary/)
  const temporary = { ...pair, AWS_SESSION_TOKEN: 'dummy' }
  expect(() => session({ ...temporary, AWS_CREDENTIAL_EXPIRATION: 'yesterday' })).toThrow(/ISO/)
  expect(() =>
    session({ ...temporary, AWS_CREDENTIAL_EXPIRATION: '2000-01-01T00:00:00Z' }),
  ).toThrow(/expired/)
  expect(
    session({ ...temporary, AWS_PROFILE: 'profile', AMAZON_SECRET_ACCESS_KEY: 'legacy' }),
  ).toEqual(temporary)
})

it('does not accept an alias or a multi-index source', async () => {
  for (const result of [{ other: {} }, { catalog: {}, other: {} }]) {
    const proxy = { read: async () => result, signal: new AbortController().signal }
    await expect(inspectRemote(proxy, 'catalog')).rejects.toThrow(/concrete/)
  }
})

it.each([{ includes: ['name'] }, { excludes: ['private'] }, { excludes: 'hidden' }])(
  'blocks filtered _source: %j',
  (filter) => {
    expect(definitionFor({}, { _source: filter }).issues.join(' ')).toMatch(/Filtered _source/)
    expect(definitionFor({}, { _source: { includes: [], excludes: [] } }).issues).toEqual([])
  },
)

it('preserves analysis, omits generated settings and reports blockers', () => {
  const analysis = {
    filter: {
      sounds: { type: 'phonetic' },
      synonyms: { type: 'synonym', synonyms_path: 'custom.txt' },
    },
  }
  const mappings = { _source: { enabled: false } }
  const { definition, issues } = definitionFor(
    { uuid: 'unused', routing: {}, default_pipeline: 'no', analysis },
    mappings,
  )
  expect(definition).toEqual({
    settings: { number_of_shards: 1, number_of_replicas: 0, analysis },
    mappings,
  })
  expect(issues.join(' ')).toMatch(/_source.*File-based.*analysis-phonetic/)
})

it('rejects incomplete, conflicted, timed-out or internally failed HTTP 200 results', () => {
  const success = {
    created: 12,
    total: 12,
    updated: 0,
    version_conflicts: 0,
    timed_out: false,
    failures: [],
  }
  expect(checkCopy(success, 12)).toMatchObject({ count: 12, failures: 0, timedOut: false })
  for (const change of [
    { created: 11 },
    { timed_out: true },
    { version_conflicts: 1 },
    { updated: 1 },
    { failures: [{ reason: 'private contents' }] },
    { failures: null },
    { canceled: 'interrupted' },
  ]) {
    expect(() => checkCopy({ ...success, ...change }, 12)).toThrow(
      /^Reindex failed: copied \d+ of 12; failures: (\d+|unknown); timed out: (true|false)\.$/,
    )
  }
})
