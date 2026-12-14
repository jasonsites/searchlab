// End-to-end check of the actual npm artifact. Requires a local Docker daemon.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { setGlobalProxyFromEnv } from 'node:http'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

setGlobalProxyFromEnv({ ...process.env, no_proxy: '*' })
const root = mkdtempSync(join(tmpdir(), 'searchlab-release-'))
const second = join(root, 'another-directory')
mkdirSync(second)
const prefix = join(root, 'prefix')
const cli = join(prefix, 'bin/searchlab')
const env = {
  ...process.env,
  HOME: root,
  DOCKER_CONFIG: process.env.DOCKER_CONFIG || join(homedir(), '.docker'),
}
for (const key of Object.keys(env)) {
  if (/^(AWS_|AMAZON_|COMPOSE_|SEARCHLAB_|ENDPOINT$|REGION$)/.test(key)) delete env[key]
}
const projects = new Set()
function run(args, { cwd = root, code = 0, variables = {} } = {}) {
  const result = spawnSync(cli, args, {
    cwd,
    env: { ...env, ...variables },
    encoding: 'utf8',
    timeout: 300000,
  })
  if (result.error) throw result.error
  assert.equal(result.status, code, `${args.join(' ')}: ${result.stderr}\n${result.stdout}`)
  return result
}
function json(args, options) {
  return JSON.parse(run([...args, '--json'], options).stdout)
}
function install(archive) {
  execFileSync('npm', [
    'install',
    '--offline',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--global',
    '--prefix',
    prefix,
    archive,
  ])
}
function start() {
  const selected = json(['status']).workspace
  const project = json(['workspace', 'use', selected]).project
  assert.match(project, /^searchlab-(default|ecommerce)-[a-f0-9]{8}$/)
  projects.add(project)
  const status = json(['up'])
  assert.equal(status.stack, 'running')
  return status
}

try {
  const tar = execFileSync('npm', ['pack', '--silent', '--pack-destination', root], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .at(-1)
  const archive = join(root, tar)
  install(archive)
  assert.match(run(['--help']).stdout, /workspace use/)
  const unavailable = { DOCKER_HOST: `unix://${root}/missing.sock`, DOCKER_CONTEXT: '' }
  const remote = { DOCKER_HOST: 'tcp://127.0.0.1:43217', DOCKER_CONTEXT: '' }
  assert.match(run(['demo'], { variables: remote, code: 1 }).stderr, /local Docker socket/)
  assert.equal(json(['dataset', 'list'], { variables: unavailable })[0].name, 'ecommerce')
  assert.equal(json(['status'], { variables: unavailable, code: 1 }).stack, 'unknown')
  assert.match(run(['up'], { variables: unavailable, code: 1 }).stderr, /Docker unavailable/)
  assert.equal(json(['status']).stack, 'stopped')
  assert.equal(json(['workspace', 'list'])[0].name, 'default')
  console.log('Packed global install, offline metadata and unavailable Docker passed')

  const occupied = createServer().listen(5601, '127.0.0.1')
  await once(occupied, 'listening')
  try {
    assert.match(run(['up'], { code: 1 }).stderr, /5601 is already in use/)
    assert.ok(occupied.listening)
    assert.equal(json(['status']).stack, 'stopped')
  } finally {
    occupied.close()
    await once(occupied, 'close')
  }

  // Simulate another CLI being killed without running a JS cleanup handler.
  const holder = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { Workspaces } from './prefix/lib/node_modules/@jasonsites/searchlab/dist/workspaces.js'
    const store = new Workspaces()
    await store.exclusive(() => {
      process.send(store.state)
      return new Promise(resolve => process.once('message', resolve))
    })
  `,
    ],
    { cwd: root, env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  )
  try {
    const [state] = await once(holder, 'message', { signal: AbortSignal.timeout(10000) })
    assert.equal(state, join(root, '.local/state/searchlab'))
    assert.match(run(['workspace', 'use', 'default'], { code: 1 }).stderr, /busy/)
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) {
      const exited = once(holder, 'exit')
      holder.kill('SIGKILL')
      await exited
    }
  }
  console.log('Blocked remote context, occupied port and concurrent operation; killed lock holder')

  const initial = start()
  assert.equal(initial.workspace, 'default')
  assert.deepEqual(json(['up'], { cwd: second }), initial)
  assert.equal(json(['status'], { cwd: second }).stack, 'running')
  assert.equal(run(['dashboard', '--url']).stdout.trim(), initial.endpoints.dashboards)
  const response = await fetch(`${initial.endpoints.dashboards}/api/status?v8format=true`)
  assert.equal((await response.json()).status.overall.level, 'available')
  const ports = execFileSync(
    'docker',
    [
      'ps',
      '--filter',
      `label=com.docker.compose.project=${[...projects][0]}`,
      '--format',
      '{{.Ports}}',
    ],
    { encoding: 'utf8' },
  )
  for (const port of [9200, 5601]) assert.ok(ports.includes(`127.0.0.1:${port}->`))
  assert.doesNotMatch(ports, /0\.0\.0\.0:|\[::\]:/)
  const expected = json(['dataset', 'inspect', 'ecommerce']).count
  assert.equal(json(['demo']).count, expected)
  assert.match(run(['demo'], { code: 1 }).stderr, /already exists/)
  assert.equal(json(['index', 'inspect', 'products']).count, expected)
  assert.equal(json(['index', 'list']).find((row) => row.index === 'products').count, expected)
  // A local query must still work with Node routed through an unreachable proxy.
  const result = json(['query', 'products', '--text', 'running shoes'], {
    variables: {
      NODE_USE_ENV_PROXY: '1',
      http_proxy: 'http://127.0.0.1:1',
      HTTP_PROXY: 'http://127.0.0.1:1',
      no_proxy: '',
      NO_PROXY: '',
    },
  })
  assert.ok(result.hits.hits.some((hit) => hit._id === 'ridge'))
  const viaDashboards = await fetch(
    `${initial.endpoints.dashboards}/api/console/proxy?path=products%2F_count&method=GET`,
    {
      method: 'POST',
      headers: { 'osd-xsrf': 'searchlab-test' },
    },
  )
  assert.equal((await viaDashboards.json()).count, expected)
  writeFileSync(
    join(second, 'example.json'),
    JSON.stringify({ query: { ids: { values: ['tempo'] } } }),
  )
  const hits = json(['query', 'products', '--file', 'example.json'], { cwd: second }).hits.hits
  assert.deepEqual(
    hits.map((hit) => hit._id),
    ['tempo'],
  )
  console.log(
    'Local stack, loopback bindings, Dashboards, demo, duplicate protection and queries passed',
  )

  const other = json(['workspace', 'create', 'ecommerce'])
  assert.match(
    run(['workspace', 'use', 'ecommerce'], { code: 1 }).stderr,
    /default.*searchlab down/,
  )
  assert.deepEqual(json(['status']), initial)
  assert.equal(json(['down'], { cwd: second }).stack, 'stopped')
  assert.equal(json(['workspace', 'use', 'ecommerce']).project, other.project)
  assert.equal(json(['status']).stack, 'stopped')
  assert.equal(start().workspace, 'ecommerce')
  assert.deepEqual(json(['index', 'list']), [])
  assert.equal(json(['dataset', 'load', 'ecommerce', '--as', 'catalog']).count, expected)
  const different = await fetch(
    `${initial.endpoints.opensearch}/products/_doc/only-here?refresh=true`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Workspace marker' }),
    },
  )
  assert.equal(different.status, 201)
  assert.equal(json(['index', 'inspect', 'products']).count, 1)
  run(['down'])
  install(archive)
  assert.equal(json(['status']).workspace, 'ecommerce')
  run(['workspace', 'use', 'default'])
  start()
  assert.equal(json(['index', 'inspect', 'products']).count, expected)
  assert.equal(
    json(['index', 'list']).some((row) => row.index === 'catalog'),
    false,
  )
  run(['down'])
  assert.equal(json(['down']).stack, 'stopped')
  console.log(
    'Explicit switching, independent indices, reinstall, persistence and idempotent shutdown passed',
  )
} finally {
  // Only remove disposable projects created by this test installation.
  for (const project of projects) {
    execFileSync(
      'docker',
      ['compose', '-p', project, '-f', 'resources/compose.yml', 'down', '--volumes'],
      {
        env: { ...env, SEARCHLAB_WORKSPACE: 'test' },
        stdio: 'inherit',
      },
    )
  }
  rmSync(root, { recursive: true, force: true })
}
