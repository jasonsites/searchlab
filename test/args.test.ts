import { expect, it } from 'vitest'
import { parse } from '../src/args.js'
import { UsageError } from '../src/workspaces.js'

it('supports help without Docker or a workspace', () => {
  expect(parse([])).toMatchObject({ help: expect.stringContaining('searchlab up') })
  expect(parse(['workspace', '--help'])).toMatchObject({
    help: expect.stringContaining('workspace use'),
  })
})

it('keeps filenames, queries and options intact', () => {
  expect(parse(['--json', 'query', 'products', '--text', 'running shoes'])).toMatchObject({
    command: 'query',
    arg: 'products',
    values: { json: true, text: 'running shoes' },
  })
  expect(parse(['query', 'products', '--file', 'my query.json'])).toMatchObject({
    values: { file: 'my query.json' },
  })
})

it.each([
  'up --as test',
  'down --volumes',
  'workspace use',
  'logs unknown',
  'logs --json',
  'dataset load ecommerce',
  'unknown',
  'status extra',
  'index list --follow',
])('rejects invalid syntax: %s', (input) => {
  expect(() => parse(input.split(' '))).toThrow(UsageError)
})
