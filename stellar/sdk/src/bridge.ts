import type { ChainId } from './chains.js'
import { refuse, succeed, type Result } from './result.js'

export const BRIDGE_REFUSAL = {
  LOSES_PRECISION: 'losesPrecision',
  AMOUNTS_DISAGREE: 'amountsDisagree',
  TRUSTLINE_MISSING: 'trustlineMissing',
  INVALID_RECIPIENT: 'invalidRecipient',
  ALREADY_DELIVERED: 'alreadyDelivered',
  DESTINATION_NOT_SUPPORTED: 'destinationNotSupported',
  CHAIN_MISMATCH: 'chainMismatch',
  CHAIN_UNAVAILABLE: 'chainUnavailable',
  PROVIDER_UNAVAILABLE: 'providerUnavailable',
  PROVIDER_REFUSED: 'providerRefused',
  ATTESTATION_NOT_EXPIRED: 'attestationNotExpired',
  ATTESTATION_EXPIRED: 'attestationExpired',
  INVALID_HOLDER: 'invalidHolder',
  SIGNATURE_MISMATCH: 'signatureMismatch',
  UNEXPECTED_AUTHORIZATION: 'unexpectedAuthorization',
  ENTRY_EXPIRED: 'entryExpired',
  CONTRACT_REFUSED: 'contractRefused',
  UNEXPECTED_RESPONSE: 'unexpectedResponse',
  TRANSACTION_NOT_FOUND: 'transactionNotFound',
  TRANSACTION_FAILED: 'transactionFailed',
  TRANSFER_NOT_FOUND: 'transferNotFound',
} as const

export type BridgeRefusalCode = (typeof BRIDGE_REFUSAL)[keyof typeof BRIDGE_REFUSAL]

export type BridgeRefusal = { code: BridgeRefusalCode }

export type TokenAmount = { units: bigint; decimals: number }

export const ATTESTATION_STATUS = {
  PENDING: 'pending',
  READY: 'ready',
} as const

export type AttestationStatus = (typeof ATTESTATION_STATUS)[keyof typeof ATTESTATION_STATUS]

export type Attestation =
  | { status: typeof ATTESTATION_STATUS.PENDING }
  | { status: typeof ATTESTATION_STATUS.READY; message: string; attestation: string }

export type PreparedSend = {
  chainId: ChainId
  toSign: Array<{ payload: string; hash: string }>
  expiresAt: number
}

export type AuthorizedSend = {
  chainId: ChainId
  submissions: Array<string>
}

export type PreparedDelivery = {
  chainId: ChainId
  payload: string
}

export type SettledSide = { chainId: ChainId; transactionHash: string }

export type Bridge = {
  send(sending: {
    holder: string
    recipient: string
    destinationChainId: ChainId
    amount: bigint
    maxFee: bigint
  }): Promise<Result<PreparedSend, BridgeRefusal>>
  authorizeSend(signed: { prepared: PreparedSend; signatures: Array<string> }): Promise<Result<AuthorizedSend, BridgeRefusal>>
  attestation(source: SettledSide): Promise<Result<Attestation, BridgeRefusal>>
  requestAttestationAgain(source: SettledSide): Promise<Result<undefined, BridgeRefusal>>
  receive(attested: { message: string; attestation: string }): Promise<Result<PreparedDelivery, BridgeRefusal>>
  sentReceipt(source: SettledSide): Promise<Result<{ sent: TokenAmount }, BridgeRefusal>>
  receivedReceipt(destination: SettledSide): Promise<Result<{ received: TokenAmount; fee: TokenAmount }, BridgeRefusal>>
}

export function rescale(amount: TokenAmount, decimals: number): Result<TokenAmount, BridgeRefusal> {
  const factor = 10n ** BigInt(Math.max(amount.decimals - decimals, 0))
  if (amount.units % factor !== 0n) {
    return refuse({ code: BRIDGE_REFUSAL.LOSES_PRECISION }, `${amount.units} at ${amount.decimals} decimals loses a digit at ${decimals}`)
  }
  const units = unitsAt(amount, decimals) / factor
  return succeed({ units, decimals }, `${amount.units} at ${amount.decimals} decimals is ${units} at ${decimals}`)
}

function unitsAt(amount: TokenAmount, decimals: number): bigint {
  return amount.units * 10n ** BigInt(Math.max(decimals - amount.decimals, 0))
}

export function reconcile(sides: { sent: TokenAmount; received: TokenAmount; fee: TokenAmount }): Result<typeof sides, BridgeRefusal> {
  const { sent, received, fee } = sides
  const decimals = Math.max(sent.decimals, received.decimals, fee.decimals)
  const left = unitsAt(sent, decimals)
  const arrived = unitsAt(received, decimals) + unitsAt(fee, decimals)
  if (left !== arrived) {
    return refuse(
      { code: BRIDGE_REFUSAL.AMOUNTS_DISAGREE },
      `${left} left the source and ${arrived} arrived with the fee, at ${decimals} decimals`,
    )
  }
  return succeed(sides, `${left} left the source and arrived with the fee, at ${decimals} decimals`)
}

export const DELIVERY_ATTEMPTS = 10

export const SOURCE_STATUS = {
  UNSIGNED: 'unsigned',
  PENDING: 'pending',
  FAILED: 'failed',
  CONFIRMED: 'confirmed',
} as const

export const DELIVERY_OUTCOME = {
  DELIVERED: 'delivered',
  ALREADY_DELIVERED: 'alreadyDelivered',
  FAILED: 'failed',
  TIMED_OUT: 'timedOut',
} as const

export const ARRIVAL_STATUS = {
  UNREAD: 'unread',
  RECONCILED: 'reconciled',
  UNRECONCILED: 'unreconciled',
} as const

export type ArrivalStatus = (typeof ARRIVAL_STATUS)[keyof typeof ARRIVAL_STATUS]

export type DeliveryReport =
  | { outcome: typeof DELIVERY_OUTCOME.FAILED | typeof DELIVERY_OUTCOME.TIMED_OUT }
  | { outcome: typeof DELIVERY_OUTCOME.DELIVERED | typeof DELIVERY_OUTCOME.ALREADY_DELIVERED; arrival: ArrivalStatus }

export type SourceReport =
  | { status: typeof SOURCE_STATUS.UNSIGNED | typeof SOURCE_STATUS.PENDING | typeof SOURCE_STATUS.FAILED }
  | { status: typeof SOURCE_STATUS.CONFIRMED; attestation: AttestationStatus; deliveries: Array<DeliveryReport>; roundStart: number; trying: boolean }

export type ConversionReport = {
  quoteExpiresAt: number
  now: number
  source: SourceReport
}

export const CONVERSION_STATE = {
  AWAITING_SIGNATURE: 'awaitingSignature',
  SENDING: 'sending',
  EXPIRED: 'expired',
  FAILED: 'failed',
  IN_TRANSIT: 'inTransit',
  AWAITING_STAFF: 'awaitingStaff',
  DELIVERED: 'delivered',
} as const

export const WAITING_ON = {
  ATTESTATION: 'attestation',
  DELIVERY: 'delivery',
  ARRIVAL: 'arrival',
} as const

export type WaitingOn = (typeof WAITING_ON)[keyof typeof WAITING_ON]

export type ConversionStanding =
  | {
      state:
        | typeof CONVERSION_STATE.AWAITING_SIGNATURE
        | typeof CONVERSION_STATE.SENDING
        | typeof CONVERSION_STATE.EXPIRED
        | typeof CONVERSION_STATE.FAILED
      leftSource: false
    }
  | { state: typeof CONVERSION_STATE.IN_TRANSIT; leftSource: true; waitingOn: WaitingOn; attempts: number }
  | { state: typeof CONVERSION_STATE.AWAITING_STAFF; leftSource: true; attempts: number }
  | { state: typeof CONVERSION_STATE.DELIVERED; leftSource: true }

export function standingOf({ quoteExpiresAt, now, source }: ConversionReport): ConversionStanding {
  switch (source.status) {
    case SOURCE_STATUS.UNSIGNED:
      return { state: now < quoteExpiresAt ? CONVERSION_STATE.AWAITING_SIGNATURE : CONVERSION_STATE.EXPIRED, leftSource: false }
    case SOURCE_STATUS.PENDING:
      return { state: CONVERSION_STATE.SENDING, leftSource: false }
    case SOURCE_STATUS.FAILED:
      return { state: CONVERSION_STATE.FAILED, leftSource: false }
    case SOURCE_STATUS.CONFIRMED: {
      const { attestation, deliveries, roundStart, trying } = source
      const attempts = deliveries.length - roundStart
      const arrivals = deliveries.flatMap((delivery) => ('arrival' in delivery ? [delivery.arrival] : []))
      if (arrivals.includes(ARRIVAL_STATUS.RECONCILED)) {
        return { state: CONVERSION_STATE.DELIVERED, leftSource: true }
      }
      if (!trying || arrivals.includes(ARRIVAL_STATUS.UNRECONCILED)) {
        return { state: CONVERSION_STATE.AWAITING_STAFF, leftSource: true, attempts }
      }
      if (arrivals.length > 0) {
        return { state: CONVERSION_STATE.IN_TRANSIT, leftSource: true, waitingOn: WAITING_ON.ARRIVAL, attempts }
      }
      if (attempts >= DELIVERY_ATTEMPTS) {
        return { state: CONVERSION_STATE.AWAITING_STAFF, leftSource: true, attempts }
      }
      const waitingOn = attestation === ATTESTATION_STATUS.READY ? WAITING_ON.DELIVERY : WAITING_ON.ATTESTATION
      return { state: CONVERSION_STATE.IN_TRANSIT, leftSource: true, waitingOn, attempts }
    }
  }
}
