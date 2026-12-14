// Executed with Node inside the private signer. Never forward upstream error bodies.
import { setGlobalProxyFromEnv } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'

setGlobalProxyFromEnv({ ...process.env, no_proxy: '*' })
const url = 'http://127.0.0.1:9200' + process.argv[2]
for (let attempt = 0; ; attempt++) {
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(65000) })
    console.log(
      JSON.stringify({
        status: response.status,
        data: response.ok ? await response.json() : undefined,
      }),
    )
    break
  } catch (error) {
    if (error.cause?.code !== 'ECONNREFUSED' || attempt >= 40) throw error
    await delay(125)
  }
}
