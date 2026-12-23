import { describe, expect, it } from 'vitest'

import {
  ATTESTATION_STATUS,
  BRIDGE_REFUSAL,
  CONVERSION_STATE,
  DELIVERY_ATTEMPTS,
  ARRIVAL_STATUS,
  DELIVERY_OUTCOME,
  reconcile,
  rescale,
  SOURCE_STATUS,
  standingOf,
  WAITING_ON,
  type AttestationStatus,
  type DeliveryReport,
  type SourceReport,
} from '../src/index.js'

const QUOTE_EXPIRES_AT = 1_000
const BEFORE_EXPIRY = 999
const AFTER_EXPIRY = 1_001

const TIMED_OUT: DeliveryReport = { outcome: DELIVERY_OUTCOME.TIMED_OUT }

function failures(count: number): Array<DeliveryReport> {
  return Array.from({ length: count }, () => ({ outcome: DELIVERY_OUTCOME.FAILED }))
}

const UNREAD: DeliveryReport = { outcome: DELIVERY_OUTCOME.DELIVERED, arrival: ARRIVAL_STATUS.UNREAD }
const RECONCILED: DeliveryReport = { outcome: DELIVERY_OUTCOME.DELIVERED, arrival: ARRIVAL_STATUS.RECONCILED }
const UNRECONCILED: DeliveryReport = { outcome: DELIVERY_OUTCOME.DELIVERED, arrival: ARRIVAL_STATUS.UNRECONCILED }

function confirmed(
  deliveries: Array<DeliveryReport>,
  {
    attestation = ATTESTATION_STATUS.READY,
    roundStart = 0,
    trying = true,
  }: { attestation?: AttestationStatus; roundStart?: number; trying?: boolean } = {},
): SourceReport {
  return { status: SOURCE_STATUS.CONFIRMED, attestation, deliveries, roundStart, trying }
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
      [ATTESTATION_STATUS.PENDING, failures(2), { state: CONVERSION_STATE.IN_TRANSIT, waitingOn: WAITING_ON.ATTESTATION, attempts: 2 }],
      [ATTESTATION_STATUS.READY, [], { state: CONVERSION_STATE.IN_TRANSIT, waitingOn: WAITING_ON.DELIVERY, attempts: 0 }],
      [ATTESTATION_STATUS.READY, failures(DELIVERY_ATTEMPTS - 1), { state: CONVERSION_STATE.IN_TRANSIT, waitingOn: WAITING_ON.DELIVERY, attempts: 9 }],
      [ATTESTATION_STATUS.READY, failures(DELIVERY_ATTEMPTS), { state: CONVERSION_STATE.AWAITING_STAFF, attempts: 10 }],
      [ATTESTATION_STATUS.READY, failures(DELIVERY_ATTEMPTS + 3), { state: CONVERSION_STATE.AWAITING_STAFF, attempts: 13 }],
      [ATTESTATION_STATUS.PENDING, failures(DELIVERY_ATTEMPTS), { state: CONVERSION_STATE.AWAITING_STAFF, attempts: 10 }],
    ] as const)('reads attestation %s after %j as %j', (attestation, deliveries, standing) => {
      expect(standingOf({ quoteExpiresAt: QUOTE_EXPIRES_AT, now: BEFORE_EXPIRY, source: confirmed([...deliveries], { attestation }) })).toEqual({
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
    expect(standingOf({ quoteExpiresAt: QUOTE_EXPIRES_AT, now: BEFORE_EXPIRY, source: confirmed([TIMED_OUT]) })).toEqual({
      state: CONVERSION_STATE.IN_TRANSIT,
      waitingOn: WAITING_ON.DELIVERY,
      attempts: 1,
      leftSource: true,
    })
  })

  it.each([
    ['with the attestation ready', confirmed([RECONCILED])],
    ['whatever the attestation reads by then', confirmed([RECONCILED], { attestation: ATTESTATION_STATUS.PENDING })],
    [
      'when a repeated delivery was refused as already delivered',
      confirmed([TIMED_OUT, { outcome: DELIVERY_OUTCOME.ALREADY_DELIVERED, arrival: ARRIVAL_STATUS.RECONCILED }]),
    ],
    ['on a staff retry after the attempts ran out', confirmed([...failures(DELIVERY_ATTEMPTS + 1), RECONCILED], { roundStart: DELIVERY_ATTEMPTS })],
    ['when it landed in an earlier round', confirmed([...failures(2), RECONCILED], { roundStart: 3 })],
    ['once the platform stopped trying', confirmed([RECONCILED], { trying: false })],
  ] as const)('reads a delivery whose arrival reconciles as delivered, %s', (_, source) => {
    expect(standingOf({ quoteExpiresAt: QUOTE_EXPIRES_AT, now: BEFORE_EXPIRY, source })).toEqual({ state: CONVERSION_STATE.DELIVERED, leftSource: true })
  })

  it.each([
    ['third', 3],
    ['tenth, the last of its round', DELIVERY_ATTEMPTS],
  ] as const)('keeps a delivery that landed on the %s attempt on its way until its arrival is read', (_, attempts) => {
    expect(
      standingOf({ quoteExpiresAt: QUOTE_EXPIRES_AT, now: BEFORE_EXPIRY, source: confirmed([...failures(attempts - 1), UNREAD]) }),
    ).toEqual({ state: CONVERSION_STATE.IN_TRANSIT, waitingOn: WAITING_ON.ARRIVAL, attempts, leftSource: true })
  })

  it('hands a delivery whose amounts do not reconcile to staff', () => {
    expect(
      standingOf({ quoteExpiresAt: QUOTE_EXPIRES_AT, now: BEFORE_EXPIRY, source: confirmed([UNRECONCILED]) }),
    ).toEqual({ state: CONVERSION_STATE.AWAITING_STAFF, attempts: 1, leftSource: true })
  })

  describe('once staff retried', () => {
    it.each([
      [DELIVERY_ATTEMPTS, { state: CONVERSION_STATE.IN_TRANSIT, waitingOn: WAITING_ON.DELIVERY, attempts: 0 }],
      [DELIVERY_ATTEMPTS + 3, { state: CONVERSION_STATE.IN_TRANSIT, waitingOn: WAITING_ON.DELIVERY, attempts: 3 }],
      [2 * DELIVERY_ATTEMPTS, { state: CONVERSION_STATE.AWAITING_STAFF, attempts: 10 }],
    ] as const)('counts only the attempts of the new round, so %i failures in all after a retry at ten read as %j', (failed, standing) => {
      expect(
        standingOf({ quoteExpiresAt: QUOTE_EXPIRES_AT, now: BEFORE_EXPIRY, source: confirmed(failures(failed), { roundStart: DELIVERY_ATTEMPTS }) }),
      ).toEqual({ ...standing, leftSource: true })
    })

    it('still waits on the arrival of a delivery that landed in an earlier round', () => {
      expect(
        standingOf({ quoteExpiresAt: QUOTE_EXPIRES_AT, now: BEFORE_EXPIRY, source: confirmed([...failures(2), UNREAD], { roundStart: 3 }) }),
      ).toEqual({ state: CONVERSION_STATE.IN_TRANSIT, waitingOn: WAITING_ON.ARRIVAL, attempts: 0, leftSource: true })
    })
  })

  describe('once the platform stopped trying', () => {
    it.each([
      ['before any attempt, the attestation still pending', confirmed([], { attestation: ATTESTATION_STATUS.PENDING, trying: false }), 0],
      ['under ten attempts', confirmed(failures(3), { trying: false }), 3],
      ['with the arrival of a landed delivery unread', confirmed([UNREAD], { trying: false }), 1],
    ] as const)('hands a conversion stopped %s to staff', (_, source, attempts) => {
      expect(standingOf({ quoteExpiresAt: QUOTE_EXPIRES_AT, now: BEFORE_EXPIRY, source })).toEqual({
        state: CONVERSION_STATE.AWAITING_STAFF,
        attempts,
        leftSource: true,
      })
    })
  })
})
