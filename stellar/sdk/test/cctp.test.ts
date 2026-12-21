import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ATTESTATION_STATUS, BRIDGE_REFUSAL } from '../src/index.js'
import { CCTP_DOMAIN, IRIS_HOST, readAttestation, requestAttestationAgain } from '../src/cctp.js'

const BURN_HASH = '142dc6e520fe8d3fd7a3a6d490b71a9b600b33e7a2a6c08d43ab0aaa51301145'
const RECORDED = readFileSync(join(import.meta.dirname, 'stellar/fixtures/iris-stellar-burn.json'), 'utf8')
const FAST_BURN_HASH = '0x4e4c899d26857cfb04d47372c8639b84f3eac0191a77f5f227d537051917663c'
const RECORDED_FAST = readFileSync(join(import.meta.dirname, 'base/fixtures/fast-burn-messages.json'), 'utf8')
const FAST_NONCE = JSON.parse(RECORDED_FAST).messages[0].eventNonce
const MESSAGES_URL = `https://iris-api-sandbox.circle.com/v2/messages/6?transactionHash=${FAST_BURN_HASH}`
const REATTEST_URL = `https://iris-api-sandbox.circle.com/v2/reattest/${FAST_NONCE}`

function stubCircle(answer: (method: string) => Response | Promise<Response>): Array<string> {
  const requests: Array<string> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      requests.push(`${method} ${url}`)
      if (init?.signal?.aborted) throw init.signal.reason
      return answer(method)
    }),
  )
  return requests
}

function pendingBody(recorded = RECORDED): string {
  const body = JSON.parse(recorded)
  body.messages[0].status = 'pending_confirmations'
  body.messages[0].attestation = 'PENDING'
  return JSON.stringify(body)
}

function stubReattest(answer: () => Response | Promise<Response>) {
  return stubCircle((method) => (method === 'POST' ? answer() : new Response(RECORDED_FAST, { status: 200 })))
}

function requestAgain() {
  return requestAttestationAgain({ host: IRIS_HOST.SANDBOX, sourceDomain: CCTP_DOMAIN.BASE, transactionHash: FAST_BURN_HASH })
}

function read() {
  return readAttestation({ host: IRIS_HOST.SANDBOX, sourceDomain: CCTP_DOMAIN.STELLAR, transactionHash: BURN_HASH })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('readAttestation', () => {
  it("returns Circle's message and attestation for a burn it has attested, read by the source transaction", async () => {
    const urls = stubCircle(() => new Response(RECORDED, { status: 200 }))

    const attestation = await read()

    const [recorded] = JSON.parse(RECORDED).messages
    expect(attestation).toMatchObject({
      success: true,
      data: { status: ATTESTATION_STATUS.READY, message: recorded.message, attestation: recorded.attestation },
    })
    expect(urls).toEqual([`GET https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=${BURN_HASH}`])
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

describe('requestAttestationAgain', () => {
  it('asks Circle to attest a Fast burn again, by the nonce Circle gave its message', async () => {
    const requests = stubReattest(() => Response.json({ message: 'Re-attestation successfully requested for nonce.', nonce: FAST_NONCE }))

    expect(await requestAgain()).toMatchObject({ success: true })
    expect(requests).toEqual([`GET ${MESSAGES_URL}`, `POST ${REATTEST_URL}`])
  })

  it.each([
    ['cannot attest the message again', () => Response.json({ message: 'Cannot re-attest requested message.', error: 'Message not V2.', nonce: FAST_NONCE }, { status: 400 })],
    ['no longer holds the message', () => Response.json({ error: 'CCTP V2 message not found or attestation is incomplete.' }, { status: 404 })],
  ])('refuses when Circle %s', async (_, answer) => {
    stubReattest(answer)

    expect(await requestAgain()).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.PROVIDER_REFUSED } })
  })

  it.each([
    ['is unreachable', () => Promise.reject(new TypeError('fetch failed'))],
    ['answers 504', () => new Response('error code: 504', { status: 504 })],
    ['limits the rate', () => new Response('', { status: 429 })],
  ])('refuses as unavailable when Circle %s for the request', async (_, answer) => {
    stubReattest(answer)

    expect(await requestAgain()).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.PROVIDER_UNAVAILABLE } })
  })

  it('refuses as unavailable when Circle has not answered the request within ten seconds', async () => {
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(new AbortController().signal)
      .mockReturnValueOnce(AbortSignal.abort(new DOMException('The operation timed out', 'TimeoutError')))
    stubReattest(() => new Response('', { status: 200 }))

    expect(await requestAgain()).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.PROVIDER_UNAVAILABLE } })
    expect(timeout).toHaveBeenLastCalledWith(10_000)
  })

  it('refuses as unavailable, and requests nothing, when Circle is unreachable for the message', async () => {
    const requests = stubCircle(() => Promise.reject(new TypeError('fetch failed')))

    expect(await requestAgain()).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.PROVIDER_UNAVAILABLE } })
    expect(requests).toEqual([`GET ${MESSAGES_URL}`])
  })

  it.each([
    ['with standard finality, which never expires', () => new Response(RECORDED, { status: 200 })],
    ['still awaiting confirmations', () => new Response(pendingBody(RECORDED_FAST), { status: 200 })],
    ['Circle has not seen yet', () => new Response('{"error":"Message not found for provided parameters"}', { status: 404 })],
  ])('refuses a burn %s as not expired, and requests nothing', async (_, messages) => {
    const requests = stubCircle(messages)

    expect(await requestAgain()).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.ATTESTATION_NOT_EXPIRED } })
    expect(requests).toEqual([`GET ${MESSAGES_URL}`])
  })

  it('refuses a message that carries no nonce as unexpected, and requests nothing', async () => {
    const body = JSON.parse(RECORDED_FAST)
    delete body.messages[0].eventNonce
    const requests = stubCircle(() => Response.json(body))

    expect(await requestAgain()).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.UNEXPECTED_RESPONSE } })
    expect(requests).toEqual([`GET ${MESSAGES_URL}`])
  })
})
