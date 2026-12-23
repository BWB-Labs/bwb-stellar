import { Keypair, xdr } from '@stellar/stellar-sdk/base'

import { LATEST_LEDGER, signatureOver } from './soroban.js'

export const LATEST_CLOSE_TIME = 1_795_000_000
const LEDGER_MS = 5_000
export const MAX_ENTRY_TTL = 3_110_400
export const VALID_UNTIL = (LATEST_CLOSE_TIME + 1_800) * 1_000

/** The network settings an entry's expiration ledger is worked out from, as `getLedgerEntries` answers them. */
export function ledgerSettings() {
  const scpTiming = xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingScpTiming(
      new xdr.ConfigSettingScpTiming({
        ledgerTargetCloseTimeMilliseconds: LEDGER_MS,
        nominationTimeoutInitialMilliseconds: 1_000,
        nominationTimeoutIncrementMilliseconds: 1_000,
        ballotTimeoutInitialMilliseconds: 1_000,
        ballotTimeoutIncrementMilliseconds: 1_000,
      }),
    ),
  )
  const stateArchival = xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingStateArchival(
      new xdr.StateArchivalSettings({
        maxEntryTtl: MAX_ENTRY_TTL,
        minTemporaryTtl: 16,
        minPersistentTtl: 120_960,
        persistentRentRateDenominator: 1n,
        tempRentRateDenominator: 1n,
        maxEntriesToArchive: 1_000,
        liveSorobanStateSizeWindowSampleSize: 30,
        liveSorobanStateSizeWindowSamplePeriod: 64,
        evictionScanSize: 100_000,
        startingEvictionScanLevel: 7,
      }),
    ),
  )
  return [
    { configSettingId: xdr.ConfigSettingId.configSettingScpTiming, entry: scpTiming },
    { configSettingId: xdr.ConfigSettingId.configSettingStateArchival, entry: stateArchival },
  ].map(({ configSettingId, entry }) => ({
    key: xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId })).toXDR('base64'),
    xdr: entry.toXDR('base64'),
    lastModifiedLedgerSeq: 1,
  }))
}

export const LATEST_LEDGER_ANSWER = { id: 'ab'.repeat(32), sequence: LATEST_LEDGER, protocolVersion: 23, closeTime: String(LATEST_CLOSE_TIME) }

const officer = (seed: number) => Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed))
export const FIRST = officer(3)
export const SECOND = officer(9)
export const THIRD = officer(1)
export const OFFICERS = [FIRST, SECOND, THIRD]

export function signedBy(entryHash: string, officers: Array<Keypair>) {
  return officers.map((officer) => ({ address: officer.publicKey(), signature: signatureOver(officer, entryHash) }))
}
