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

import { succeed } from '../result.js'
import {
  SALE_REFUSAL,
  SALE_STATE,
  type PurchaseReceipt,
  type Sale,
  type SaleRefusalCode,
  type SaleState,
  type SaleView,
} from '../sale.js'
import {
  contractCallOf,
  contractCalls,
  ENTRY_LIFETIME_LEDGERS,
  eventsOf,
  isRecord,
  SIMULATION_SOURCE,
  TOKEN_CONTRACT_REFUSALS,
} from './contract-calls.js'
import { passphraseOf, STELLAR_NETWORK, type StellarChainId, type StellarRpc } from './network.js'
import { fromHex, toHex } from './signing.js'
import { scv, simulateOperation, simulateRead } from './soroban.js'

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

function purchaseIn(event: xdr.ContractEvent, sale: string, buyer: string): PurchaseReceipt | undefined {
  if (event.contractId === null) return undefined
  if (Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(event.contractId)).toString() !== sale) return undefined
  const { topics, data } = event.body.v0
  const [name, investor] = topics.map((topic) => scValToNative(topic))
  if (name !== PURCHASED_EVENT || investor !== buyer) return undefined
  const { tokens, paid } = scValToNative(data)
  return typeof tokens === 'bigint' && typeof paid === 'bigint' ? { quotas: tokens, paid } : undefined
}

export function stellarSale(chainId: StellarChainId, rpc: StellarRpc, address: string): Sale {
  const passphrase = passphraseOf(STELLAR_NETWORK[chainId])
  const { refused, contractRefusal, onChain } = contractCalls({
    chainId,
    rpc,
    contract: 'sale',
    codes: SALE_REFUSAL,
    contractRefusals: CONTRACT_REFUSALS,
  })

  function simulate(server: Server, operation: xdr.Operation) {
    return simulateOperation(server, passphrase, { source: SIMULATION_SOURCE, operation })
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
        const simulation = await simulate(server, buyOperation(buyer, amount, []))
        if (!Api.isSimulationSuccess(simulation)) return contractRefusal(simulation.error)
        const entries = simulation.result?.auth ?? []
        const [entry] = entries
        if (
          entry === undefined ||
          entries.length !== 1 ||
          inspectAuthEntry(entry).address !== buyer ||
          !coversPurchase(entry, { sale: address, buyer, amount })
        ) {
          return refused(SALE_REFUSAL.UNEXPECTED_AUTHORIZATION, 'The purchase did not ask the buyer for one entry covering it')
        }
        const expirationLedger = simulation.latestLedger + ENTRY_LIFETIME_LEDGERS
        return succeed(
          {
            chainId,
            buyer,
            amount,
            entry: entry.toXDR('base64'),
            entryHash: toHex(hash(buildAuthorizationEntryPreimage(entry, expirationLedger, passphrase).toXDR())),
            expirationLedger,
          },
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
      const operation = buyOperation(buyer, amount, [signed])
      return onChain(async (server) => {
        const simulation = await simulate(server, operation)
        if (simulation.latestLedger >= expirationLedger) {
          return refused(SALE_REFUSAL.ENTRY_EXPIRED, `The entry expired at ledger ${expirationLedger}`)
        }
        if (!Api.isSimulationSuccess(simulation)) return contractRefusal(simulation.error)
        return succeed({ chainId, invocation: operation.toXDR('base64') }, 'Purchase authorized')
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
        const view = (method: string) =>
          simulateRead(server, passphrase, {
            source: SIMULATION_SOURCE,
            operation: Operation.invokeContractFunction({ contract: address, function: method, args: [] }),
          })
        const [state, config, accounting, contracts] = await Promise.all([
          view('state'),
          view('config'),
          view('accounting'),
          view('contracts'),
        ])
        const sale = saleViewOf(state, config, accounting, contracts)
        return sale === undefined
          ? refused(SALE_REFUSAL.UNEXPECTED_RESPONSE, `${address} did not answer like a sale`)
          : succeed(sale, 'Sale read from the chain')
      }),
  }
}

function saleViewOf(state: unknown, config: unknown, accounting: unknown, contracts: unknown): SaleView | undefined {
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
    typeof paymentAsset !== 'string'
  ) {
    return undefined
  }
  return { state: saleState, pricePerQuota: price, supply, soldQuotas, raised, paymentAsset }
}
