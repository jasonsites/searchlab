// Exercise the installed artifact on a disposable Docker network. No AWS domain.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { setGlobalProxyFromEnv } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

setGlobalProxyFromEnv({ ...process.env, no_proxy: '*' })
const root = mkdtempSync(join(tmpdir(), 'searchlab-remote-'))
const cli = join(root, 'bin/searchlab')
const env = {
  ...process.env,
  HOME: root,
  DOCKER_CONFIG: process.env.DOCKER_CONFIG || join(homedir(), '.docker'),
}
for (const key of Object.keys(env)) {
  if (/^(AWS_|AMAZON_|COMPOSE_|SEARCHLAB_|ENDPOINT$|REGION$)/.test(key)) delete env[key]
}
const credentials = {
  AWS_ACCESS_KEY_ID: 'fixture-id',
  AWS_SECRET_ACCESS_KEY: 'fixture-secret',
  AWS_SESSION_TOKEN: 'fixture-token',
  AWS_CREDENTIAL_EXPIRATION: new Date(Date.now() + 3600000).toISOString(),
}
const options = {
  cwd: root,
  encoding: 'utf8',
  timeout: 300000,
  env: { ...env, ...credentials, PATH: `${root}:${env.PATH}`, ORIGINAL_PATH: env.PATH },
}
// Only the test harness can redirect the validated .invalid origin to HTTP.
// Everything including the Compose run, signer and network is real.
writeFileSync(
  join(root, 'docker'),
  `#!/bin/sh
export PATH="$ORIGINAL_PATH"
if [ "$1 $2" = "image inspect" ] && [ "$MISSING" = yes ]; then exit 1; fi
if [ -n "$ENDPOINT" ]; then
  [ "$ENDPOINT" = https://fixture.invalid ] || exit 2
  export ENDPOINT=http://fixture:8080
fi
exec docker "$@"
`,
  { mode: 0o700 },
)

function run(args, code = 0, variables = {}) {
  const result = spawnSync(cli, args.split(' '), {
    ...options,
    env: { ...options.env, ...variables },
  })
  if (result.error) throw result.error
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-(id|secret|token)/)
  assert.equal(result.status, code, `${args}: ${result.stderr}\n${result.stdout}`)
  return code ? result.stderr : result.stdout
}
function json(args, variables) {
  return JSON.parse(run(`${args} --json`, 0, variables))
}
function docker(...args) {
  return execFileSync('docker', args, {
    env: { ...env, SEARCHLAB_WORKSPACE: 'default', COMPOSE_DISABLE_ENV_FILE: '1' },
    encoding: 'utf8',
  }).trim()
}
let project
function clean() {
  assert.equal(docker('ps', '-aq', '--filter', `label=io.searchlab.signer=${project}`), '')
}
try {
  const tar = execFileSync('npm', ['pack', '--silent', '--pack-destination', root], {
    env,
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .at(-1)
  execFileSync(
    'npm',
    [
      'install',
      '--offline',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--global',
      '--prefix',
      root,
      join(root, tar),
    ],
    { env },
  )
  project = json('workspace use default').project
  assert.match(project, /^searchlab-default-[a-f0-9]{8}$/)
  const offline = {
    DOCKER_HOST: `unix://${root}/missing`,
    DOCKER_CONTEXT: '',
    AWS_SESSION_TOKEN: '',
  }
  const custom = 'remote add staging --endpoint https://fixture.invalid --region us-east-1'
  assert.match(run(custom, 2, offline), /--allow-custom-endpoint/)
  const add = `${custom} --allow-custom-endpoint`
  const remote = json(add, offline)
  assert.deepEqual(json('remote list', offline), [remote])
  assert.match(run(add, 1), /already exists/)
  run('workspace create second')
  run('workspace use second')
  assert.deepEqual(json('remote list'), [])
  run('workspace use default')
  assert.match(
    run('remote indices staging', 1, { MISSING: 'yes' }),
    /Preload search-auth-proxy:local/,
  )
  docker('compose', '-p', project, '-f', 'test/fixture.yml', 'up', '-d')
  assert.match(run('remote indices staging'), /catalog/)
  assert.equal(
    json('remote indices staging').some((row) => row.index === '.system'),
    false,
  )
  const inspection = json('remote inspect staging catalog')
  assert.equal(inspection.count, 207)
  assert.equal(inspection.settings.number_of_shards, '4')
  assert.match(run('remote inspect staging echo', 1), /Cannot read remote metadata/)
  assert.match(run('remote inspect staging phonetic'), /analysis-phonetic/)
  assert.match(run('remote inspect staging denied', 1), /403/)
  assert.match(run('remote inspect staging timeout', 1), /504/)
  assert.match(run('clone catalog --from staging --dry-run', 1), /searchlab up/)
  clean()
  const fixture = docker('compose', '-p', project, '-f', 'test/fixture.yml', 'ps', '-q', 'fixture')
  async function leaveStaleSigner() {
    const reads = () => docker('logs', fixture).split('GET /hang').length
    const before = reads()
    const reader = spawn(cli, ['remote', 'inspect', 'staging', 'hang'], options)
    const killed = once(reader, 'exit')
    try {
      const deadline = Date.now() + 30000
      while (reads() === before) {
        assert.ok(Date.now() < deadline && reader.exitCode === null, 'Metadata read did not start')
        await delay(200)
      }
    } finally {
      reader.kill('SIGKILL')
      await killed
    }
    assert.equal(docker('inspect', '--format', '{{.State.Running}}', `${project}-signer`), 'true')
  }
  await leaveStaleSigner()
  assert.match(run('remote indices staging', 1, { AWS_SESSION_TOKEN: '' }), /temporary AWS session/)
  clean()
  await leaveStaleSigner()
  assert.match(
    run('remote indices staging', 1, { AWS_CREDENTIAL_EXPIRATION: '2001-01-01T00:00:00Z' }),
    /expired/,
  )
  clean()
  await leaveStaleSigner()
  run('workspace use second')
  clean()
  run('workspace use default')
  console.log(
    'Offline connections, session checks and private signed discovery passed without a running stack',
  )

  assert.equal(json('up').stack, 'running')
  const plan = json('clone catalog --from staging --as baseline --dry-run')
  assert.deepEqual(plan.issues, [])
  assert.equal(plan.definition.settings.analysis.analyzer.catalog.type, 'custom')
  assert.equal(plan.definition.settings.uuid, undefined)
  assert.equal(plan.definition.settings.number_of_shards, 1)
  const blocked = json('clone phonetic --from staging --dry-run')
  assert.match(blocked.issues.join(' '), /analysis-phonetic/)
  const analyzer = blocked.definition.mappings.properties.name.analyzer
  const analysis = blocked.definition.settings.analysis
  assert.deepEqual(analysis.analyzer[analyzer].filter, ['lowercase', 'sounds'])
  assert.equal(analysis.filter.sounds.encoder, 'double_metaphone')
  assert.match(run('clone phonetic --from staging', 1), /analysis-phonetic/)
  // A destination template could silently mutate documents while preserving counts.
  for (const [path, definition] of [
    [
      '_ingest/pipeline/change-name',
      { processors: [{ set: { field: 'name', value: 'changed' } }] },
    ],
    [
      '_index_template/unsafe',
      {
        index_patterns: ['unsafe-*'],
        template: { settings: { 'index.default_pipeline': 'change-name' } },
      },
    ],
    [
      '_template/legacy',
      { index_patterns: ['legacy-*'], settings: { 'index.default_pipeline': 'change-name' } },
    ],
  ]) {
    const response = await fetch(`http://127.0.0.1:9200/${path}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(definition),
    })
    assert.ok(response.ok, await response.text())
  }
  for (const name of ['unsafe-copy', 'legacy-copy']) {
    const command = `clone catalog --from staging --as ${name}`
    assert.match(run(`${command} --dry-run`), /template/)
    assert.match(run(command, 1), /template/)
  }
  assert.deepEqual(json('index list'), [])
  const limited = json('clone catalog --from staging --as sample --limit 102')
  assert.equal(limited.count, 102)
  assert.equal(limited.batches, 2)
  assert.match(run('clone catalog --from staging --as sample', 1), /already exists/)
  assert.equal(json('index inspect sample').count, 102)
  const full = json('clone catalog --from staging')
  assert.equal(full.count, 207)
  assert.equal(full.batches, 3)
  assert.equal(full.failures, 0)
  assert.equal(full.timedOut, false)
  const copied = json('index inspect catalog')
  assert.equal(copied.settings.index.analysis.analyzer.catalog.type, 'custom')
  assert.equal(copied.mappings.properties.name.analyzer, 'catalog')
  const sample = await fetch('http://127.0.0.1:9200/catalog/_doc/207')
  assert.deepEqual((await sample.json())._source, { name: 'Shoe 207' })
  const dashboards = await fetch(
    'http://127.0.0.1:5601/api/console/proxy?path=catalog%2F_search&method=GET',
    { method: 'POST', headers: { 'osd-xsrf': 'searchlab-test' } },
  )
  assert.equal((await dashboards.json()).hits.total.value, 207)
  clean()
  console.log(
    'Planning, no overwrite, analysis checks, limited/full copies, IDs and Dashboards passed',
  )
  assert.match(run('clone partial --from staging', 1), /partial.*incomplete/)
  assert.equal(json('index inspect partial').count, 100)
  clean()
  const child = spawn(cli, ['clone', 'slow', '--from', 'staging'], options)
  let message = ''
  child.stderr.on('data', (chunk) => {
    message += chunk
  })
  const exit = once(child, 'close')
  try {
    const deadline = Date.now() + 30000
    while (!docker('logs', fixture).includes('POST /slow/_search')) {
      assert.ok(Date.now() < deadline && child.exitCode === null, message)
      await delay(200)
    }
    assert.equal(docker('port', `${project}-signer`), '')
    for (const service of ['opensearch', 'dashboards']) {
      const container = docker(
        'compose',
        '-p',
        project,
        '-f',
        'resources/compose.yml',
        'ps',
        '-q',
        service,
      )
      const config = JSON.parse(docker('inspect', '--format', '{{json .Config.Env}}', container))
      assert.equal(
        config.some((entry) => /^(AWS_|AMAZON_|ENDPOINT=|REGION=)/.test(entry)),
        false,
      )
    }
  } finally {
    child.kill('SIGINT')
    const [code] = await exit
    assert.equal(code, 1, message)
  }
  assert.match(message, /slow.*incomplete/)
  assert.doesNotMatch(message, /fixture-(secret|id|token)/)
  clean()
  const logs = docker('logs', fixture)
  for (const route of [
    'GET /_cat/indices',
    'GET /catalog',
    'GET /catalog/_count',
    'GET /',
    'POST /catalog/_search',
    'POST /_search/scroll',
    'DELETE /_search/scroll',
  ])
    assert.ok(logs.split('\n').includes(route), route)
  assert.doesNotMatch(logs, /UNSIGNED|UNEXPECTED/)
  run('remote remove staging', 0, offline)
  assert.deepEqual(json('remote list'), [])
  assert.equal(json('index inspect catalog').count, 207)
  console.log('Partial failure, interruption, private ports, cleanup and signed routes passed')
} finally {
  if (project) {
    docker(
      'compose',
      '-p',
      project,
      '-f',
      'test/fixture.yml',
      '-f',
      'resources/compose.yml',
      'down',
      '--volumes',
      '--remove-orphans',
    )
  }
  rmSync(root, { recursive: true, force: true })
}
