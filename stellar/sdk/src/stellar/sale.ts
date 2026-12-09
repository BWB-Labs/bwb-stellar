import { Operation, scValToNative, StrKey, xdr } from '@stellar/stellar-sdk/base'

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
import { contractCallOf, contractCalls, emittedBy, eventsOf, isRecord, TOKEN_CONTRACT_REFUSALS } from './contract-calls.js'
import type { StellarChainId, StellarRpc } from './network.js'
import { scv } from './soroban.js'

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
  if (!emittedBy(event, sale)) return undefined
  const { topics, data } = event.body.v0
  const [name, investor] = topics.map((topic) => scValToNative(topic))
  if (name !== PURCHASED_EVENT || investor !== buyer) return undefined
  const { tokens, paid } = scValToNative(data)
  return typeof tokens === 'bigint' && typeof paid === 'bigint' ? { quotas: tokens, paid } : undefined
}

export function stellarSale(chainId: StellarChainId, rpc: StellarRpc, address: string): Sale {
  const { refused, onChain, view, prepareEntry, authorize } = contractCalls({
    chainId,
    rpc,
    contract: 'sale',
    codes: SALE_REFUSAL,
    contractRefusals: CONTRACT_REFUSALS,
  })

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
        const [state, config, accounting, contracts] = await Promise.all(
          ['state', 'config', 'accounting', 'contracts'].map((method) =>
            view(server, Operation.invokeContractFunction({ contract: address, function: method, args: [] })),
          ),
        )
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
