import { parseArgs } from 'node:util'
import { UsageError } from './workspaces.js'

const commands = {
  up: ['', 'Start the selected workspace and wait for both services.'],
  down: ['', 'Stop the stack without deleting index data.'],
  status: ['', 'Show the selected workspace and service readiness.'],
  logs: ['[service] [--follow]', 'Read logs for opensearch, dashboards or both.'],
  dashboard: ['[--url]', 'Open Dashboards or just print its URL.'],
  'workspace list': ['', 'List workspaces. * marks the selection.'],
  'workspace create': ['<name>', 'Create a workspace without switching.'],
  'workspace use': ['<name>', 'Select a workspace after stopping the current one.'],
  demo: ['', 'Load the ecommerce dataset into products.'],
  'dataset list': ['', 'List bundled datasets.'],
  'dataset inspect': ['<name>', 'Show fields and example queries.'],
  'dataset load': ['<name> --as <index>', 'Load a dataset into a new local index.'],
  'index list': ['', 'List local user indices.'],
  'index inspect': ['<index>', 'Show mappings, settings and count.'],
  'remote add': [
    '<name> --endpoint <origin> --region <region> [--allow-custom-endpoint]',
    'Save an HTTPS managed domain in this workspace.',
  ],
  'remote list': ['', 'List saved connections without contacting AWS.'],
  'remote remove': ['<name>', 'Forget a connection, not its indices.'],
  'remote indices': ['<name>', 'List visible remote user indices.'],
  'remote inspect': ['<name> <index>', 'Inspect a remote index and compatibility concerns.'],
  clone: [
    '<index> --from <name> [--as <target>] [--limit <n>] [--dry-run]',
    'Preview or copy into a new local index.',
  ],
  query: ['<index> (--text <text> | --file <path>)', 'Search with text or a JSON search body.'],
} as const

type Command = keyof typeof commands

function help(prefix = '') {
  const rows = Object.entries(commands)
    .filter(([name]) => !prefix || name === prefix || name.startsWith(`${prefix} `))
    .map(([name, [args, summary]]) => `  ${`${name} ${args}`.padEnd(46)} ${summary}`)
  return [
    'SearchLab · local search experiments',
    '',
    'Usage: searchlab <command> [options]',
    '',
    ...rows,
    '',
    '  --json       Machine-readable output (except logs)',
    '  -h, --help   Show help',
    '  -v, --version',
    '',
    'Start here: searchlab up → searchlab demo → searchlab query products --text "running shoes"',
  ].join('\n')
}

export function parse(args: string[]) {
  let parsed
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
        json: { type: 'boolean' },
        follow: { type: 'boolean' },
        url: { type: 'boolean' },
        as: { type: 'string' },
        from: { type: 'string' },
        limit: { type: 'string' },
        'dry-run': { type: 'boolean' },
        endpoint: { type: 'string' },
        'allow-custom-endpoint': { type: 'boolean' },
        region: { type: 'string' },
        text: { type: 'string' },
        file: { type: 'string' },
      },
    })
  } catch (error) {
    throw new UsageError((error as Error).message)
  }
  const { positionals, values } = parsed
  if (values.version) return { version: true } as const
  const root = positionals.shift()
  if (!root) return { help: help() }
  const grouped = ['workspace', 'dataset', 'index', 'remote'].includes(root)
  if (grouped && !positionals.length) return { help: help(root) }
  const command = (grouped ? `${root} ${positionals.shift()}` : root) as Command
  if (!Object.hasOwn(commands, command))
    throw new UsageError(`Unknown command: ${command}. Run searchlab --help.`)
  if (values.help) return { help: help(command) }
  const syntax = commands[command][0]
  const usage = `Usage: searchlab ${command} ${syntax}`.trim()
  for (const key of Object.keys(values)) {
    if (key === 'json' && command !== 'logs') continue
    if (!syntax.includes(`--${key}`)) throw new UsageError(`Unexpected --${key}. ${usage}`)
  }
  const required = command === 'remote inspect' ? 2 : syntax.startsWith('<') ? 1 : 0
  if (positionals.length < required || positionals.length > (command === 'logs' ? 1 : required)) {
    throw new UsageError(usage)
  }
  if (command === 'dataset load' && !values.as) throw new UsageError(usage)
  if (command === 'remote add' && (!values.endpoint || !values.region)) throw new UsageError(usage)
  if (command === 'clone' && !values.from) throw new UsageError(usage)
  if (
    values.limit !== undefined &&
    (!/^[1-9]\d*$/.test(values.limit) || !Number.isSafeInteger(Number(values.limit)))
  ) {
    throw new UsageError('Use a positive integer for --limit.')
  }
  const arg = positionals[0] ?? ''
  if (command === 'logs' && arg && !['opensearch', 'dashboards'].includes(arg)) {
    throw new UsageError('Choose opensearch or dashboards.')
  }
  return { command, arg, index: positionals[1], values }
}
