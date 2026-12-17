import {
  Address,
  authorizeEntry,
  buildAuthorizationEntryPreimage,
  hash,
  inspectAuthEntry,
  Operation,
  scValToNative,
  StrKey,
  xdr,
} from '@stellar/stellar-sdk/base'
import { Api, type Server } from '@stellar/stellar-sdk/rpc'

import { refuse, succeed, type Result, type ResultError } from '../result.js'
import {
  SALE_REFUSAL,
  SALE_STATE,
  type AuthorizedPurchase,
  type Investment,
  type PurchaseReceipt,
  type RefundReceipt,
  type Sale,
  type SaleRefusal,
  type SaleRefusalCode,
  type SaleState,
  type SaleView,
} from '../sale.js'
import { passphraseOf, STELLAR_NETWORK, StellarChainMismatchError, type StellarChainId, type StellarRpc } from './network.js'
import { fromHex, isSignatureOf, toHex, type AddressSignature } from './signing.js'
import { scv, simulateOperation, simulateRead, SorobanSimulationError } from './soroban.js'
import { readSignerSet } from './treasury.js'

const SIMULATION_SOURCE = StrKey.encodeEd25519PublicKey(new Uint8Array(32))
const ENTRY_LIFETIME_LEDGERS = 360
const PURCHASED_EVENT = 'purchased'
const REFUNDED_EVENT = 'refunded'
const RESTORE_SKIPPED_EVENT = 'restore_skipped'
const COOLING_OFF_REASON = 'cooling_off'

const CONTRACT_REFUSALS: Record<string, SaleRefusalCode> = {
  10: SALE_REFUSAL.INSUFFICIENT_BALANCE,
  11: SALE_REFUSAL.BALANCE_FROZEN,
  13: SALE_REFUSAL.TRUSTLINE_MISSING,
  6100: SALE_REFUSAL.INVESTOR_NOT_ENABLED,
  6101: SALE_REFUSAL.ALLOCATION_EXCEEDED,
  6107: SALE_REFUSAL.TOO_MANY_RECEIPTS,
  6201: SALE_REFUSAL.SALE_NOT_ACTIVE,
  6206: SALE_REFUSAL.NOT_WHOLE_QUOTAS,
  6207: SALE_REFUSAL.EXCEEDS_SUPPLY,
  6212: SALE_REFUSAL.COOLING_OFF_CLOSED,
  6213: SALE_REFUSAL.NOTHING_RESERVED,
  6220: SALE_REFUSAL.TOO_MANY_PURCHASES,
  6225: SALE_REFUSAL.SALE_DECIDED,
  6228: SALE_REFUSAL.BELOW_MINIMUM,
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
}

function refused(code: SaleRefusalCode, message: string): ResultError<SaleRefusal> {
  return refuse({ code }, message)
}

function contractRefusal(simulationError: string): ResultError<SaleRefusal> {
  const [, contractCode] = simulationError.match(/Error\(Contract, #(\d+)\)/) ?? []
  const code = contractCode === undefined ? undefined : CONTRACT_REFUSALS[contractCode]
  return refused(code ?? SALE_REFUSAL.CONTRACT_REFUSED, `The sale refused the call: ${simulationError}`)
}

function contractCallOf(invocation: xdr.SorobanAuthorizedInvocation) {
  const authorized = invocation.function
  if (authorized.type !== 'sorobanAuthorizedFunctionTypeContractFn') return undefined
  const { contractAddress, functionName, args } = authorized.contractFn
  return {
    contract: Address.fromScAddress(contractAddress).toString(),
    method: functionName.toString(),
    args: args.map((arg) => scValToNative(arg)),
  }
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

function configSettingKey(configSettingId: xdr.ConfigSettingId) {
  return xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId }))
}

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

function eventsOf(resultMeta: string): Array<xdr.ContractEvent> | undefined {
  try {
    const meta = xdr.TransactionMeta.fromXDR(resultMeta, 'base64')
    return meta.type === 'v4' ? meta.v4.operations.flatMap(({ events }) => events) : undefined
  } catch {
    return undefined
  }
}

function buyerEventData(event: xdr.ContractEvent, { sale, buyer, name }: { sale: string; buyer: string; name: string }) {
  if (event.contractId === null) return undefined
  if (Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(event.contractId)).toString() !== sale) return undefined
  const { topics, data } = event.body.v0
  const [eventName, investor] = topics.map((topic) => scValToNative(topic))
  return eventName === name && investor === buyer ? scValToNative(data) : undefined
}

function purchaseIn(event: xdr.ContractEvent, sale: string, buyer: string): PurchaseReceipt | undefined {
  const { tokens, paid } = buyerEventData(event, { sale, buyer, name: PURCHASED_EVENT }) ?? {}
  return typeof tokens === 'bigint' && typeof paid === 'bigint' ? { quotas: tokens, paid } : undefined
}

function refundIn(event: xdr.ContractEvent, sale: string, buyer: string): Omit<RefundReceipt, 'chargedReceipts'> | undefined {
  const { tokens, paid, reason } = buyerEventData(event, { sale, buyer, name: REFUNDED_EVENT }) ?? {}
  return reason === COOLING_OFF_REASON && typeof tokens === 'bigint' && typeof paid === 'bigint'
    ? { quotas: tokens, paid }
    : undefined
}

function skippedReceiptsIn(event: xdr.ContractEvent, sale: string, buyer: string): Array<number> {
  const { receipts } = buyerEventData(event, { sale, buyer, name: RESTORE_SKIPPED_EVENT }) ?? {}
  return Array.isArray(receipts) ? receipts.filter((receipt) => typeof receipt === 'number') : []
}

export function stellarSale(chainId: StellarChainId, rpc: StellarRpc, address: string): Sale {
  const passphrase = passphraseOf(STELLAR_NETWORK[chainId])

  function simulate(server: Server, operation: xdr.Operation) {
    return simulateOperation(server, passphrase, { source: SIMULATION_SOURCE, operation })
  }

  function entryHashOf(entry: xdr.SorobanAuthorizationEntry, expirationLedger: number) {
    return toHex(hash(buildAuthorizationEntryPreimage(entry, expirationLedger, passphrase).toXDR()))
  }

  async function requestedEntry(
    server: Server,
    operation: xdr.Operation,
    { signer, covers }: { signer: string; covers: (entry: xdr.SorobanAuthorizationEntry) => boolean },
  ): Promise<Result<{ entry: xdr.SorobanAuthorizationEntry; latestLedger: number }, SaleRefusal>> {
    const simulation = await simulate(server, operation)
    if (!Api.isSimulationSuccess(simulation)) return contractRefusal(simulation.error)
    const entries = simulation.result?.auth ?? []
    const [entry] = entries
    if (entry === undefined || entries.length !== 1 || inspectAuthEntry(entry).address !== signer || !covers(entry)) {
      return refused(SALE_REFUSAL.UNEXPECTED_AUTHORIZATION, `The call did not ask ${signer} for one entry covering it`)
    }
    return succeed({ entry, latestLedger: simulation.latestLedger }, `The call asks ${signer} for one entry`)
  }

  function signable(entry: xdr.SorobanAuthorizationEntry, expirationLedger: number) {
    return { entry: entry.toXDR('base64'), entryHash: entryHashOf(entry, expirationLedger), expirationLedger }
  }

  async function authorized(
    server: Server,
    operation: xdr.Operation,
    expirationLedger: number,
  ): Promise<Result<AuthorizedPurchase, SaleRefusal>> {
    const simulation = await simulate(server, operation)
    if (simulation.latestLedger >= expirationLedger) {
      return refused(SALE_REFUSAL.ENTRY_EXPIRED, `The entry expired at ledger ${expirationLedger}`)
    }
    if (!Api.isSimulationSuccess(simulation)) return contractRefusal(simulation.error)
    return succeed({ chainId, invocation: operation.toXDR('base64') }, 'Signed call authorized')
  }

  function treasuryEntryOf(entry: string, treasury: string, method: string): xdr.SorobanAuthorizationEntry | undefined {
    try {
      const unsigned = xdr.SorobanAuthorizationEntry.fromXDR(entry, 'base64')
      return inspectAuthEntry(unsigned).address === treasury && coversCall(unsigned, { sale: address, method, account: treasury })
        ? unsigned
        : undefined
    } catch {
      return undefined
    }
  }

  function closeOperation(treasury: string, auth: Array<xdr.SorobanAuthorizationEntry>) {
    return Operation.invokeContractFunction({ contract: address, function: 'close', args: [scv.address(treasury)], auth })
  }

  function view(server: Server, method: string, args: Array<xdr.ScVal> = []) {
    return simulateRead(server, passphrase, {
      source: SIMULATION_SOURCE,
      operation: Operation.invokeContractFunction({ contract: address, function: method, args }),
    })
  }

  function buyOperation(buyer: string, amount: bigint, auth: Array<xdr.SorobanAuthorizationEntry>) {
    return Operation.invokeContractFunction({
      contract: address,
      function: 'buy',
      args: [scv.address(buyer), scv.i128(amount)],
      auth,
    })
  }

  function refundOperation(account: string, auth: Array<xdr.SorobanAuthorizationEntry>) {
    return Operation.invokeContractFunction({ contract: address, function: 'cooling_off_refund', args: [scv.address(account)], auth })
  }

  async function preparedForOfficers(
    { treasury, validUntil }: { treasury: string; validUntil: number },
    { method, operation }: TreasuryCall,
  ): Promise<Result<PreparedForOfficers, SaleRefusal>> {
    if (!StrKey.isValidEd25519PublicKey(treasury)) {
      return refused(SALE_REFUSAL.INVALID_TREASURY, `${treasury} is not an account address`)
    }
    return onChain(async (server) => {
      const [expiration, requested] = await Promise.all([
        expirationLedgerFor(server, validUntil),
        requestedEntry(server, operation(treasury, []), {
          signer: treasury,
          covers: (entry) => coversCall(entry, { sale: address, method, account: treasury }),
        }),
      ])
      if (!expiration.success) return expiration
      if (!requested.success) return requested
      const { entry, latestLedger } = requested.data
      if (expiration.data <= latestLedger) {
        return refused(SALE_REFUSAL.VALID_UNTIL_PASSED, `The chain reached ledger ${expiration.data} while the ${method} was prepared`)
      }
      return succeed({ chainId, treasury, ...signable(entry, expiration.data) }, `The ${method} is prepared for the officers to sign`)
    })
  }

  async function authorizedByOfficers(
    { treasury, entry, expirationLedger, signatures }: PreparedForOfficers & { signatures: Array<AddressSignature> },
    { method, operation }: TreasuryCall,
  ): Promise<Result<AuthorizedPurchase, SaleRefusal>> {
    const unsigned = treasuryEntryOf(entry, treasury, method)
    if (unsigned === undefined) {
      return refused(SALE_REFUSAL.UNEXPECTED_AUTHORIZATION, `The entry is not ${treasury}'s ${method} on ${address}`)
    }
    const byOfficer = new Map(signatures.map(({ address: signer, signature }) => [signer, signature]))
    let signed: xdr.SorobanAuthorizationEntry
    try {
      const entryHash = entryHashOf(unsigned, expirationLedger)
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
      return authorized(server, operation(treasury, [signed]), expirationLedger)
    })
  }

  const closing: TreasuryCall = { method: 'close', operation: closeOperation }
  const refunding: TreasuryCall = { method: 'cooling_off_refund', operation: refundOperation }

  async function onChain<T>(call: (server: Server) => Promise<Result<T, SaleRefusal>>): Promise<Result<T, SaleRefusal>> {
    try {
      return await rpc((server, served) =>
        toHex(hash(served)) === chainId
          ? call(server)
          : Promise.resolve(refused(SALE_REFUSAL.CHAIN_MISMATCH, `The client serves network "${served}", not chain ${chainId}`)),
      )
    } catch (error) {
      if (error instanceof SorobanSimulationError) return contractRefusal(error.message)
      if (error instanceof StellarChainMismatchError) return refused(SALE_REFUSAL.CHAIN_MISMATCH, error.message)
      return refused(SALE_REFUSAL.CHAIN_UNAVAILABLE, `The chain did not answer: ${String(error)}`)
    }
  }

  return {
    buy: async ({ buyer, amount }) => {
      if (!StrKey.isValidEd25519PublicKey(buyer)) {
        return refused(SALE_REFUSAL.INVALID_BUYER, `${buyer} is not an account address`)
      }
      return onChain(async (server) => {
        const requested = await requestedEntry(server, buyOperation(buyer, amount, []), {
          signer: buyer,
          covers: (entry) => coversPurchase(entry, { sale: address, buyer, amount }),
        })
        if (!requested.success) return requested
        const { entry, latestLedger } = requested.data
        return succeed(
          { chainId, buyer, amount, ...signable(entry, latestLedger + ENTRY_LIFETIME_LEDGERS) },
          'Purchase prepared for the buyer to sign',
        )
      })
    },

    async authorize({ prepared: { buyer, amount, entry, expirationLedger }, signature }) {
      let signed: xdr.SorobanAuthorizationEntry
      try {
        signed = await authorizeEntry(
          xdr.SorobanAuthorizationEntry.fromXDR(entry, 'base64'),
          async () => ({ signature: fromHex(signature), publicKey: buyer }),
          expirationLedger,
          passphrase,
          buyer,
        )
      } catch (error) {
        return refused(SALE_REFUSAL.SIGNATURE_MISMATCH, `The signature is not of the entry: ${String(error)}`)
      }
      return onChain((server) => authorized(server, buyOperation(buyer, amount, [signed]), expirationLedger))
    },

    close: ({ treasury, validUntil }) => preparedForOfficers({ treasury, validUntil }, closing),

    authorizeClose: ({ prepared, signatures }) => authorizedByOfficers({ ...prepared, signatures }, closing),

    purchaseReceipt({ buyer, transaction }) {
      const events = eventsOf(transaction.resultMeta)
      if (events === undefined) return refused(SALE_REFUSAL.UNREADABLE_TRANSACTION, 'The settled transaction could not be read')
      const purchase = events.map((event) => purchaseIn(event, address, buyer)).find((found) => found !== undefined)
      return purchase === undefined
        ? refused(SALE_REFUSAL.PURCHASE_NOT_FOUND, `No purchase by ${buyer} in this transaction`)
        : succeed(purchase, 'Purchase read from its event')
    },

    refundReceipt({ buyer, transaction }) {
      const events = eventsOf(transaction.resultMeta)
      if (events === undefined) return refused(SALE_REFUSAL.UNREADABLE_TRANSACTION, 'The settled transaction could not be read')
      const refund = events.map((event) => refundIn(event, address, buyer)).find((found) => found !== undefined)
      if (refund === undefined) return refused(SALE_REFUSAL.REFUND_NOT_FOUND, `No cooling-off refund to ${buyer} in this transaction`)
      const chargedReceipts = events.flatMap((event) => skippedReceiptsIn(event, address, buyer))
      return succeed({ ...refund, chargedReceipts }, 'Refund read from its events')
    },

    read: () =>
      onChain(async (server) => {
        const [state, config, accounting, contracts, finalizableAt] = await Promise.all([
          view(server, 'state'),
          view(server, 'config'),
          view(server, 'accounting'),
          view(server, 'contracts'),
          view(server, 'finalizable_at'),
        ])
        const sale = saleViewOf(state, config, accounting, contracts, finalizableAt)
        return sale === undefined
          ? refused(SALE_REFUSAL.UNEXPECTED_RESPONSE, `${address} did not answer like a sale`)
          : succeed(sale, 'Sale read from the chain')
      }),

    investments: async ({ buyer }) => {
      if (!StrKey.isValidEd25519PublicKey(buyer)) {
        return refused(SALE_REFUSAL.INVALID_BUYER, `${buyer} is not an account address`)
      }
      return onChain(async (server) => {
        const [reservation, config] = await Promise.all([view(server, 'reservation', [scv.address(buyer)]), view(server, 'config')])
        const investments = investmentsOf(reservation, config)
        return investments === undefined
          ? refused(SALE_REFUSAL.UNEXPECTED_RESPONSE, `${address} did not answer like a sale`)
          : succeed(investments, `Investments of ${buyer} read from the chain`)
      })
    },

    coolingOffRefund: async ({ buyer }) => {
      if (!StrKey.isValidEd25519PublicKey(buyer)) {
        return refused(SALE_REFUSAL.INVALID_BUYER, `${buyer} is not an account address`)
      }
      return onChain(async (server) => {
        const requested = await requestedEntry(server, refundOperation(buyer, []), {
          signer: buyer,
          covers: (entry) => coversCall(entry, { sale: address, method: 'cooling_off_refund', account: buyer }),
        })
        if (!requested.success) return requested
        const { entry, latestLedger } = requested.data
        return succeed(
          { chainId, buyer, ...signable(entry, latestLedger + ENTRY_LIFETIME_LEDGERS) },
          'Refund prepared for the buyer to sign',
        )
      })
    },

    async authorizeRefund({ prepared: { buyer, entry, expirationLedger }, signature }) {
      let signed: xdr.SorobanAuthorizationEntry
      try {
        signed = await authorizeEntry(
          xdr.SorobanAuthorizationEntry.fromXDR(entry, 'base64'),
          async () => ({ signature: fromHex(signature), publicKey: buyer }),
          expirationLedger,
          passphrase,
          buyer,
        )
      } catch (error) {
        return refused(SALE_REFUSAL.SIGNATURE_MISMATCH, `The signature is not of the entry: ${String(error)}`)
      }
      return onChain((server) => authorized(server, refundOperation(buyer, [signed]), expirationLedger))
    },

    treasuryCoolingOffRefund: ({ treasury, validUntil }) => preparedForOfficers({ treasury, validUntil }, refunding),

    authorizeTreasuryRefund: ({ prepared, signatures }) => authorizedByOfficers({ ...prepared, signatures }, refunding),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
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
