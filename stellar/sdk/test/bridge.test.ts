import { describe, expect, it } from 'vitest'

import {
  ATTESTATION_STATUS,
  BRIDGE_REFUSAL,
  CONVERSION_STATE,
  DELIVERY_ATTEMPTS,
  DELIVERY_OUTCOME,
  reconcile,
  rescale,
  SOURCE_STATUS,
  standingOf,
  WAITING_ON,
  type AttestationStatus,
  type DeliveryOutcome,
  type SourceReport,
} from '../src/index.js'

const QUOTE_EXPIRES_AT = 1_000
const BEFORE_EXPIRY = 999
const AFTER_EXPIRY = 1_001

function failures(count: number): Array<DeliveryOutcome> {
  return Array.from({ length: count }, () => DELIVERY_OUTCOME.FAILED)
}

function confirmed(deliveries: Array<DeliveryOutcome>, attestation: AttestationStatus = ATTESTATION_STATUS.READY): SourceReport {
  return { status: SOURCE_STATUS.CONFIRMED, attestation, deliveries }
}

describe('rescale', () => {
  it('turns six decimals into seven by adding a digit', () => {
    expect(rescale({ units: 1_234_560n, decimals: 6 }, 7)).toEqual({
      success: true,
      data: { units: 12_345_600n, decimals: 7 },
      message: expect.any(String),
    })
  })

  it('turns seven decimals into six when the seventh digit is zero', () => {
    expect(rescale({ units: 12_345_600n, decimals: 7 }, 6)).toMatchObject({ success: true, data: { units: 1_234_560n, decimals: 6 } })
  })

  it('refuses to turn seven decimals into six when the seventh digit would be lost', () => {
    expect(rescale({ units: 12_345_601n, decimals: 7 }, 6)).toMatchObject({
      success: false,
      error: { code: BRIDGE_REFUSAL.LOSES_PRECISION },
    })
  })

  it('keeps an amount already at the asked decimals', () => {
    expect(rescale({ units: 5n, decimals: 6 }, 6)).toMatchObject({ success: true, data: { units: 5n, decimals: 6 } })
  })
})

describe('reconcile', () => {
  it('agrees when what left the source equals what arrived plus the fee, across six and seven decimals', () => {
    expect(
      reconcile({
        sent: { units: 10_000_000n, decimals: 6 },
        received: { units: 99_990_000n, decimals: 7 },
        fee: { units: 1_000n, decimals: 6 },
      }),
    ).toMatchObject({ success: true })
  })

  it('refuses when what arrived plus the fee falls short of what left', () => {
    expect(
      reconcile({
        sent: { units: 10_000_000n, decimals: 6 },
        received: { units: 99_989_999n, decimals: 7 },
        fee: { units: 1_000n, decimals: 6 },
      }),
    ).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.AMOUNTS_DISAGREE } })
  })

  it('refuses a seventh digit that left the source and never arrived, instead of dropping it to compare', () => {
    expect(
      reconcile({
        sent: { units: 99_990_001n, decimals: 7 },
        received: { units: 9_999_000n, decimals: 6 },
        fee: { units: 0n, decimals: 7 },
      }),
    ).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.AMOUNTS_DISAGREE } })
  })
})

describe('standingOf', () => {
  describe('before anything left the source', () => {
    it.each([
      [SOURCE_STATUS.UNSIGNED, BEFORE_EXPIRY, CONVERSION_STATE.AWAITING_SIGNATURE],
      [SOURCE_STATUS.UNSIGNED, QUOTE_EXPIRES_AT, CONVERSION_STATE.EXPIRED],
      [SOURCE_STATUS.PENDING, BEFORE_EXPIRY, CONVERSION_STATE.SENDING],
      [SOURCE_STATUS.PENDING, AFTER_EXPIRY, CONVERSION_STATE.SENDING],
      [SOURCE_STATUS.FAILED, AFTER_EXPIRY, CONVERSION_STATE.FAILED],
    ] as const)('reads a source %s at %i as %s, with the balance untouched', (status, now, state) => {
      expect(standingOf({ quoteExpiresAt: QUOTE_EXPIRES_AT, now, source: { status } })).toEqual({ state, leftSource: false })
    })
  })

  describe('once the source confirmed', () => {
    it.each([
      [ATTESTATION_STATUS.PENDING, [], { state: CONVERSION_STATE.IN_TRANSIT, waitingOn: WAITING_ON.ATTESTATION, attempts: 0 }],
      [ATTESTATION_STATUS.EXPIRED, failures(2), { state: CONVERSION_STATE.IN_TRANSIT, waitingOn: WAITING_ON.ATTESTATION, attempts: 2 }],
      [ATTESTATION_STATUS.READY, [], { state: CONVERSION_STATE.IN_TRANSIT, waitingOn: WAITING_ON.DELIVERY, attempts: 0 }],
      [ATTESTATION_STATUS.READY, failures(DELIVERY_ATTEMPTS - 1), { state: CONVERSION_STATE.IN_TRANSIT, waitingOn: WAITING_ON.DELIVERY, attempts: 9 }],
      [ATTESTATION_STATUS.READY, failures(DELIVERY_ATTEMPTS), { state: CONVERSION_STATE.AWAITING_STAFF, attempts: 10 }],
      [ATTESTATION_STATUS.READY, failures(DELIVERY_ATTEMPTS + 3), { state: CONVERSION_STATE.AWAITING_STAFF, attempts: 13 }],
      [ATTESTATION_STATUS.EXPIRED, failures(DELIVERY_ATTEMPTS), { state: CONVERSION_STATE.AWAITING_STAFF, attempts: 10 }],
      [ATTESTATION_STATUS.READY, [DELIVERY_OUTCOME.DELIVERED], { state: CONVERSION_STATE.DELIVERED }],
      [ATTESTATION_STATUS.EXPIRED, [DELIVERY_OUTCOME.DELIVERED], { state: CONVERSION_STATE.DELIVERED }],
    ] as const)('reads attestation %s after %j as %j', (attestation, deliveries, standing) => {
      expect(standingOf({ quoteExpiresAt: QUOTE_EXPIRES_AT, now: BEFORE_EXPIRY, source: confirmed([...deliveries], attestation) })).toEqual({
        ...standing,
        leftSource: true,
      })
    })
  })

  it('keeps a conversion not delivered yet on its way, even once its quote expired', () => {
    expect(standingOf({ quoteExpiresAt: QUOTE_EXPIRES_AT, now: AFTER_EXPIRY, source: confirmed([]) })).toMatchObject({
      state: CONVERSION_STATE.IN_TRANSIT,
      leftSource: true,
    })
  })

  it('reads an expired quote nobody signed as expired, with the balance untouched', () => {
    expect(standingOf({ quoteExpiresAt: QUOTE_EXPIRES_AT, now: AFTER_EXPIRY, source: { status: SOURCE_STATUS.UNSIGNED } })).toEqual({
      state: CONVERSION_STATE.EXPIRED,
      leftSource: false,
    })
  })

  it('reads a failed burn as failed, with the balance untouched', () => {
    expect(standingOf({ quoteExpiresAt: QUOTE_EXPIRES_AT, now: BEFORE_EXPIRY, source: { status: SOURCE_STATUS.FAILED } })).toEqual({
      state: CONVERSION_STATE.FAILED,
      leftSource: false,
    })
  })

  it('keeps a delivery whose answer timed out on its way, counting the attempt', () => {
    expect(standingOf({ quoteExpiresAt: QUOTE_EXPIRES_AT, now: BEFORE_EXPIRY, source: confirmed([DELIVERY_OUTCOME.TIMED_OUT]) })).toEqual({
      state: CONVERSION_STATE.IN_TRANSIT,
      waitingOn: WAITING_ON.DELIVERY,
      attempts: 1,
      leftSource: true,
    })
  })

  it('reads a repeated delivery refused as already delivered as delivered', () => {
    expect(
      standingOf({
        quoteExpiresAt: QUOTE_EXPIRES_AT,
        now: BEFORE_EXPIRY,
        source: confirmed([DELIVERY_OUTCOME.TIMED_OUT, DELIVERY_OUTCOME.ALREADY_DELIVERED]),
      }),
    ).toEqual({ state: CONVERSION_STATE.DELIVERED, leftSource: true })
  })

  it('delivers on a staff retry after the platform ran out of attempts', () => {
    expect(
      standingOf({
        quoteExpiresAt: QUOTE_EXPIRES_AT,
        now: BEFORE_EXPIRY,
        source: confirmed([...failures(DELIVERY_ATTEMPTS + 1), DELIVERY_OUTCOME.DELIVERED]),
      }),
    ).toEqual({ state: CONVERSION_STATE.DELIVERED, leftSource: true })
  })
})
