import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { UsageError, validateName, type Workspace } from './workspaces.js'

export interface Remote {
  name: string
  endpoint: string
  region: string
  trustedCustomOrigin?: string
}

function connection(name: string, endpoint: string, region: string, allowCustom: boolean): Remote {
  validateName(name)
  if (
    typeof endpoint !== 'string' ||
    !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::443)?\/?$/i.test(
      endpoint,
    ) ||
    /\.aoss\./i.test(endpoint)
  ) {
    throw new UsageError(
      'Use a managed-domain HTTPS origin, without credentials, path or query. Serverless is not supported.',
    )
  }
  if (typeof region !== 'string' || !/^[a-z]{2}(-[a-z0-9]+)+-\d+$/.test(region)) {
    throw new UsageError('Specify the AWS signing region, e.g. us-east-1.')
  }
  const { hostname, origin } = new URL(endpoint)
  const [domain = '', signingRegion, ...suffix] = hostname.split('.')
  const service = suffix.join('.')
  const standard = region.startsWith('cn-') ? 'es.amazonaws.com.cn' : 'es.amazonaws.com'
  if (
    /^(search|vpc|vpce)-[a-z0-9-]+$/.test(domain) &&
    signingRegion === region &&
    (service === standard || service === 'aos.on.aws')
  ) {
    return { name, endpoint: origin, region }
  }
  // Custom DNS must not bypass AWS service or signing-region checks.
  if (/(^|\.)(amazonaws\.com(\.cn)?|on\.aws)$/.test(hostname)) {
    throw new UsageError('Expected an OpenSearch managed-domain endpoint in the signing region.')
  }
  if (!allowCustom) {
    throw new UsageError(
      'Only use --allow-custom-endpoint for a verified custom OpenSearch domain. It will receive signed requests and the AWS session token.',
    )
  }
  return { name, endpoint: origin, region, trustedCustomOrigin: origin }
}

// Keep connection files separate from immutable workspace/volume identities.
export class Remotes {
  readonly directory: string

  constructor(config: string, workspace: Workspace) {
    this.directory = join(config, workspace.project, 'remotes')
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
  }

  private path(name: string) {
    validateName(name)
    return join(this.directory, `${name}.json`)
  }

  add(name: string, endpoint: string, region: string, allowCustom = false) {
    const remote = connection(name, endpoint, region, allowCustom)
    try {
      writeFileSync(this.path(name), JSON.stringify(remote) + '\n', { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      throw new Error(`Remote "${name}" already exists.`)
    }
    return remote
  }

  get(name: string) {
    const path = this.path(name)
    try {
      const data = JSON.parse(readFileSync(path, 'utf8'))
      const approved = data.trustedCustomOrigin === data.endpoint
      return connection(name, data.endpoint, data.region, approved)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new Error(`Unknown remote "${name}". Run searchlab remote list.`)
      throw new Error(`Invalid configuration for remote "${name}".`)
    }
  }

  list() {
    return readdirSync(this.directory)
      .filter((file) => file.endsWith('.json'))
      .sort()
      .map((file) => this.get(file.slice(0, -5)))
  }

  remove(name: string) {
    try {
      unlinkSync(this.path(name))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      throw new Error(`Unknown remote "${name}". Run searchlab remote list.`)
    }
  }
}
