import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { join } from 'node:path'
import type { Workspace } from './workspaces.js'

export const resources = join(import.meta.dirname, '../resources')
export function dockerEnv() {
  // Ignore the caller's Compose project, .env and AWS credential providers.
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(COMPOSE_|AWS_|AMAZON_|ENDPOINT$|REGION$)/i.test(key),
      ),
    ),
    COMPOSE_DISABLE_ENV_FILE: '1',
  }
}
export const endpoints = {
  opensearch: 'http://127.0.0.1:9200',
  dashboards: 'http://127.0.0.1:5601',
}

export interface Container {
  workspace: string
  project: string
  service: string
  state: string
}

// The CLI talks to HTTP services on this machine, not on the Docker host.
export function checkLocalDocker() {
  const context = spawnSync(
    'docker',
    ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
    {
      encoding: 'utf8',
      env: dockerEnv(),
      timeout: 10000,
    },
  )
  if (context.status !== 0)
    throw new Error(
      `Docker unavailable. Check docker context show. ${context.stderr?.trim() || context.error?.message || ''}`,
    )
  if (!/^(unix|npipe):\/\//.test(context.stdout.trim()))
    throw new Error(
      'SearchLab requires a local Docker socket. Check DOCKER_HOST and docker context show.',
    )
}

export async function checkPorts() {
  for (const url of Object.values(endpoints)) {
    const { hostname, port } = new URL(url)
    await new Promise<void>((resolve, reject) => {
      const server = createServer()
      server.once('error', (error: NodeJS.ErrnoException) => {
        reject(
          error.code === 'EADDRINUSE'
            ? new Error(`Port ${port} is already in use. Free it before running searchlab up.`)
            : error,
        )
      })
      server.listen(Number(port), hostname, () => server.close(() => resolve()))
    })
  }
}

export function inventory(): Container[] {
  checkLocalDocker()
  const format = [
    '{{.Label "io.searchlab.workspace"}}',
    '{{.Label "com.docker.compose.project"}}',
    '{{.Label "com.docker.compose.service"}}',
    '{{.State}}',
    '{{.Status}}',
  ].join('|')
  const result = spawnSync(
    'docker',
    ['ps', '--filter', 'label=io.searchlab.workspace', '--format', format],
    {
      encoding: 'utf8',
      env: dockerEnv(),
      timeout: 15000,
    },
  )
  if (result.status !== 0) {
    throw new Error(
      `Docker unavailable. Start Docker and check "docker ps". ${result.stderr?.trim() || result.error?.message || ''}`,
    )
  }
  return result.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [workspace, project, service, state, status] = line.split('|')
      if (!workspace || !project || !service || !state || !status) {
        throw new Error('Cannot identify the running SearchLab containers. Check docker ps.')
      }
      return {
        workspace,
        project,
        service,
        state: state === 'running' && status.includes('(healthy)') ? 'ready' : status,
      }
    })
}

export function describe(workspace: Workspace, containers: Container[]) {
  const local = containers.filter((c) => c.project === workspace.project)
  const service = (name: string) => local.find((c) => c.service === name)?.state ?? 'stopped'
  const services = { opensearch: service('opensearch'), dashboards: service('dashboards') }
  const ready = Object.values(services).every((state) => state === 'ready')
  return {
    workspace: workspace.name,
    stack: !local.length ? 'stopped' : ready ? 'running' : 'not ready',
    services,
    endpoints,
  }
}

export function assertNoOtherStack(target: Workspace, containers: Container[]) {
  const other = containers.find((c) => c.project !== target.project)
  if (other) throw new Error(`"${other.workspace}" is running. Run searchlab down first.`)
}

export function compose(workspace: Workspace, args: string[]) {
  checkLocalDocker()
  const result = spawnSync(
    'docker',
    ['compose', '--project-name', workspace.project, '--file', 'compose.yml', ...args],
    {
      cwd: resources,
      env: { ...dockerEnv(), SEARCHLAB_WORKSPACE: workspace.name },
      stdio: ['ignore', args[0] === 'logs' ? 'inherit' : process.stderr, 'inherit'],
    },
  )
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(
      `Compose ${args[0]} failed. Check Docker Compose, ports 9200/5601 and searchlab logs.`,
    )
  }
}

export function openDashboard() {
  const url = endpoints.dashboards
  if (process.platform === 'darwin') return spawnSync('open', [url]).status === 0
  if (process.platform === 'win32') return spawnSync('explorer.exe', [url]).status === 0
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false
  return spawnSync('xdg-open', [url]).status === 0
}
