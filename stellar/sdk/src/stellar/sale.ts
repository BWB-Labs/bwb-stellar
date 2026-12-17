import { authorizeEntry, inspectAuthEntry, Operation, scValToNative, StrKey, xdr } from '@stellar/stellar-sdk/base'
import type { Server } from '@stellar/stellar-sdk/rpc'

import { succeed, type Result } from '../result.js'
import {
  SALE_REFUSAL,
  SALE_STATE,
  type PurchaseReceipt,
  type Sale,
  type SaleRefusal,
  type SaleRefusalCode,
  type SaleState,
  type SaleView,
} from '../sale.js'
import {
  contractCallOf,
  contractCalls,
  emittedBy,
  entryOf,
  eventsOf,
  isRecord,
  TOKEN_CONTRACT_REFUSALS,
} from './contract-calls.js'
import type { StellarChainId, StellarRpc } from './network.js'
import { fromHex, isSignatureOf, toHex } from './signing.js'
import { scv } from './soroban.js'
import { readSignerSet } from './treasury.js'

const PURCHASED_EVENT = 'purchased'

const CONTRACT_REFUSALS: Record<string, SaleRefusalCode> = {
  ...TOKEN_CONTRACT_REFUSALS,
  6100: SALE_REFUSAL.INVESTOR_NOT_ENABLED,
  6101: SALE_REFUSAL.ALLOCATION_EXCEEDED,
  6107: SALE_REFUSAL.TOO_MANY_RECEIPTS,
  6201: SALE_REFUSAL.SALE_NOT_ACTIVE,
  6206: SALE_REFUSAL.NOT_WHOLE_QUOTAS,
  6207: SALE_REFUSAL.EXCEEDS_SUPPLY,
  6220: SALE_REFUSAL.TOO_MANY_PURCHASES,
  6228: SALE_REFUSAL.BELOW_MINIMUM,
}

const SALE_STATES: Record<string, SaleState> = {
  Preparing: SALE_STATE.PREPARING,
  Active: SALE_STATE.ACTIVE,
  Closing: SALE_STATE.CLOSING,
  Successful: SALE_STATE.SUCCESSFUL,
  Failed: SALE_STATE.FAILED,
}

function coversPurchase(
  { rootInvocation }: xdr.SorobanAuthorizationEntry,
  { sale, buyer, amount }: { sale: string; buyer: string; amount: bigint },
): boolean {
  const root = contractCallOf(rootInvocation)
  const [payment, ...others] = rootInvocation.subInvocations
  const transfer = payment === undefined ? undefined : contractCallOf(payment)
  return (
    others.length === 0 &&
    root?.contract === sale &&
    root.method === 'buy' &&
    root.args[0] === buyer &&
    root.args[1] === amount &&
    transfer?.method === 'transfer' &&
    transfer.args[0] === buyer &&
    transfer.args[1] === sale &&
    transfer.args[2] === amount
  )
}

function coversClose({ rootInvocation }: xdr.SorobanAuthorizationEntry, { sale, treasury }: { sale: string; treasury: string }) {
  const root = contractCallOf(rootInvocation)
  return (
    rootInvocation.subInvocations.length === 0 &&
    root?.contract === sale &&
    root.method === 'close' &&
    root.args.length === 1 &&
    root.args[0] === treasury
  )
}

function configSettingKey(configSettingId: xdr.ConfigSettingId) {
  return xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId }))
}

function purchaseIn(event: xdr.ContractEvent, sale: string, buyer: string): PurchaseReceipt | undefined {
  if (!emittedBy(event, sale)) return undefined
  const { topics, data } = event.body.v0
  const [name, investor] = topics.map((topic) => scValToNative(topic))
  if (name !== PURCHASED_EVENT || investor !== buyer) return undefined
  const { tokens, paid } = scValToNative(data)
  return typeof tokens === 'bigint' && typeof paid === 'bigint' ? { quotas: tokens, paid } : undefined
}

export function stellarSale(chainId: StellarChainId, rpc: StellarRpc, address: string): Sale {
  const { passphrase, refused, onChain, view, requestEntry, signable, prepareEntry, settle, authorize } = contractCalls({
    chainId,
    rpc,
    contract: 'sale',
    codes: SALE_REFUSAL,
    contractRefusals: CONTRACT_REFUSALS,
  })

  async function expirationLedgerFor(server: Server, validUntil: number): Promise<Result<number, SaleRefusal>> {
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
      return refused(SALE_REFUSAL.UNEXPECTED_RESPONSE, 'The network did not report its ledger time and entry lifetime')
    }
    const closedAt = Number(latest.closeTime) * 1_000
    if (!Number.isFinite(closedAt)) {
      return refused(SALE_REFUSAL.UNEXPECTED_RESPONSE, 'The network did not report when its latest ledger closed')
    }
    if (validUntil <= closedAt) {
      return refused(SALE_REFUSAL.VALID_UNTIL_PASSED, `${new Date(validUntil).toISOString()} has already passed on chain`)
    }
    const expirationLedger =
      latest.sequence + Math.ceil((validUntil - closedAt) / timing.contractScpTiming.ledgerTargetCloseTimeMilliseconds)
    const latestAllowed = latest.sequence + archival.stateArchivalSettings.maxEntryTtl - 1
    return expirationLedger > latestAllowed
      ? refused(SALE_REFUSAL.VALID_UNTIL_TOO_LATE, `Ledger ${expirationLedger} is past the latest ledger the network allows, ${latestAllowed}`)
      : succeed(expirationLedger, `The entry expires at ledger ${expirationLedger}`)
  }

  function closeEntryOf(entry: string, treasury: string): xdr.SorobanAuthorizationEntry | undefined {
    const unsigned = entryOf(entry)
    return unsigned !== undefined &&
      inspectAuthEntry(unsigned).address === treasury &&
      coversClose(unsigned, { sale: address, treasury })
      ? unsigned
      : undefined
  }

  function closeOperation(treasury: string, auth: Array<xdr.SorobanAuthorizationEntry>) {
    return Operation.invokeContractFunction({ contract: address, function: 'close', args: [scv.address(treasury)], auth })
  }

  function buyOperation(buyer: string, amount: bigint, auth: Array<xdr.SorobanAuthorizationEntry>) {
    return Operation.invokeContractFunction({
      contract: address,
      function: 'buy',
      args: [scv.address(buyer), scv.i128(amount)],
      auth,
    })
  }

  return {
    buy: async ({ buyer, amount }) => {
      if (!StrKey.isValidEd25519PublicKey(buyer)) {
        return refused(SALE_REFUSAL.INVALID_BUYER, `${buyer} is not an account address`)
      }
      return onChain(async (server) => {
        const prepared = await prepareEntry(server, {
          operation: buyOperation(buyer, amount, []),
          signer: buyer,
          covers: (entry) => coversPurchase(entry, { sale: address, buyer, amount }),
          unexpected: 'The purchase did not ask the buyer for one entry covering it',
        })
        return prepared.success
          ? succeed({ ...prepared.data, buyer, amount }, 'Purchase prepared for the buyer to sign')
          : prepared
      })
    },

    authorize: ({ prepared, signature }) =>
      authorize({
        prepared,
        signer: prepared.buyer,
        signature,
        covers: (entry) => coversPurchase(entry, { sale: address, buyer: prepared.buyer, amount: prepared.amount }),
        call: (auth) => buyOperation(prepared.buyer, prepared.amount, auth),
        message: 'Purchase authorized',
      }),

    close: async ({ treasury, validUntil }) => {
      if (!StrKey.isValidEd25519PublicKey(treasury)) {
        return refused(SALE_REFUSAL.INVALID_TREASURY, `${treasury} is not an account address`)
      }
      return onChain(async (server) => {
        const [expiration, requested] = await Promise.all([
          expirationLedgerFor(server, validUntil),
          requestEntry(server, {
            operation: closeOperation(treasury, []),
            signer: treasury,
            covers: (entry) => coversClose(entry, { sale: address, treasury }),
            unexpected: 'The close did not ask the treasury for one entry covering it',
          }),
        ])
        if (!expiration.success) return expiration
        if (!requested.success) return requested
        const { entry, latestLedger } = requested.data
        if (expiration.data <= latestLedger) {
          return refused(SALE_REFUSAL.VALID_UNTIL_PASSED, `The chain reached ledger ${expiration.data} while the close was prepared`)
        }
        return succeed({ ...signable(entry, expiration.data), treasury }, 'Close prepared for the officers to sign')
      })
    },

    async authorizeClose({ prepared: { treasury, entry, expirationLedger }, signatures }) {
      const unsigned = closeEntryOf(entry, treasury)
      if (unsigned === undefined) {
        return refused(SALE_REFUSAL.UNEXPECTED_AUTHORIZATION, `The entry is not ${treasury}'s close of ${address}`)
      }
      const byOfficer = new Map(signatures.map(({ address: signer, signature }) => [signer, signature]))
      let signed: xdr.SorobanAuthorizationEntry
      try {
        const { entryHash } = signable(unsigned, expirationLedger)
        const forged = [...byOfficer].find(([signer, signature]) => !isSignatureOf(signer, entryHash, signature))
        if (forged !== undefined) {
          return refused(SALE_REFUSAL.SIGNATURE_MISMATCH, `The signature of ${forged[0]} is not of the entry`)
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
        return refused(SALE_REFUSAL.SIGNATURE_MISMATCH, `The signatures cannot sign the entry: ${String(error)}`)
      }
      return onChain(async (server) => {
        const signerSet = await readSignerSet(rpc, treasury)
        if (signerSet === null) return refused(SALE_REFUSAL.INVALID_TREASURY, `${treasury} has no account`)
        const outsider = [...byOfficer.keys()].find((signer) => !signerSet.signers.includes(signer))
        if (outsider !== undefined) {
          return refused(SALE_REFUSAL.SIGNATURE_MISMATCH, `${outsider} is not a signer of ${treasury}`)
        }
        if (byOfficer.size < signerSet.threshold) {
          return refused(
            SALE_REFUSAL.BELOW_THRESHOLD,
            `${byOfficer.size} of the ${signerSet.threshold} signatures ${treasury} requires`,
          )
        }
        return settle(server, closeOperation(treasury, [signed]), expirationLedger, 'Close authorized')
      })
    },

    purchaseReceipt({ buyer, transaction }) {
      const events = eventsOf(transaction.resultMeta)
      if (events === undefined) return refused(SALE_REFUSAL.UNREADABLE_TRANSACTION, 'The settled transaction could not be read')
      const purchase = events.map((event) => purchaseIn(event, address, buyer)).find((found) => found !== undefined)
      return purchase === undefined
        ? refused(SALE_REFUSAL.PURCHASE_NOT_FOUND, `No purchase by ${buyer} in this transaction`)
        : succeed(purchase, 'Purchase read from its event')
    },

    read: () =>
      onChain(async (server) => {
        const [state, config, accounting, contracts, finalizableAt] = await Promise.all(
          ['state', 'config', 'accounting', 'contracts', 'finalizable_at'].map((method) =>
            view(server, Operation.invokeContractFunction({ contract: address, function: method, args: [] })),
          ),
        )
        const sale = saleViewOf(state, config, accounting, contracts, finalizableAt)
        return sale === undefined
          ? refused(SALE_REFUSAL.UNEXPECTED_RESPONSE, `${address} did not answer like a sale`)
          : succeed(sale, 'Sale read from the chain')
      }),
  }
}

function saleViewOf(
  state: unknown,
  config: unknown,
  accounting: unknown,
  contracts: unknown,
  finalizableAt: unknown,
): SaleView | undefined {
  const [stateName] = Array.isArray(state) ? state : []
  const saleState = SALE_STATES[String(stateName)]
  if (saleState === undefined || !isRecord(config) || !isRecord(accounting) || !isRecord(contracts)) return undefined
  const { price } = config
  const { supply, sold_tokens: soldQuotas, raised } = accounting
  const { payment_asset: paymentAsset } = contracts
  if (
    typeof price !== 'bigint' ||
    typeof supply !== 'bigint' ||
    typeof soldQuotas !== 'bigint' ||
    typeof raised !== 'bigint' ||
    typeof paymentAsset !== 'string' ||
    typeof finalizableAt !== 'bigint'
  ) {
    return undefined
  }
  const terms = { state: saleState, pricePerQuota: price, supply, soldQuotas, raised, paymentAsset }
  return finalizableAt === 0n ? terms : { ...terms, finalizableAt: Number(finalizableAt) * 1_000 }
}
