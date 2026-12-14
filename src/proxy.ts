import { execFile, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import type { Remote } from './remotes.js'
import { checkLocalDocker, dockerEnv, resources } from './stack.js'
import type { Workspace } from './workspaces.js'

const execute = promisify(execFile)
const image = 'search-auth-proxy:local'
const metadata = readFileSync(new URL('../resources/metadata.mjs', import.meta.url), 'utf8')

export function session(env: NodeJS.ProcessEnv) {
  const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN, AWS_CREDENTIAL_EXPIRATION } =
    env
  if (!AWS_ACCESS_KEY_ID?.trim() || !AWS_SECRET_ACCESS_KEY?.trim() || !AWS_SESSION_TOKEN?.trim()) {
    throw new Error(
      'Export a temporary AWS session: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_SESSION_TOKEN.',
    )
  }
  if (AWS_CREDENTIAL_EXPIRATION) {
    if (
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(
        AWS_CREDENTIAL_EXPIRATION,
      ) ||
      !Number.isFinite(Date.parse(AWS_CREDENTIAL_EXPIRATION))
    )
      throw new Error('Use an ISO 8601 timestamp with timezone for AWS_CREDENTIAL_EXPIRATION.')
    if (Date.parse(AWS_CREDENTIAL_EXPIRATION) <= Date.now())
      throw new Error('AWS session expired. Export a fresh temporary session and retry.')
  }
  return { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN, AWS_CREDENTIAL_EXPIRATION }
}

// Also recover a signer left by a killed CLI. Call only under the operation lock.
export function removeSigner(workspace: Workspace) {
  const options = { env: dockerEnv(), timeout: 15000, encoding: 'utf8' as const }
  const result = spawnSync(
    'docker',
    [
      'ps',
      '-aq',
      '--no-trunc',
      '--filter',
      `label=com.docker.compose.project=${workspace.project}`,
      '--filter',
      `label=io.searchlab.signer=${workspace.project}`,
    ],
    options,
  )
  const ids = result.stdout?.trim().split(/\s+/).filter(Boolean) ?? []
  if (
    result.status !== 0 ||
    ids.some((id) => !/^[a-f0-9]{64}$/.test(id)) ||
    (ids.length && spawnSync('docker', ['rm', '-f', ...ids], options).status !== 0)
  ) {
    throw new Error(
      `Cannot verify signer cleanup for ${workspace.project}. Check docker ps -a and retry searchlab down.`,
    )
  }
}

export interface ProxySession {
  signal: AbortSignal
  read: (path: string) => Promise<unknown>
}

export async function withProxy<T>(
  workspace: Workspace,
  remote: Remote,
  run: (proxy: ProxySession) => Promise<T>,
) {
  checkLocalDocker()
  // A killed CLI can leave a valid signer even if the new session is unusable.
  removeSigner(workspace)
  const credentials = session(process.env)
  const env = dockerEnv()
  if (
    spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { env, timeout: 10000 })
      .status !== 0
  )
    throw new Error(
      `Preload ${image} on the local Docker daemon. SearchLab never builds or pulls the proxy.`,
    )

  const controller = new AbortController()
  const { signal } = controller
  const interrupt = () => controller.abort(new Error('Import interrupted.'))
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  for (const name of signals) process.on(name, interrupt)
  const container = `${workspace.project}-signer`
  try {
    // Don't stream Compose output or include secret values in command arguments.
    const start = spawnSync(
      'docker',
      [
        'compose',
        '-p',
        workspace.project,
        '-f',
        'import.yml',
        'run',
        '--rm',
        '--pull',
        'never',
        '--no-deps',
        '-d',
        '--use-aliases',
        '--name',
        container,
        '--label',
        `io.searchlab.signer=${workspace.project}`,
        'search-auth-proxy',
      ],
      {
        cwd: resources,
        timeout: 30000,
        env: { ...env, ENDPOINT: remote.endpoint, REGION: remote.region, ...credentials },
      },
    )
    if (start.status !== 0)
      throw new Error(`Cannot start ${image}. Check local Docker Compose and the preloaded image.`)
    async function read(path: string) {
      let result
      try {
        const { stdout } = await execute(
          'docker',
          ['exec', container, 'node', '--input-type=module', '-e', metadata, '--', 'read', path],
          { env, signal, timeout: 75000, maxBuffer: 16 * 1024 * 1024 },
        )
        // Even a successful metadata response must not echo the signing session.
        if (
          [
            credentials.AWS_ACCESS_KEY_ID,
            credentials.AWS_SECRET_ACCESS_KEY,
            credentials.AWS_SESSION_TOKEN,
          ].some((value) => stdout.includes(value))
        )
          throw new Error('Unsafe metadata response.')
        result = JSON.parse(stdout)
      } catch {
        signal.throwIfAborted()
        throw new Error(
          'Cannot read remote metadata. Check the proxy image, network and session expiry.',
        )
      }
      if (result.status !== 200 || result.data?.timed_out || result.data?._shards?.failed) {
        const hint =
          result.status === 403
            ? 'Check read permissions, signing region and session expiry.'
            : result.status === 504
              ? 'Upstream timed out.'
              : 'Check the domain, index and network.'
        throw new Error(`Remote read failed (HTTP ${Number(result.status)}). ${hint}`)
      }
      return result.data
    }
    const result = await run({ read, signal })
    signal.throwIfAborted()
    return result
  } finally {
    for (const name of signals) process.off(name, interrupt)
    removeSigner(workspace)
  }
}
