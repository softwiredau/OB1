import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'

import express from 'express'
import { rateLimit } from 'express-rate-limit'

test('rate limiter returns 429 after the configured max', async () => {
  const app = express()
  app.use(
    rateLimit({
      windowMs: 60 * 1000,
      max: 2,
      standardHeaders: true,
      legacyHeaders: false,
    }),
  )
  app.get('/ping', (_request, response) => {
    response.json({ ok: true })
  })

  const server = createServer(app)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })

  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}/ping`

  try {
    const first = await fetch(url)
    const second = await fetch(url)
    const third = await fetch(url)
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.equal(third.status, 429)
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
})
