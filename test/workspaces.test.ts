import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { UsageError, Workspaces } from '../src/workspaces.js'
import { assertNoOtherStack, describe as describeStack } from '../src/stack.js'

describe('workspace lifecycle', () => {
  let home: string
  let store: Workspaces
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'searchlab-unit-'))
    store = new Workspaces(home)
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('persists selection and stable, distinct Compose projects', () => {
    const initial = store.current()
    expect(initial.name).toBe('default')
    const second = store.create('catalog-2')
    expect(second.project).not.toBe(initial.project)
    expect(store.current()).toEqual(initial)
    store.select(second)
    const reopened = new Workspaces(home)
    expect(reopened.current()).toEqual(second)
    expect(reopened.get('default')).toEqual(initial)
    expect(() => reopened.create('catalog-2')).toThrow(/already exists/)
    expect(() => reopened.get('unknown')).toThrow(/Unknown workspace/)
  })

  it.each(['../test', '.', '-flag', 'CAPS', 'a b', 'a'.repeat(41)])(
    'rejects invalid name %s',
    (name) => {
      expect(() => store.create(name)).toThrow(UsageError)
    },
  )

  it('serializes concurrent changes and unlocks after failure', async () => {
    const other = new Workspaces(home)
    const first = store.exclusive(async () => {
      await expect(other.exclusive(async () => 'second')).rejects.toThrow(/busy/)
      throw new Error('Compose failed')
    })
    await expect(first).rejects.toThrow(/Compose failed/)
    await expect(other.exclusive(async () => 'next')).resolves.toBe('next')
  })

  it('blocks a switch even when only part of the original stack is up', () => {
    const current = store.current()
    const target = store.create('another')
    const search = {
      workspace: current.name,
      project: current.project,
      service: 'opensearch',
      state: 'ready',
    }
    const dashboard = { ...search, service: 'dashboards' }
    expect(describeStack(current, []).stack).toBe('stopped')
    expect(describeStack(current, [search]).stack).toBe('not ready')
    expect(describeStack(current, [search, dashboard]).stack).toBe('running')
    expect(describeStack(target, [search, dashboard]).stack).toBe('stopped')
    expect(() => assertNoOtherStack(target, [search])).toThrow(/default.*searchlab down/)
    expect(() => assertNoOtherStack(current, [search])).not.toThrow()
  })
})
