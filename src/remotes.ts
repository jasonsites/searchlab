import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { UsageError, validateName, type Workspace } from './workspaces.js'

export interface Remote {
  name: string
  endpoint: string
  region: string
}

function connection(name: string, endpoint: string, region: string): Remote {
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
  return { name, endpoint: new URL(endpoint).origin, region }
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

  add(name: string, endpoint: string, region: string) {
    const remote = connection(name, endpoint, region)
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
      return connection(name, data.endpoint, data.region)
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
