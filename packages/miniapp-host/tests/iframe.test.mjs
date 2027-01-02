import assert from 'node:assert/strict'
import { test } from 'node:test'

import { exposeToIframe } from '../dist/index.js'

test('replies to SDK calls are posted only to the mini app origin', async () => {
  const miniAppOrigin = 'https://miniapp.example'
  const posted = []
  const contentWindow = {
    postMessage: (message, targetOrigin) =>
      posted.push({ message, targetOrigin }),
  }

  let onMessage
  globalThis.addEventListener = (_type, listener) => {
    onMessage = listener
  }
  globalThis.removeEventListener = () => {}

  exposeToIframe({
    iframe: { contentWindow },
    sdk: { ready: () => 'done' },
    miniAppOrigin,
  })

  onMessage({
    origin: miniAppOrigin,
    source: contentWindow,
    data: { id: '1', type: 'APPLY', path: ['ready'], argumentList: [] },
  })
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(posted.length, 1)
  assert.equal(posted[0].message.value, 'done')
  assert.equal(posted[0].targetOrigin, miniAppOrigin)
})
