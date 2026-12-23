import { authorizeEntry, inspectAuthEntry, StrKey, xdr } from '@stellar/stellar-sdk/base'
import type { Server } from '@stellar/stellar-sdk/rpc'

import type { PreparedEntry } from '../chain-call.js'
import { succeed, type Result } from '../result.js'
import { entryOf, type ContractCalls } from './contract-calls.js'
import type { StellarChainId, StellarRpc } from './network.js'
import { fromHex, isSignatureOf, toHex, type AddressSignature } from './signing.js'
import { scv } from './soroban.js'
import { readSignerSet } from './treasury.js'

type PreparedForOfficers = PreparedEntry & { treasury: string }

export type TreasuryCall = {
  method: string
  operation: (treasury: string, auth: Array<xdr.SorobanAuthorizationEntry>) => xdr.Operation
  covers: (entry: xdr.SorobanAuthorizationEntry, treasury: string) => boolean
  authorized: string
}

function configSettingKey(configSettingId: xdr.ConfigSettingId) {
  return xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId }))
}

type OfficerCallCodes<Code> = {
  INVALID_TREASURY: Code
  VALID_UNTIL_PASSED: Code
  VALID_UNTIL_TOO_LATE: Code
  SIGNATURE_MISMATCH: Code
  BELOW_THRESHOLD: Code
  UNEXPECTED_AUTHORIZATION: Code
  UNEXPECTED_RESPONSE: Code
}

/**
 * The calls on `contract` a treasury's officers co-sign: one entry for all of them, prepared
 * until a moment the caller names, then checked against the treasury's signers and threshold.
 */
export function officerCalls<Code extends string>({
  rpc,
  contract,
  codes,
  calls: { passphrase, refused, onChain, requestEntry, signable, settle },
}: {
  rpc: StellarRpc
  contract: string
  codes: OfficerCallCodes<NoInfer<Code>>
  calls: ContractCalls<Code>
}) {
  type Refusal = { code: Code }

  async function expirationLedgerFor(
    server: Server,
    validUntil: number,
  ): Promise<Result<{ ledger: number; closedAt: number }, Refusal>> {
    const [latest, { entries }] = await Promise.all([
      server._getLatestLedger(),
      server.getLedgerEntries(
        configSettingKey(xdr.ConfigSettingId.configSettingScpTiming),
        configSettingKey(xdr.ConfigSettingId.configSettingStateArchival),
      ),
    ])
    const settings = entries.flatMap(({ val }) => (val.type === 'configSetting' ? [val.configSetting] : []))
    const timing = settings.find((setting) => setting.type === 'configSettingScpTiming')
    const archival = settings.find((setting) => setting.type === 'configSettingStateArchival')
    if (timing?.type !== 'configSettingScpTiming' || archival?.type !== 'configSettingStateArchival') {
      return refused(codes.UNEXPECTED_RESPONSE, 'The network did not report its ledger time and entry lifetime')
    }
    const closedAt = Number(latest.closeTime) * 1_000
    if (!Number.isFinite(closedAt)) {
      return refused(codes.UNEXPECTED_RESPONSE, 'The network did not report when its latest ledger closed')
    }
    if (validUntil <= closedAt) {
      return refused(codes.VALID_UNTIL_PASSED, `${new Date(validUntil).toISOString()} has already passed on chain`)
    }
    const expirationLedger =
      latest.sequence + Math.ceil((validUntil - closedAt) / timing.contractScpTiming.ledgerTargetCloseTimeMilliseconds)
    const latestAllowed = latest.sequence + archival.stateArchivalSettings.maxEntryTtl - 1
    return expirationLedger > latestAllowed
      ? refused(codes.VALID_UNTIL_TOO_LATE, `Ledger ${expirationLedger} is past the latest ledger the network allows, ${latestAllowed}`)
      : succeed({ ledger: expirationLedger, closedAt }, `The entry expires at ledger ${expirationLedger}`)
  }

  function treasuryEntryOf(entry: string, treasury: string, covers: TreasuryCall['covers']): xdr.SorobanAuthorizationEntry | undefined {
    const unsigned = entryOf(entry)
    return unsigned !== undefined && inspectAuthEntry(unsigned).address === treasury && covers(unsigned, treasury)
      ? unsigned
      : undefined
  }

  async function preparedForOfficers(
    { treasury, validUntil }: { treasury: string; validUntil: number },
    { method, operation, covers }: TreasuryCall,
  ): Promise<Result<PreparedForOfficers, Refusal>> {
    if (!StrKey.isValidEd25519PublicKey(treasury)) {
      return refused(codes.INVALID_TREASURY, `${treasury} is not an account address`)
    }
    return onChain(async (server) => {
      const [expiration, requested] = await Promise.all([
        expirationLedgerFor(server, validUntil),
        requestEntry(server, {
          operation: operation(treasury, []),
          signer: treasury,
          covers: (entry) => covers(entry, treasury),
          unexpected: `The ${method} did not ask the treasury for one entry covering it`,
        }),
      ])
      if (!expiration.success) return expiration
      if (!requested.success) return requested
      const { entry, latestLedger } = requested.data
      const { ledger } = expiration.data
      if (ledger <= latestLedger) {
        return refused(codes.VALID_UNTIL_PASSED, `The chain reached ledger ${ledger} while the ${method} was prepared`)
      }
      return succeed({ ...signable(entry, ledger), treasury }, `The ${method} is prepared for the officers to sign`)
    })
  }

  async function authorizedByOfficers(
    { treasury, entry, expirationLedger, signatures }: PreparedForOfficers & { signatures: Array<AddressSignature> },
    { method, operation, covers, authorized }: TreasuryCall,
  ): Promise<Result<{ chainId: StellarChainId; invocation: string }, Refusal>> {
    const unsigned = treasuryEntryOf(entry, treasury, covers)
    if (unsigned === undefined) {
      return refused(codes.UNEXPECTED_AUTHORIZATION, `The entry is not ${treasury}'s ${method} on ${contract}`)
    }
    const byOfficer = new Map(signatures.map(({ address: signer, signature }) => [signer, signature]))
    let signed: xdr.SorobanAuthorizationEntry
    try {
      const { entryHash } = signable(unsigned, expirationLedger)
      const forged = [...byOfficer].find(([signer, signature]) => !isSignatureOf(signer, entryHash, signature))
      if (forged !== undefined) {
        return refused(codes.SIGNATURE_MISMATCH, `The signature of ${forged[0]} is not of the entry`)
      }
      const sorted = [...byOfficer]
        .map(([signer, signature]) => {
          const publicKey = StrKey.decodeEd25519PublicKey(signer)
          return { publicKey, signature: fromHex(signature), order: toHex(publicKey) }
        })
        .sort((a, b) => (a.order < b.order ? -1 : 1))
      signed = await authorizeEntry(
        unsigned,
        async () => ({
          signatureScVal: scv.vec(
            sorted.map(({ publicKey, signature }) =>
              scv.struct({ public_key: xdr.ScVal.scvBytes(publicKey), signature: xdr.ScVal.scvBytes(signature) }),
            ),
          ),
        }),
        expirationLedger,
        passphrase,
        treasury,
      )
    } catch (error) {
      return refused(codes.SIGNATURE_MISMATCH, `The signatures cannot sign the entry: ${String(error)}`)
    }
    return onChain(async (server) => {
      const signerSet = await readSignerSet(rpc, treasury)
      if (signerSet === null) return refused(codes.INVALID_TREASURY, `${treasury} has no account`)
      const outsider = [...byOfficer.keys()].find((signer) => !signerSet.signers.includes(signer))
      if (outsider !== undefined) {
        return refused(codes.SIGNATURE_MISMATCH, `${outsider} is not a signer of ${treasury}`)
      }
      if (byOfficer.size < signerSet.threshold) {
        return refused(
          codes.BELOW_THRESHOLD,
          `${byOfficer.size} of the ${signerSet.threshold} signatures ${treasury} requires`,
        )
      }
      return settle(server, operation(treasury, [signed]), expirationLedger, authorized)
    })
  }

  return { expirationLedgerFor, preparedForOfficers, authorizedByOfficers }
}
