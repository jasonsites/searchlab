// Disposable, network-only upstream for the packed CLI. Never log request headers.
import { createServer } from 'node:http'

const count = 207
const indices = ['catalog', 'phonetic', 'partial', 'slow']
const analysis = {
  analyzer: { catalog: { type: 'custom', tokenizer: 'standard', filter: ['lowercase'] } },
}
const cursors = new Map()
let serial = 0
createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fixture')
  const path = url.pathname
  const method = req.method
  function send(value, status = 200) {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(value))
  }
  if (
    !req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 Credential=fixture-id/') ||
    !req.headers.authorization.includes('/us-east-1/es/aws4_request') ||
    req.headers['x-amz-security-token'] !== 'fixture-token'
  ) {
    console.log('UNSIGNED')
    return send({}, 403)
  }
  console.log(`${method} ${path}`)
  let raw = ''
  for await (const chunk of req) raw += chunk
  if (method === 'GET') {
    if (path === '/') return send({ version: { distribution: 'opensearch', number: '3.10.0' } })
    if (path === '/_cat/indices') return send([...indices, '.system'].map((index) => ({ index })))
    if (path === '/denied') return send({ error: 'fixture-secret' }, 403)
    if (path === '/hang') return
    if (path === '/echo')
      return send({ echo: { settings: { index: { meta: 'fixture-token' } }, mappings: {} } })
    if (path === '/timeout') return send({}, 504)
    const [, name, action] = path.split('/')
    if (indices.includes(name)) {
      if (action === '_count') return send({ count })
      const settings = { uuid: 'ignore-me', number_of_shards: '4', analysis }
      if (name === 'phonetic') {
        settings.analysis = {
          filter: { sounds: { type: 'phonetic', encoder: 'double_metaphone' } },
          analyzer: {
            catalog: { ...analysis.analyzer.catalog, filter: ['lowercase', 'sounds'] },
          },
        }
      }
      return send({
        [name]: {
          settings: { index: settings },
          mappings: { properties: { name: { type: 'text', analyzer: 'catalog' } } },
        },
      })
    }
  }
  const search = /^\/(catalog|partial|slow)\/_search$/.exec(path)
  const scroll = path === '/_search/scroll'
  if (method === 'DELETE' && scroll) {
    for (const id of JSON.parse(raw).scroll_id) cursors.delete(id)
    return send({ succeeded: true, num_freed: 1 })
  }
  if (method !== 'POST' || !(search || scroll)) {
    console.log('UNEXPECTED')
    return send({}, 400)
  }
  const id = search ? `cursor-${++serial}` : JSON.parse(raw).scroll_id
  if (search) {
    cursors.set(id, { index: search[1], next: 0, size: Number(url.searchParams.get('size')) })
  }
  const cursor = cursors.get(id)
  if (!cursor?.size) return send({}, 400)
  if (scroll && cursor.index === 'partial') return send({ error: 'fixture-secret' }, 403)
  if (cursor.index === 'slow') return
  const hits = []
  while (cursor.next < count && hits.length < cursor.size) {
    const n = ++cursor.next
    hits.push({ _index: cursor.index, _id: String(n), _source: { name: `Shoe ${n}` } })
  }
  send({
    _scroll_id: id,
    timed_out: false,
    _shards: { total: 1, successful: 1, failed: 0 },
    hits: { total: { value: count, relation: 'eq' }, hits },
  })
}).listen(8080, '0.0.0.0')
