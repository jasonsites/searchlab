import { randomUUID } from 'node:crypto'
import {
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export class UsageError extends Error {}

export interface Workspace {
  name: string
  project: string
}

export function validateName(name: string) {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) {
    throw new UsageError('Use 1–40 lowercase letters, digits or hyphens, starting with a letter.')
  }
}

export class Workspaces {
  readonly config: string
  readonly state: string

  constructor(home = homedir()) {
    this.config = join(home, '.config/searchlab/workspaces')
    this.state = join(home, '.local/state/searchlab')
    for (const path of [this.config, this.state]) mkdirSync(path, { recursive: true, mode: 0o700 })
    if (!this.names().includes('default')) this.create('default', true)
  }

  names() {
    return readdirSync(this.config)
      .filter((file) => file.endsWith('.json'))
      .map((file) => file.slice(0, -5))
      .sort()
  }

  create(name: string, initialize = false) {
    validateName(name)
    const workspace = { name, project: `searchlab-${name}-${randomUUID().slice(0, 8)}` }
    // Publish a fully written config without replacing a concurrent creator's file.
    const tmp = join(this.config, `${randomUUID()}.tmp`)
    writeFileSync(tmp, JSON.stringify(workspace) + '\n', { flag: 'wx', mode: 0o600 })
    try {
      linkSync(tmp, join(this.config, `${name}.json`))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (initialize) return this.get(name)
      throw new Error(`Workspace "${name}" already exists.`)
    } finally {
      unlinkSync(tmp)
    }
    return workspace
  }

  get(name: string): Workspace {
    validateName(name)
    let data
    try {
      data = JSON.parse(readFileSync(join(this.config, `${name}.json`), 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      throw new Error(`Unknown workspace "${name}". Run searchlab workspace list.`)
    }
    if (data.name !== name || !new RegExp(`^searchlab-${name}-[a-f0-9]{8}$`).test(data.project)) {
      throw new Error(`Invalid configuration for workspace "${name}".`)
    }
    return { name, project: data.project }
  }

  current() {
    let name: string
    try {
      name = readFileSync(join(this.state, 'active'), 'utf8').trim()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      name = 'default'
    }
    return this.get(name)
  }

  select(workspace: Workspace) {
    const active = join(this.state, 'active')
    writeFileSync(`${active}.tmp`, `${workspace.name}\n`, { mode: 0o600 })
    renameSync(`${active}.tmp`, active)
  }

  // Use SQLite's OS-backed writer lock, not a PID file. The OS releases it
  // even after SIGKILL. No workspace data is stored in the lock database.
  async exclusive<T>(run: () => Promise<T>): Promise<T> {
    const lock = new DatabaseSync(join(this.state, 'operations.sqlite'))
    try {
      try {
        lock.exec('BEGIN IMMEDIATE')
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error
        throw new Error('SearchLab is busy. Retry when the current command finishes.')
      }
      return await run()
    } finally {
      lock.close()
    }
  }
}
