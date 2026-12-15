/**
 * Host HTTP surface for the per-session automatic-compaction switch.
 *
 * The composer control lives in the browser half; the flag it flips is read by
 * the engine on the Host. The bridge between them is one plain JSON route on
 * the Host's own web server, the same shape other community bundles use for
 * their settings: `GET /api/better-compact/switch?sessionId=…` reads, and
 * `POST /api/better-compact/switch` with `{ "sessionId": "…", "auto": false }`
 * writes.
 *
 * The route only ever touches this plugin's own preference file. It takes a
 * session id as an opaque string — no path, no lookup in the session store —
 * and answers JSON for every outcome so the switch can tell "saved" from
 * "server said no".
 *
 * @module better-dsh-compact/route
 */

import { isValidSessionId } from './switches.js'

/** Prefix the bundle's Host row claims on ctx.webServer. */
export const ROUTE_PREFIX = '/api/better-compact'

/** Path of the switch resource under the prefix. */
export const SWITCH_PATH = `${ROUTE_PREFIX}/switch`

/** Largest request body accepted, in bytes. */
export const MAX_BODY_BYTES = 4096

/**
 * Write one JSON response.
 *
 * @param {import('node:http').ServerResponse} res - response to finish.
 * @param {number} status - HTTP status.
 * @param {object} payload - JSON-serialisable body.
 * @param {Record<string, string>} [extra] - additional headers.
 */
function send(res, status, payload, extra = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...extra,
  })
  res.end(body)
}

/**
 * Read and parse a bounded JSON request body.
 *
 * @param {import('node:http').IncomingMessage} req - request to drain.
 * @returns {Promise<{ ok: true, value: unknown } | { ok: false, status: number, error: string }>} parsed body or a failure to report.
 */
async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return { ok: false, status: 413, error: 'request body is too large' }
    chunks.push(chunk)
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  } catch {
    return { ok: false, status: 400, error: 'request body must be JSON' }
  }
}

/**
 * Build the request handler for the switch route.
 *
 * @param {{ isAutoEnabled: (sessionId: string) => boolean, setAuto: (sessionId: string, enabled: boolean) => boolean }} switches - backing store.
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>} node:http handler.
 */
export function createSwitchHandler(switches) {
  return async function handleSwitch(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname !== SWITCH_PATH) {
        send(res, 404, { ok: false, error: 'not found' })
        return
      }

      if (req.method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') ?? ''
        if (!isValidSessionId(sessionId)) {
          send(res, 400, { ok: false, error: 'sessionId is required' })
          return
        }
        send(res, 200, { ok: true, sessionId, auto: switches.isAutoEnabled(sessionId) })
        return
      }

      if (req.method === 'POST') {
        const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.startsWith('application/json')) {
          send(res, 415, { ok: false, error: 'content-type must be application/json' })
          return
        }
        const body = await readJson(req)
        if (!body.ok) {
          send(res, body.status, { ok: false, error: body.error }, body.status === 413 ? { connection: 'close' } : {})
          return
        }
        const { sessionId, auto } = body.value ?? {}
        if (!isValidSessionId(sessionId)) {
          send(res, 400, { ok: false, error: 'sessionId is required' })
          return
        }
        if (typeof auto !== 'boolean') {
          send(res, 400, { ok: false, error: 'auto must be true or false' })
          return
        }
        const saved = switches.setAuto(sessionId, auto)
        send(res, 200, { ok: true, sessionId, auto: saved })
        return
      }

      send(res, 405, { ok: false, error: 'method not allowed' }, { allow: 'GET, POST' })
    } catch (error) {
      if (!res.headersSent) {
        send(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      } else {
        res.end()
      }
    }
  }
}
