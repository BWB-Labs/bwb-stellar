import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ATTESTATION_STATUS, BRIDGE_REFUSAL } from '../src/index.js'
import { CCTP_DOMAIN, IRIS_HOST, readAttestation } from '../src/cctp.js'

const BURN_HASH = '142dc6e520fe8d3fd7a3a6d490b71a9b600b33e7a2a6c08d43ab0aaa51301145'
const RECORDED = readFileSync(join(import.meta.dirname, 'stellar/fixtures/iris-stellar-burn.json'), 'utf8')

function stubCircle(answer: () => Response | Promise<Response>): Array<string> {
  const urls: Array<string> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      urls.push(url)
      return answer()
    }),
  )
  return urls
}

function pendingBody(): string {
  const body = JSON.parse(RECORDED)
  body.messages[0].status = 'pending_confirmations'
  body.messages[0].attestation = 'PENDING'
  return JSON.stringify(body)
}

function read() {
  return readAttestation({ host: IRIS_HOST.SANDBOX, sourceDomain: CCTP_DOMAIN.STELLAR, transactionHash: BURN_HASH })
}

afterEach(() => vi.unstubAllGlobals())

describe('readAttestation', () => {
  it("returns Circle's message and attestation for a burn it has attested, read by the source transaction", async () => {
    const urls = stubCircle(() => new Response(RECORDED, { status: 200 }))

    const attestation = await read()

    const [recorded] = JSON.parse(RECORDED).messages
    expect(attestation).toMatchObject({
      success: true,
      data: { status: ATTESTATION_STATUS.READY, message: recorded.message, attestation: recorded.attestation },
    })
    expect(urls).toEqual([`https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=${BURN_HASH}`])
  })

  it.each([
    ['still awaiting confirmations', () => new Response(pendingBody(), { status: 200 })],
    ['not seen yet', () => new Response('{"error":"Message not found"}', { status: 404 })],
  ])('reports a burn %s as pending', async (_, answer) => {
    stubCircle(answer)

    expect(await read()).toMatchObject({ success: true, data: { status: ATTESTATION_STATUS.PENDING } })
  })

  it.each([
    ['is unreachable', () => Promise.reject(new TypeError('fetch failed'))],
    ['answers 503', () => new Response('', { status: 503 })],
    ['limits the rate', () => new Response('', { status: 429 })],
  ])('refuses as unavailable when Circle %s', async (_, answer) => {
    stubCircle(answer)

    expect(await read()).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.PROVIDER_UNAVAILABLE } })
  })

  it.each([
    ['a body with no message', () => new Response('{"messages":[]}', { status: 200 })],
    ['a refusal of the request', () => new Response('{"error":"bad"}', { status: 400 })],
    ['a body that is not JSON', () => new Response('<html>', { status: 200 })],
  ])('refuses %s as unexpected', async (_, answer) => {
    stubCircle(answer)

    expect(await read()).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.UNEXPECTED_RESPONSE } })
  })
})
