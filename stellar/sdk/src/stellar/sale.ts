import { type Asset, authorizeEntry, inspectAuthEntry, Operation, scValToNative, StrKey, xdr } from '@stellar/stellar-sdk/base'
import { Api, type Server } from '@stellar/stellar-sdk/rpc'

import { refuse, succeed, type Result } from '../result.js'
import {
  SALE_REFUSAL,
  SALE_STATE,
  type AuthorizedPurchase,
  type FailedSaleRefundReceipt,
  type Investment,
  type PayoutLeg,
  type PreparedPurchase,
  type PreparedRefund,
  type PreparedTreasuryPurchase,
  type PreparedTreasuryRefund,
  type Purchase,
  type PurchaseReceipt,
  type Refund,
  type RefundReceipt,
  type Sale,
  type SaleRefusal,
  type SaleRefusalCode,
  type SaleState,
  type SaleView,
  type SettledFailedSaleRefund,
  type SettledRefund,
  type TreasuryPurchase,
  type TreasuryRefund,
} from '../sale.js'
import {
  contractCallOf,
  contractCalls,
  contractFn,
  emittedBy,
  entryOf,
  eventsOf,
  isRecord,
  TOKEN_CONTRACT_REFUSALS,
  unsignedEntry,
} from './contract-calls.js'
import { batchesOf, groupsOf, holdingsIn, issuedAssetOf, unpayableAmong, type Holding } from './failed-sale.js'
import type { StellarChainId, StellarRpc } from './network.js'
import { fromHex, isSignatureOf, toHex, type AddressSignature } from './signing.js'
import { scv } from './soroban.js'
import { readSignerSet } from './treasury.js'

const PURCHASED_EVENT = 'purchased'
const REFUNDED_EVENT = 'refunded'
const RESTORE_SKIPPED_EVENT = 'restore_skipped'
const FINALIZED_EVENT = 'finalized'
const RELEASED_EVENT = 'released'
const PAYMENT_WITHDRAWN_EVENT = 'payment_withdrawn'
const COOLING_OFF_REASON = 'cooling_off'
const TOKENIZER_REASON = 'owner'
const FAILED_REASON = 'failed'
const MAX_REFUNDED_RECEIPTS = 20
const U32_MAX = 4_294_967_295
const CALLS_AT_ONCE = 16
const MAX_RELEASED_BUYERS = 30
const MAX_PAYOUT_LEGS = 30

/** The codes a contract call refuses with: every one but the payout's list of payees who cannot be paid. */
type SaleCallCode = Exclude<SaleRefusalCode, typeof SALE_REFUSAL.UNPAYABLE_PAYEES>

const CONTRACT_REFUSALS: Record<string, SaleCallCode> = {
  ...TOKEN_CONTRACT_REFUSALS,
  100: SALE_REFUSAL.QUOTAS_MISSING,
  1000: SALE_REFUSAL.PAUSED,
  6000: SALE_REFUSAL.SALE_NOT_WHITELISTED,
  6100: SALE_REFUSAL.INVESTOR_NOT_ENABLED,
  6101: SALE_REFUSAL.ALLOCATION_EXCEEDED,
  6107: SALE_REFUSAL.TOO_MANY_RECEIPTS,
  6201: SALE_REFUSAL.SALE_NOT_ACTIVE,
  6202: SALE_REFUSAL.SALE_NOT_SUCCESSFUL,
  6203: SALE_REFUSAL.SALE_NOT_FAILED,
  6206: SALE_REFUSAL.NOT_WHOLE_QUOTAS,
  6207: SALE_REFUSAL.EXCEEDS_SUPPLY,
  6212: SALE_REFUSAL.COOLING_OFF_CLOSED,
  6213: SALE_REFUSAL.NOTHING_RESERVED,
  6214: SALE_REFUSAL.COOLING_OFF_OPEN,
  6217: SALE_REFUSAL.QUOTAS_MISSING,
  6218: SALE_REFUSAL.EXCEEDS_WITHDRAWABLE,
  6220: SALE_REFUSAL.TOO_MANY_PURCHASES,
  6221: SALE_REFUSAL.SALE_NOT_CLOSING,
  6225: SALE_REFUSAL.SALE_DECIDED,
  6228: SALE_REFUSAL.BELOW_MINIMUM,
  6230: SALE_REFUSAL.UNKNOWN_RECEIPT,
}

const SALE_STATES: Record<string, SaleState> = {
  Preparing: SALE_STATE.PREPARING,
  Active: SALE_STATE.ACTIVE,
  Closing: SALE_STATE.CLOSING,
  Successful: SALE_STATE.SUCCESSFUL,
  Failed: SALE_STATE.FAILED,
}

type PreparedForOfficers = {
  chainId: StellarChainId
  treasury: string
  entry: string
  entryHash: string
  expirationLedger: number
}

type TreasuryCall = {
  method: string
  operation: (treasury: string, auth: Array<xdr.SorobanAuthorizationEntry>) => xdr.Operation
  covers: (entry: xdr.SorobanAuthorizationEntry, treasury: string) => boolean
  authorized: string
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

function coversCall(
  { rootInvocation }: xdr.SorobanAuthorizationEntry,
  { sale, method, account }: { sale: string; method: string; account: string },
) {
  const root = contractCallOf(rootInvocation)
  return (
    rootInvocation.subInvocations.length === 0 &&
    root?.contract === sale &&
    root.method === method &&
    root.args.length === 1 &&
    root.args[0] === account
  )
}

function coversTokenizerRefund(
  { rootInvocation }: xdr.SorobanAuthorizationEntry,
  { sale, treasury, buyer, receipts }: { sale: string; treasury: string; buyer: string; receipts: Array<number> },
) {
  const root = contractCallOf(rootInvocation)
  const [investor, named, caller] = root?.args ?? []
  return (
    rootInvocation.subInvocations.length === 0 &&
    root?.contract === sale &&
    root.method === 'refund_purchases' &&
    root.args.length === 3 &&
    investor === buyer &&
    caller === treasury &&
    Array.isArray(named) &&
    Array.isArray(receipts) &&
    named.length === receipts.length &&
    named.every((receipt, position) => receipt === receipts[position])
  )
}

function payoutArgs(legs: Array<PayoutLeg>, treasury: string) {
  const payouts = legs.map(({ payee, amount }) => scv.struct({ recipient: scv.address(payee), amount: scv.i128(amount) }))
  return [scv.vec(payouts), scv.address(treasury)]
}

function coversPayout(
  { rootInvocation }: xdr.SorobanAuthorizationEntry,
  { sale, treasury, legs }: { sale: string; treasury: string; legs: Array<PayoutLeg> },
) {
  const root = contractCallOf(rootInvocation)
  const [paid, caller] = root?.args ?? []
  return (
    rootInvocation.subInvocations.length === 0 &&
    root?.contract === sale &&
    root.method === 'withdraw_payment' &&
    root.args.length === 2 &&
    caller === treasury &&
    Array.isArray(paid) &&
    Array.isArray(legs) &&
    paid.length === legs.length &&
    paid.every((leg, position) => isRecord(leg) && leg.recipient === legs[position]?.payee && leg.amount === legs[position]?.amount)
  )
}

function isReceiptList(receipts: unknown): receipts is Array<number> {
  return (
    Array.isArray(receipts) &&
    receipts.length >= 1 &&
    receipts.length <= MAX_REFUNDED_RECEIPTS &&
    Array.from(receipts).every((receipt) => Number.isInteger(receipt) && receipt >= 0 && receipt <= U32_MAX) &&
    new Set(receipts).size === receipts.length
  )
}

function configSettingKey(configSettingId: xdr.ConfigSettingId) {
  return xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId }))
}

/** The account an event of the sale names after its name, and its data; undefined for any other event. */
function saleEventOf(event: xdr.ContractEvent, sale: string, name: string) {
  if (!emittedBy(event, sale)) return undefined
  const { topics, data } = event.body.v0
  const [eventName, account] = topics.map((topic) => scValToNative(topic))
  return eventName === name ? { account, data: scValToNative(data) } : undefined
}

function buyerEventData(event: xdr.ContractEvent, { sale, buyer, name }: { sale: string; buyer: string; name: string }) {
  const found = saleEventOf(event, sale, name)
  return found?.account === buyer ? found.data : undefined
}

function purchaseIn(event: xdr.ContractEvent, sale: string, buyer: string): PurchaseReceipt | undefined {
  const { tokens, paid } = buyerEventData(event, { sale, buyer, name: PURCHASED_EVENT }) ?? {}
  return typeof tokens === 'bigint' && typeof paid === 'bigint' ? { quotas: tokens, paid } : undefined
}

function receiptNumbers(receipts: unknown): Array<number> {
  return Array.isArray(receipts) ? receipts.filter((receipt) => typeof receipt === 'number') : []
}

function refundIn(
  event: xdr.ContractEvent,
  { sale, buyer, reason }: { sale: string; buyer: string; reason: string },
): Omit<RefundReceipt, 'chargedReceipts'> | undefined {
  const { tokens, paid, reason: given, receipts } = buyerEventData(event, { sale, buyer, name: REFUNDED_EVENT }) ?? {}
  return given === reason && typeof tokens === 'bigint' && typeof paid === 'bigint'
    ? { quotas: tokens, paid, receipts: receiptNumbers(receipts) }
    : undefined
}

function skippedReceiptsIn(event: xdr.ContractEvent, sale: string, buyer: string): Array<number> {
  return receiptNumbers(buyerEventData(event, { sale, buyer, name: RESTORE_SKIPPED_EVENT })?.receipts)
}

async function inGroups<T, R>(items: Array<T>, call: (item: T) => Promise<R>): Promise<Array<R>> {
  const answers: Array<R> = []
  for (const group of groupsOf(items, CALLS_AT_ONCE)) answers.push(...(await Promise.all(group.map(call))))
  return answers
}

export function stellarSale(chainId: StellarChainId, rpc: StellarRpc, address: string): Sale {
  const { passphrase, refused, contractRefusal, onChain, simulate, view, requestEntry, signable, prepareEntry, settle, authorize } = contractCalls({
    chainId,
    rpc,
    contract: 'sale',
    codes: SALE_REFUSAL,
    contractRefusals: CONTRACT_REFUSALS,
  })

  async function expirationLedgerFor(
    server: Server,
    validUntil: number,
  ): Promise<Result<{ ledger: number; closedAt: number }, SaleRefusal>> {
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
      : succeed({ ledger: expirationLedger, closedAt }, `The entry expires at ledger ${expirationLedger}`)
  }

  function treasuryEntryOf(entry: string, treasury: string, covers: TreasuryCall['covers']): xdr.SorobanAuthorizationEntry | undefined {
    const unsigned = entryOf(entry)
    return unsigned !== undefined && inspectAuthEntry(unsigned).address === treasury && covers(unsigned, treasury)
      ? unsigned
      : undefined
  }

  function buyOperation(buyer: string, amount: bigint, auth: Array<xdr.SorobanAuthorizationEntry>) {
    return Operation.invokeContractFunction({
      contract: address,
      function: 'buy',
      args: [scv.address(buyer), scv.i128(amount)],
      auth,
    })
  }

  function accountOperation(method: string, account: string, auth: Array<xdr.SorobanAuthorizationEntry>) {
    return Operation.invokeContractFunction({ contract: address, function: method, args: [scv.address(account)], auth })
  }

  async function preparedForOfficers(
    { treasury, validUntil }: { treasury: string; validUntil: number },
    { method, operation, covers }: TreasuryCall,
  ): Promise<Result<PreparedForOfficers, SaleRefusal>> {
    if (!StrKey.isValidEd25519PublicKey(treasury)) {
      return refused(SALE_REFUSAL.INVALID_TREASURY, `${treasury} is not an account address`)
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
        return refused(SALE_REFUSAL.VALID_UNTIL_PASSED, `The chain reached ledger ${ledger} while the ${method} was prepared`)
      }
      return succeed({ ...signable(entry, ledger), treasury }, `The ${method} is prepared for the officers to sign`)
    })
  }

  async function authorizedByOfficers(
    { treasury, entry, expirationLedger, signatures }: PreparedForOfficers & { signatures: Array<AddressSignature> },
    { method, operation, covers, authorized }: TreasuryCall,
  ): Promise<Result<AuthorizedPurchase, SaleRefusal>> {
    const unsigned = treasuryEntryOf(entry, treasury, covers)
    if (unsigned === undefined) {
      return refused(SALE_REFUSAL.UNEXPECTED_AUTHORIZATION, `The entry is not ${treasury}'s ${method} on ${address}`)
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
      return settle(server, operation(treasury, [signed]), expirationLedger, authorized)
    })
  }

  function treasuryBuying(amount: bigint): TreasuryCall {
    return {
      method: 'buy',
      operation: (treasury, auth) => buyOperation(treasury, amount, auth),
      covers: (entry, treasury) => coversPurchase(entry, { sale: address, buyer: treasury, amount }),
      authorized: 'Purchase authorized',
    }
  }

  function buy(purchase: TreasuryPurchase): Promise<Result<PreparedTreasuryPurchase, SaleRefusal>>
  function buy(purchase: Purchase): Promise<Result<PreparedPurchase, SaleRefusal>>
  async function buy(
    purchase: Purchase | TreasuryPurchase,
  ): Promise<Result<PreparedPurchase | PreparedTreasuryPurchase, SaleRefusal>> {
    const { amount } = purchase
    if ('treasury' in purchase) {
      const prepared = await preparedForOfficers(purchase, treasuryBuying(amount))
      return prepared.success ? succeed({ ...prepared.data, amount }, prepared.message) : prepared
    }
    const { buyer } = purchase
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
  }

  function namingTreasury(method: string, authorized: string): TreasuryCall {
    return {
      method,
      operation: (treasury, auth) => accountOperation(method, treasury, auth),
      covers: (entry, treasury) => coversCall(entry, { sale: address, method, account: treasury }),
      authorized,
    }
  }

  const closing = namingTreasury('close', 'Close authorized')
  const cancelling = namingTreasury('cancel', 'Cancellation authorized')
  const refunding = namingTreasury('cooling_off_refund', 'Refund authorized')

  function coolingOffRefund(refund: TreasuryRefund): Promise<Result<PreparedTreasuryRefund, SaleRefusal>>
  function coolingOffRefund(refund: Refund): Promise<Result<PreparedRefund, SaleRefusal>>
  async function coolingOffRefund(
    refund: Refund | TreasuryRefund,
  ): Promise<Result<PreparedRefund | PreparedTreasuryRefund, SaleRefusal>> {
    if ('treasury' in refund) return preparedForOfficers(refund, refunding)
    const { buyer } = refund
    if (!StrKey.isValidEd25519PublicKey(buyer)) {
      return refused(SALE_REFUSAL.INVALID_BUYER, `${buyer} is not an account address`)
    }
    return onChain(async (server) => {
      const prepared = await prepareEntry(server, {
        operation: accountOperation('cooling_off_refund', buyer, []),
        signer: buyer,
        covers: (entry) => coversCall(entry, { sale: address, method: 'cooling_off_refund', account: buyer }),
        unexpected: 'The refund did not ask the buyer for one entry covering it',
      })
      return prepared.success ? succeed({ ...prepared.data, buyer }, 'Refund prepared for the buyer to sign') : prepared
    })
  }

  function tokenizerRefunding(buyer: string, receipts: Array<number>): TreasuryCall {
    return {
      method: 'refund_purchases',
      operation: (treasury, auth) =>
        Operation.invokeContractFunction({
          contract: address,
          function: 'refund_purchases',
          args: [scv.address(buyer), scv.vec(receipts.map(scv.u32)), scv.address(treasury)],
          auth,
        }),
      covers: (entry, treasury) => coversTokenizerRefund(entry, { sale: address, treasury, buyer, receipts }),
      authorized: 'Tokenizer refund authorized',
    }
  }

  function paying(legs: Array<PayoutLeg>): TreasuryCall {
    return {
      method: 'withdraw_payment',
      operation: (treasury, auth) =>
        Operation.invokeContractFunction({ contract: address, function: 'withdraw_payment', args: payoutArgs(legs, treasury), auth }),
      covers: (entry, treasury) => coversPayout(entry, { sale: address, treasury, legs }),
      authorized: 'Payout authorized',
    }
  }

  function windowsOpen(opensAt: number) {
    return refused(SALE_REFUSAL.COOLING_OFF_OPEN, `A cooling-off window stays open until ${new Date(opensAt).toISOString()}`)
  }

  function answer(server: Server, method: string, args: Array<xdr.ScVal> = [], contract = address): Promise<unknown> {
    return view(server, Operation.invokeContractFunction({ contract, function: method, args }))
  }

  async function holdingsOf(server: Server, buyers: Array<string>): Promise<Array<Holding> | undefined> {
    const holdings = await inGroups(buyers, async (buyer) => holdingsIn(buyer, await answer(server, 'reservation', [scv.address(buyer)])))
    return holdings.every((holding) => holding !== undefined) ? holdings.flat() : undefined
  }

  /** The sale's `method` over `buyers`, simulated, for anyone to relay; throws the contract's refusal. */
  async function buyersCall(server: Server, method: string, buyers: Array<string>) {
    const operation = Operation.invokeContractFunction({ contract: address, function: method, args: [scv.vec(buyers.map(scv.address))] })
    await view(server, operation)
    return { chainId, buyers, invocation: operation.toXDR('base64') }
  }

  /**
   * What each of `buyers` still holds, once the sale's `method` over nobody shows it can serve
   * them, for `serve` to batch; refuses a buyer that is not an account address before the chain.
   */
  async function withHoldings<T>(
    buyers: Array<string>,
    method: string,
    serve: (server: Server, holdings: Array<Holding>) => Promise<Result<T, SaleRefusal>>,
  ): Promise<Result<T, SaleRefusal>> {
    const invalid = buyers.filter((buyer) => !StrKey.isValidEd25519PublicKey(buyer))
    if (invalid.length > 0) return refused(SALE_REFUSAL.INVALID_BUYER, `Not account addresses: ${invalid.join(', ')}`)
    return onChain(async (server) => {
      await answer(server, method, [scv.vec([])])
      const holdings = await holdingsOf(server, [...new Set(buyers)])
      if (holdings === undefined) return refused(SALE_REFUSAL.UNEXPECTED_RESPONSE, `${address} did not answer like a sale`)
      return serve(server, holdings)
    })
  }

  async function saleOf(server: Server): Promise<SaleView | undefined> {
    const [state, config, accounting, contracts, finalizableAt] = await Promise.all(
      ['state', 'config', 'accounting', 'contracts', 'finalizable_at'].map((method) => answer(server, method)),
    )
    return saleViewOf(state, config, accounting, contracts, finalizableAt)
  }

  async function paymentAssetOf(server: Server): Promise<Asset | undefined> {
    const contracts = await answer(server, 'contracts')
    if (!isRecord(contracts) || typeof contracts.payment_asset !== 'string') return undefined
    const { payment_asset: contract } = contracts
    return issuedAssetOf(contract, await answer(server, 'name', [], contract), passphrase)
  }

  function refundOf(
    events: Array<xdr.ContractEvent>,
    { buyer, reason }: { buyer: string; reason: string },
  ): RefundReceipt | undefined {
    const refund = events.map((event) => refundIn(event, { sale: address, buyer, reason })).find((found) => found !== undefined)
    if (refund === undefined) return undefined
    return { ...refund, chargedReceipts: events.flatMap((event) => skippedReceiptsIn(event, address, buyer)) }
  }

  function readRefund(
    { buyer, transaction }: { buyer: string; transaction: { resultMeta: string } },
    { reason, missing }: { reason: string; missing: string },
  ): Result<RefundReceipt, SaleRefusal> {
    const events = eventsOf(transaction.resultMeta)
    if (events === undefined) return refused(SALE_REFUSAL.UNREADABLE_TRANSACTION, 'The settled transaction could not be read')
    const refund = refundOf(events, { buyer, reason })
    return refund === undefined ? refused(SALE_REFUSAL.REFUND_NOT_FOUND, missing) : succeed(refund, 'Refund read from its events')
  }

  function refundReceipt(settled: SettledFailedSaleRefund): Result<Array<FailedSaleRefundReceipt>, SaleRefusal>
  function refundReceipt(settled: SettledRefund): Result<RefundReceipt, SaleRefusal>
  function refundReceipt(
    settled: SettledRefund | SettledFailedSaleRefund,
  ): Result<RefundReceipt | Array<FailedSaleRefundReceipt>, SaleRefusal> {
    if (!('buyers' in settled)) {
      return readRefund(settled, { reason: COOLING_OFF_REASON, missing: `No cooling-off refund to ${settled.buyer} in this transaction` })
    }
    const events = eventsOf(settled.transaction.resultMeta)
    if (events === undefined) return refused(SALE_REFUSAL.UNREADABLE_TRANSACTION, 'The settled transaction could not be read')
    const receipts = [...new Set(settled.buyers)].flatMap((buyer) => {
      const refund = refundOf(events, { buyer, reason: FAILED_REASON })
      return refund === undefined ? [] : [{ buyer, ...refund }]
    })
    return succeed(receipts, `${receipts.length} refunds read from their events`)
  }

  return {
    buy,

    authorize: (signed) => {
      if ('signatures' in signed) {
        const { prepared, signatures } = signed
        return authorizedByOfficers({ ...prepared, signatures }, treasuryBuying(prepared.amount))
      }
      const { prepared, signature } = signed
      return authorize({
        prepared,
        signer: prepared.buyer,
        signature,
        covers: (entry) => coversPurchase(entry, { sale: address, buyer: prepared.buyer, amount: prepared.amount }),
        call: (auth) => buyOperation(prepared.buyer, prepared.amount, auth),
        message: 'Purchase authorized',
      })
    },

    close: ({ treasury, validUntil }) => preparedForOfficers({ treasury, validUntil }, closing),

    authorizeClose: ({ prepared, signatures }) => authorizedByOfficers({ ...prepared, signatures }, closing),

    cancel: ({ treasury, validUntil }) => preparedForOfficers({ treasury, validUntil }, cancelling),

    authorizeCancel: ({ prepared, signatures }) => authorizedByOfficers({ ...prepared, signatures }, cancelling),

    purchaseReceipt({ buyer, transaction }) {
      const events = eventsOf(transaction.resultMeta)
      if (events === undefined) return refused(SALE_REFUSAL.UNREADABLE_TRANSACTION, 'The settled transaction could not be read')
      const purchase = events.map((event) => purchaseIn(event, address, buyer)).find((found) => found !== undefined)
      return purchase === undefined
        ? refused(SALE_REFUSAL.PURCHASE_NOT_FOUND, `No purchase by ${buyer} in this transaction`)
        : succeed(purchase, 'Purchase read from its event')
    },

    refundReceipt,

    tokenizerRefundReceipt: (settled) =>
      readRefund(settled, { reason: TOKENIZER_REASON, missing: `No tokenizer refund to ${settled.buyer} in this transaction` }),

    read: () =>
      onChain(async (server) => {
        const sale = await saleOf(server)
        return sale === undefined
          ? refused(SALE_REFUSAL.UNEXPECTED_RESPONSE, `${address} did not answer like a sale`)
          : succeed(sale, 'Sale read from the chain')
      }),

    investments: async ({ buyer }) => {
      if (!StrKey.isValidEd25519PublicKey(buyer)) {
        return refused(SALE_REFUSAL.INVALID_BUYER, `${buyer} is not an account address`)
      }
      return onChain(async (server) => {
        const [reservation, config] = await Promise.all([
          answer(server, 'reservation', [scv.address(buyer)]),
          answer(server, 'config'),
        ])
        const investments = investmentsOf(reservation, config)
        return investments === undefined
          ? refused(SALE_REFUSAL.UNEXPECTED_RESPONSE, `${address} did not answer like a sale`)
          : succeed(investments, `Investments of ${buyer} read from the chain`)
      })
    },

    coolingOffRefund,

    authorizeRefund: (signed) => {
      if ('signatures' in signed) {
        const { prepared, signatures } = signed
        return authorizedByOfficers({ ...prepared, signatures }, refunding)
      }
      const { prepared, signature } = signed
      return authorize({
        prepared,
        signer: prepared.buyer,
        signature,
        covers: (entry) => coversCall(entry, { sale: address, method: 'cooling_off_refund', account: prepared.buyer }),
        call: (auth) => accountOperation('cooling_off_refund', prepared.buyer, auth),
        message: 'Refund authorized',
      })
    },

    tokenizerRefund: async ({ treasury, buyer, receipts, validUntil }) => {
      if (!StrKey.isValidEd25519PublicKey(buyer)) {
        return refused(SALE_REFUSAL.INVALID_BUYER, `${buyer} is not an account address`)
      }
      if (!isReceiptList(receipts)) {
        return refused(
          SALE_REFUSAL.INVALID_RECEIPTS,
          `A tokenizer refund names 1 to ${MAX_REFUNDED_RECEIPTS} receipt numbers, each once`,
        )
      }
      const prepared = await preparedForOfficers({ treasury, validUntil }, tokenizerRefunding(buyer, receipts))
      return prepared.success ? succeed({ ...prepared.data, buyer, receipts: [...receipts] }, prepared.message) : prepared
    },

    authorizeTokenizerRefund: ({ prepared, signatures }) =>
      authorizedByOfficers({ ...prepared, signatures }, tokenizerRefunding(prepared.buyer, prepared.receipts)),

    failedSaleRefund: ({ buyers }) =>
      withHoldings(buyers, 'refund', async (server, holdings) => {
        if (holdings.length === 0) return succeed({ batches: [], unpayable: [] }, 'No buyer holds an investment')
        const asset = await paymentAssetOf(server)
        if (asset === undefined) {
          return refused(SALE_REFUSAL.UNEXPECTED_RESPONSE, `${address} is not paid in an issued asset, so who can receive it cannot be read`)
        }
        const blocked = await unpayableAmong(server, asset, new Map(holdings.map(({ buyer, paid }) => [buyer, paid])))
        const unpayable = [...blocked].map(([buyer, reason]) => ({ buyer, reason }))
        const batches = await inGroups(batchesOf(holdings.filter(({ buyer }) => !blocked.has(buyer))), (batch) =>
          buyersCall(server, 'refund', batch),
        )
        return succeed({ batches, unpayable }, `${batches.length} batches ready to relay, ${unpayable.length} buyers left out`)
      }),

    finalize: () =>
      onChain(async (server) => {
        const operation = Operation.invokeContractFunction({ contract: address, function: 'finalize', args: [] })
        const simulation = await simulate(server, operation)
        if (Api.isSimulationSuccess(simulation)) return succeed({ chainId, invocation: operation.toXDR('base64') }, 'Finalize ready to relay')
        const refusal = contractRefusal(simulation.error)
        if (refusal.error.code !== SALE_REFUSAL.COOLING_OFF_OPEN) return refusal
        const opensAt = await answer(server, 'finalizable_at')
        return typeof opensAt === 'bigint' ? windowsOpen(Number(opensAt) * 1_000) : refusal
      }),

    finalizeReceipt({ transaction }) {
      const events = eventsOf(transaction.resultMeta)
      if (events === undefined) return refused(SALE_REFUSAL.UNREADABLE_TRANSACTION, 'The settled transaction could not be read')
      const finalized = events.map((event) => saleEventOf(event, address, FINALIZED_EVENT)?.data).find(isRecord)
      return typeof finalized?.burned === 'bigint'
        ? succeed({ burned: finalized.burned }, 'Finalize read from its event')
        : refused(SALE_REFUSAL.FINALIZE_NOT_FOUND, `No finalize of ${address} in this transaction`)
    },

    release: ({ buyers }) =>
      withHoldings(buyers, 'release', async (server, holdings) => {
        const holders = holdings.map(({ buyer }) => buyer)
        const batches = await inGroups(groupsOf(holders, MAX_RELEASED_BUYERS), (batch) => buyersCall(server, 'release', batch))
        return succeed(batches, `${batches.length} batches ready to relay`)
      }),

    releaseReceipt({ transaction }) {
      const events = eventsOf(transaction.resultMeta)
      if (events === undefined) return refused(SALE_REFUSAL.UNREADABLE_TRANSACTION, 'The settled transaction could not be read')
      const releases = events.flatMap((event) => {
        const { account: buyer, data } = saleEventOf(event, address, RELEASED_EVENT) ?? {}
        return typeof buyer === 'string' && isRecord(data) && typeof data.tokens === 'bigint' && typeof data.paid === 'bigint'
          ? [{ buyer, quotas: data.tokens, paid: data.paid }]
          : []
      })
      return succeed(releases, `${releases.length} releases read from their events`)
    },

    payout: async ({ treasury, legs, validUntil }) => {
      if (!StrKey.isValidEd25519PublicKey(treasury)) {
        return refused(SALE_REFUSAL.INVALID_TREASURY, `${treasury} is not an account address`)
      }
      if (legs.length > MAX_PAYOUT_LEGS) return refused(SALE_REFUSAL.TOO_MANY_PAYEES, `A payout pays at most ${MAX_PAYOUT_LEGS} legs`)
      if (legs.length === 0 || !legs.every(({ payee, amount }) => StrKey.isValidEd25519PublicKey(payee) && typeof amount === 'bigint' && amount > 0n)) {
        return refused(SALE_REFUSAL.INVALID_PAYOUTS, 'A payout pays at least one leg, each a positive amount to an account address')
      }
      const owed = new Map<string, bigint>()
      for (const { payee, amount } of legs) owed.set(payee, (owed.get(payee) ?? 0n) + amount)
      return onChain(async (server) => {
        const [sale, powers, expiration] = await Promise.all([saleOf(server), answer(server, 'powers'), expirationLedgerFor(server, validUntil)])
        if (!expiration.success) return expiration
        if (!isRecord(powers) || powers.owner !== treasury) {
          return refused(SALE_REFUSAL.INVALID_TREASURY, `${treasury} does not own ${address}`)
        }
        if (sale === undefined) return refused(SALE_REFUSAL.UNEXPECTED_RESPONSE, `${address} did not answer like a sale`)
        const closing = sale.state === SALE_STATE.CLOSING
        if (closing && sale.finalizableAt !== undefined && sale.finalizableAt > expiration.data.closedAt) {
          return windowsOpen(sale.finalizableAt)
        }
        if (!closing && sale.state !== SALE_STATE.SUCCESSFUL) {
          return refused(SALE_REFUSAL.SALE_NOT_SUCCESSFUL, `${address} is neither finished nor closed, so it pays nothing out`)
        }
        const total = legs.reduce((sum, { amount }) => sum + amount, 0n)
        const payable = closing ? sale.raised : sale.withdrawable
        if (total > payable) {
          return refused(SALE_REFUSAL.EXCEEDS_WITHDRAWABLE, `The payout totals ${total}, above the ${payable} the sale can still pay`)
        }
        const asset = issuedAssetOf(sale.paymentAsset, await answer(server, 'name', [], sale.paymentAsset), passphrase)
        if (asset === undefined) {
          return refused(SALE_REFUSAL.UNEXPECTED_RESPONSE, `${address} is not paid in an issued asset, so who can receive it cannot be read`)
        }
        const blocked = await unpayableAmong(server, asset, owed)
        if (blocked.size > 0) {
          const unpayable = [...blocked].map(([payee, reason]) => ({ payee, reason }))
          return refuse({ code: SALE_REFUSAL.UNPAYABLE_PAYEES, unpayable }, `${unpayable.length} payees cannot receive the payment asset`)
        }
        const { ledger } = expiration.data
        const entry = unsignedEntry(treasury, contractFn(address, 'withdraw_payment', payoutArgs(legs, treasury)), ledger)
        return succeed(
          { ...signable(entry, ledger), treasury, legs: legs.map(({ payee, amount }) => ({ payee, amount })) },
          'The payout is prepared for the officers to sign',
        )
      })
    },

    authorizePayout: ({ prepared, signatures }) => authorizedByOfficers({ ...prepared, signatures }, paying(prepared.legs)),

    payoutReceipt({ transaction }) {
      const events = eventsOf(transaction.resultMeta)
      if (events === undefined) return refused(SALE_REFUSAL.UNREADABLE_TRANSACTION, 'The settled transaction could not be read')
      const legs = events.flatMap((event) => {
        const { account: payee, data } = saleEventOf(event, address, PAYMENT_WITHDRAWN_EVENT) ?? {}
        return typeof payee === 'string' && isRecord(data) && typeof data.amount === 'bigint' ? [{ payee, amount: data.amount }] : []
      })
      return legs.length === 0
        ? refused(SALE_REFUSAL.PAYOUT_NOT_FOUND, `No payout of ${address} in this transaction`)
        : succeed(legs, `${legs.length} payout legs read from their events`)
    },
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
  const { supply, sold_tokens: soldQuotas, released_tokens: releasedQuotas, raised, withdrawn } = accounting
  const { payment_asset: paymentAsset } = contracts
  if (
    typeof price !== 'bigint' ||
    typeof supply !== 'bigint' ||
    typeof soldQuotas !== 'bigint' ||
    typeof releasedQuotas !== 'bigint' ||
    typeof raised !== 'bigint' ||
    typeof withdrawn !== 'bigint' ||
    typeof paymentAsset !== 'string' ||
    typeof finalizableAt !== 'bigint'
  ) {
    return undefined
  }
  const withdrawable = saleState === SALE_STATE.SUCCESSFUL ? raised - withdrawn : 0n
  const terms = { state: saleState, pricePerQuota: price, supply, soldQuotas, releasedQuotas, raised, withdrawable, paymentAsset }
  return finalizableAt === 0n ? terms : { ...terms, finalizableAt: Number(finalizableAt) * 1_000 }
}

function investmentOf(receipt: string, purchase: unknown, window: bigint): Investment | undefined {
  if (!isRecord(purchase)) return undefined
  const { tokens, paid, at } = purchase
  if (typeof tokens !== 'bigint' || typeof paid !== 'bigint' || typeof at !== 'bigint') return undefined
  return {
    receipt: Number(receipt),
    quotas: tokens,
    paid,
    purchasedAt: Number(at) * 1_000,
    refundableUntil: Number(at + window) * 1_000,
  }
}

function investmentsOf(reservation: unknown, config: unknown): Array<Investment> | undefined {
  if (!isRecord(config) || typeof config.cooling_off_secs !== 'bigint') return undefined
  if (reservation === null) return []
  if (!isRecord(reservation) || !isRecord(reservation.purchases)) return undefined
  const window = config.cooling_off_secs
  const investments = Object.entries(reservation.purchases).map(([receipt, purchase]) => investmentOf(receipt, purchase, window))
  return investments.every((investment) => investment !== undefined) ? investments : undefined
}
