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
const HEX = /^0x[0-9a-fA-F]+$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function attestationOf(body: unknown): Attestation | undefined {
  if (!isRecord(body) || !Array.isArray(body.messages) || body.messages.length !== 1) return undefined
  const [found] = body.messages
  if (!isRecord(found)) return undefined
  const { status, message, attestation } = found
  if (status !== 'complete') return { status: ATTESTATION_STATUS.PENDING }
  return typeof message === 'string' && HEX.test(message) && typeof attestation === 'string' && HEX.test(attestation)
    ? { status: ATTESTATION_STATUS.READY, message, attestation }
    : undefined
}

export async function readAttestation({
  host,
  sourceDomain,
  transactionHash,
}: {
  host: IrisHost
  sourceDomain: CctpDomain
  transactionHash: string
}): Promise<Result<Attestation, BridgeRefusal>> {
  let response: Response
  try {
    response = await fetch(`${host}/v2/messages/${sourceDomain}?transactionHash=${encodeURIComponent(transactionHash)}`)
  } catch (error) {
    return refuse({ code: BRIDGE_REFUSAL.PROVIDER_UNAVAILABLE }, `Circle did not answer: ${String(error)}`)
  }
  if (response.status === NOT_YET_INDEXED) {
    return succeed({ status: ATTESTATION_STATUS.PENDING }, `Circle has not seen ${transactionHash} yet`)
  }
  if (response.status === 429 || response.status >= 500) {
    return refuse({ code: BRIDGE_REFUSAL.PROVIDER_UNAVAILABLE }, `Circle answered ${response.status}`)
  }
  const attestation = response.ok ? attestationOf(await response.json().catch(() => undefined)) : undefined
  return attestation === undefined
    ? refuse({ code: BRIDGE_REFUSAL.UNEXPECTED_RESPONSE }, `Circle answered ${response.status} with no message for ${transactionHash}`)
    : succeed(attestation, `Circle's attestation for ${transactionHash} is ${attestation.status}`)
}
