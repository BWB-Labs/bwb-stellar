import { ATTESTATION_STATUS, BRIDGE_REFUSAL, type Attestation, type BridgeRefusal } from './bridge.js'
import { refuse, succeed, type Result } from './result.js'

export const CCTP_DOMAIN = {
  BASE: 6,
  STELLAR: 27,
} as const

export type CctpDomain = (typeof CCTP_DOMAIN)[keyof typeof CCTP_DOMAIN]

export const IRIS_HOST = {
  SANDBOX: 'https://iris-api-sandbox.circle.com',
  PRODUCTION: 'https://iris-api.circle.com',
} as const

export type IrisHost = (typeof IRIS_HOST)[keyof typeof IRIS_HOST]

const NOT_YET_INDEXED = 404
const ANSWER_TIMEOUT_MS = 10_000
const HEX = /^0x[0-9a-fA-F]+$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

type Burn = { host: IrisHost; sourceDomain: CctpDomain; transactionHash: string }

async function ask(url: string, init?: RequestInit): Promise<Result<Response, BridgeRefusal>> {
  let response: Response
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS) })
  } catch (error) {
    return refuse({ code: BRIDGE_REFUSAL.PROVIDER_UNAVAILABLE }, `Circle did not answer: ${String(error)}`)
  }
  return response.status === 429 || response.status >= 500
    ? refuse({ code: BRIDGE_REFUSAL.PROVIDER_UNAVAILABLE }, `Circle answered ${response.status}`)
    : succeed(response, `Circle answered ${response.status}`)
}

async function readMessage({ host, sourceDomain, transactionHash }: Burn): Promise<Result<Record<string, unknown> | undefined, BridgeRefusal>> {
  const answered = await ask(`${host}/v2/messages/${sourceDomain}?transactionHash=${encodeURIComponent(transactionHash)}`)
  if (!answered.success) return answered
  const response = answered.data
  if (response.status === NOT_YET_INDEXED) {
    return succeed(undefined, `Circle has not seen ${transactionHash} yet`)
  }
  const body: unknown = response.ok ? await response.json().catch(() => undefined) : undefined
  const [found, ...others] = isRecord(body) && Array.isArray(body.messages) ? body.messages : []
  return isRecord(found) && others.length === 0
    ? succeed(found, `Circle holds one message for ${transactionHash}`)
    : refuse({ code: BRIDGE_REFUSAL.UNEXPECTED_RESPONSE }, `Circle answered ${response.status} with no message for ${transactionHash}`)
}

function attestationOf({ status, message, attestation }: Record<string, unknown>): Attestation | undefined {
  if (status !== 'complete') return { status: ATTESTATION_STATUS.PENDING }
  return typeof message === 'string' && HEX.test(message) && typeof attestation === 'string' && HEX.test(attestation)
    ? { status: ATTESTATION_STATUS.READY, message, attestation }
    : undefined
}

export async function readAttestation(burn: Burn): Promise<Result<Attestation, BridgeRefusal>> {
  const { transactionHash } = burn
  const read = await readMessage(burn)
  if (!read.success) return read
  if (read.data === undefined) {
    return succeed({ status: ATTESTATION_STATUS.PENDING }, read.message)
  }
  const attestation = attestationOf(read.data)
  return attestation === undefined
    ? refuse({ code: BRIDGE_REFUSAL.UNEXPECTED_RESPONSE }, `Circle answered a message for ${transactionHash} with no attestation`)
    : succeed(attestation, `Circle's attestation for ${transactionHash} is ${attestation.status}`)
}

function neverExpires({ decodedMessage }: Record<string, unknown>): boolean {
  const body = isRecord(decodedMessage) ? decodedMessage.decodedMessageBody : undefined
  return isRecord(body) && body.expirationBlock === '0'
}

export async function requestAttestationAgain(burn: Burn): Promise<Result<undefined, BridgeRefusal>> {
  const { host, transactionHash } = burn
  const read = await readMessage(burn)
  if (!read.success) return read
  const found = read.data
  if (found?.status !== 'complete') {
    return refuse({ code: BRIDGE_REFUSAL.ATTESTATION_NOT_EXPIRED }, `Circle has not attested ${transactionHash} yet`)
  }
  if (neverExpires(found)) {
    return refuse({ code: BRIDGE_REFUSAL.ATTESTATION_NOT_EXPIRED }, `The attestation for ${transactionHash} has standard finality and never expires`)
  }
  const { eventNonce } = found
  if (typeof eventNonce !== 'string' || !HEX.test(eventNonce)) {
    return refuse({ code: BRIDGE_REFUSAL.UNEXPECTED_RESPONSE }, `Circle's message for ${transactionHash} carries no nonce`)
  }
  const answered = await ask(`${host}/v2/reattest/${eventNonce}`, { method: 'POST' })
  if (!answered.success) return answered
  const response = answered.data
  return response.ok
    ? succeed(undefined, `Circle attests ${transactionHash} again; read the attestation until it is fresh`)
    : refuse(
        { code: BRIDGE_REFUSAL.PROVIDER_REFUSED },
        `Circle answered ${response.status} to attesting ${transactionHash} again: ${(await response.text().catch(() => '')).slice(0, 200)}`,
      )
}
