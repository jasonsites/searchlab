#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { setGlobalProxyFromEnv } from 'node:http'
import { parse } from './args.js'
import { clone, inspectRemote, remoteIndices } from './clone.js'
import { removeSigner, withProxy } from './proxy.js'
import { Remotes } from './remotes.js'
import {
  datasetInfo,
  inspectIndex,
  listIndices,
  loadDataset,
  query,
  searchBody,
  validateIndex,
} from './search.js'
import {
  assertNoOtherStack,
  checkPorts,
  compose,
  describe,
  endpoints,
  inventory,
  openDashboard,
} from './stack.js'
import type { Container } from './stack.js'
import { UsageError, Workspaces, type Workspace } from './workspaces.js'

function inspectStack() {
  try {
    return { containers: inventory() }
  } catch (error) {
    return { error: (error as Error).message }
  }
}

async function main() {
  // The CLI only talks HTTP to loopback. Keep Docker's own proxy settings intact.
  setGlobalProxyFromEnv({ ...process.env, no_proxy: '*' })
  const parsed = parse(process.argv.slice(2))
  if ('help' in parsed) return console.log(parsed.help)
  if ('version' in parsed) {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return console.log(pkg.version)
  }
  const { command, arg, values, index } = parsed
  function print(data: unknown, text?: string) {
    console.log(values.json ? JSON.stringify(data) : (text ?? JSON.stringify(data, null, 2)))
  }
  if (command === 'dataset list') {
    const item = datasetInfo('ecommerce')
    return print([item], `${item.name}  ${item.count} documents  ${item.description}`)
  }
  if (command === 'dataset inspect') return print(datasetInfo(arg))
  if (command === 'dataset load') {
    datasetInfo(arg)
    validateIndex(values.as!)
  }
  if (command === 'index inspect' || command === 'query') validateIndex(arg)
  if (command === 'remote inspect') validateIndex(index!)
  if (command === 'clone') {
    validateIndex(arg)
    validateIndex(values.as ?? arg)
  }
  const body = command === 'query' ? searchBody(values.text, values.file) : undefined
  const workspaces = new Workspaces()

  if (command === 'workspace create') {
    const workspace = workspaces.create(arg)
    return print(workspace, `Created "${arg}". Select it with searchlab workspace use ${arg}.`)
  }
  if (command === 'logs') {
    return compose(workspaces.current(), [
      'logs',
      ...(values.follow ? ['--follow'] : []),
      ...(arg ? [arg] : []),
    ])
  }
  if (command === 'workspace list' || command === 'status') {
    const active = workspaces.current()
    const { containers, error } = inspectStack()
    if (error) console.error(error)
    if (command === 'workspace list') {
      const rows = workspaces.names().map((name) => ({
        name,
        selected: name === active.name,
        state: containers ? describe(workspaces.get(name), containers).stack : 'unknown',
      }))
      return print(
        rows,
        [
          '  WORKSPACE               STATE',
          ...rows.map((row) => `${row.selected ? '*' : ' '} ${row.name.padEnd(23)} ${row.state}`),
        ].join('\n'),
      )
    }
    if (!containers) {
      process.exitCode = 1
      return print(
        { workspace: active.name, stack: 'unknown', error },
        `Workspace: ${active.name}\nStack: unknown`,
      )
    }
    return showStatus(active, containers)
  }

  function showStatus(workspace: Workspace, containers: Container[]) {
    const status = describe(workspace, containers)
    const details =
      status.stack === 'stopped'
        ? 'Next: searchlab up'
        : `OpenSearch: ${status.services.opensearch}  ${endpoints.opensearch}\nDashboards: ${status.services.dashboards}  ${endpoints.dashboards}`
    print(status, `Workspace: ${workspace.name}\nStack: ${status.stack}\n${details}`)
  }

  await workspaces.exclusive(async () => {
    const workspace = workspaces.current()
    if (command.startsWith('remote ')) {
      const remotes = new Remotes(workspaces.config, workspace)
      switch (command) {
        case 'remote add':
          return print(
            remotes.add(arg, values.endpoint!, values.region!, values['allow-custom-endpoint']),
            `Saved remote "${arg}".`,
          )
        case 'remote list': {
          const rows = remotes.list()
          return print(
            rows,
            rows.map((row) => `${row.name}  ${row.endpoint}  ${row.region}`).join('\n') ||
              'No saved remotes.',
          )
        }
        case 'remote remove':
          remotes.remove(arg)
          return print({ removed: arg }, `Forgot remote "${arg}".`)
        case 'remote indices': {
          const rows = await withProxy(workspace, remotes.get(arg), remoteIndices)
          return print(rows, rows.map((row) => row.index).join('\n') || 'No visible user indices.')
        }
        case 'remote inspect':
          return print(
            await withProxy(workspace, remotes.get(arg), (proxy) => inspectRemote(proxy, index!)),
          )
      }
    }
    if (command === 'workspace use') {
      const target = workspaces.get(arg)
      if (target.name !== workspace.name) {
        assertNoOtherStack(target, inventory())
        // A killed metadata command can leave a signer even without a stack.
        removeSigner(workspace)
        workspaces.select(target)
      }
      return print(target, `Selected "${target.name}".`)
    }

    const containers = inventory()
    if (command === 'down') {
      removeSigner(workspace)
      compose(workspace, ['down'])
      return showStatus(workspace, inventory())
    }
    assertNoOtherStack(workspace, containers)
    const status = describe(workspace, containers)
    if (command === 'up') {
      if (status.stack === 'running') return showStatus(workspace, containers)
      if (status.stack === 'stopped') await checkPorts()
      compose(workspace, ['up', '--detach', '--wait', '--wait-timeout', '240'])
      const started = inventory()
      if (describe(workspace, started).stack !== 'running') {
        throw new Error('SearchLab is not ready. Check searchlab status and searchlab logs.')
      }
      return showStatus(workspace, started)
    }
    if (status.stack !== 'running') {
      throw new Error(`Workspace "${workspace.name}" is ${status.stack}. Run searchlab up first.`)
    }
    switch (command) {
      case 'clone': {
        const remote = new Remotes(workspaces.config, workspace).get(values.from!)
        const result = await withProxy(workspace, remote, (proxy) =>
          clone(
            proxy,
            remote.name,
            arg,
            values.as ?? arg,
            !!values['dry-run'],
            values.limit ? Number(values.limit) : undefined,
          ),
        )
        return print(
          result,
          'count' in result
            ? `Cloned ${result.count} documents from ${remote.name}/${arg} into ${result.target}. Failures: 0. Timed out: false.`
            : undefined,
        )
      }
      case 'dashboard':
        if (!values.url && !values.json) openDashboard()
        return print({ url: endpoints.dashboards }, endpoints.dashboards)
      case 'demo':
      case 'dataset load': {
        const result = await loadDataset(values.as ?? 'products')
        return print(
          result,
          `Loaded ${result.count} documents into ${result.index}.\nTry: ${result.example}`,
        )
      }
      case 'index list': {
        const rows = await listIndices()
        return print(
          rows,
          rows
            .map((row) => `${row.index}  ${row.health}  ${row.count} documents  ${row.size}`)
            .join('\n') || 'No user indices. Try searchlab demo.',
        )
      }
      case 'index inspect':
        return print(await inspectIndex(arg))
      case 'query': {
        const result = await query(arg, body)
        const rows = result.hits.hits.map(
          (hit: { _id: string; _score: number; _source?: unknown }) =>
            `${hit._id}  ${hit._score}  ${JSON.stringify(hit._source ?? {})}`,
        )
        if (result.aggregations) rows.push(JSON.stringify(result.aggregations, null, 2))
        return print(result, rows.join('\n') || 'No matches.')
      }
    }
  })
}

try {
  await main()
} catch (error) {
  console.error(`searchlab: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = error instanceof UsageError ? 2 : 1
}
