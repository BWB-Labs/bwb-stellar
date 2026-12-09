import { CHAIN_REFUSAL, TOKEN_REFUSAL, type PreparedEntry, type SettledTransaction } from './chain-call.js'
import type { Result } from './result.js'
import type { StellarChainId } from './stellar/network.js'

export const SALE_REFUSAL = {
  ...CHAIN_REFUSAL,
  ...TOKEN_REFUSAL,
  INVALID_BUYER: 'invalidBuyer',
  INVESTOR_NOT_ENABLED: 'investorNotEnabled',
  ALLOCATION_EXCEEDED: 'allocationExceeded',
  TOO_MANY_RECEIPTS: 'tooManyReceipts',
  SALE_NOT_ACTIVE: 'saleNotActive',
  NOT_WHOLE_QUOTAS: 'notWholeQuotas',
  EXCEEDS_SUPPLY: 'exceedsSupply',
  TOO_MANY_PURCHASES: 'tooManyPurchases',
  ENTRY_EXPIRED: 'entryExpired',
  SIGNATURE_MISMATCH: 'signatureMismatch',
  UNEXPECTED_AUTHORIZATION: 'unexpectedAuthorization',
  UNEXPECTED_RESPONSE: 'unexpectedResponse',
  UNREADABLE_TRANSACTION: 'unreadableTransaction',
  PURCHASE_NOT_FOUND: 'purchaseNotFound',
  CONTRACT_REFUSED: 'contractRefused',
} as const

export type SaleRefusalCode = (typeof SALE_REFUSAL)[keyof typeof SALE_REFUSAL]

export type SaleRefusal = { code: SaleRefusalCode }

export const SALE_STATE = {
  PREPARING: 'preparing',
  ACTIVE: 'active',
  CLOSING: 'closing',
  SUCCESSFUL: 'successful',
  FAILED: 'failed',
} as const

export type SaleState = (typeof SALE_STATE)[keyof typeof SALE_STATE]

export type PreparedPurchase = PreparedEntry & {
  buyer: string
  amount: bigint
}

export type AuthorizedPurchase = {
  chainId: StellarChainId
  invocation: string
}

export type PurchaseReceipt = {
  quotas: bigint
  paid: bigint
}

export type SaleView = {
  state: SaleState
  pricePerQuota: bigint
  supply: bigint
  soldQuotas: bigint
  raised: bigint
  paymentAsset: string
}

export type Sale = {
  buy(purchase: { buyer: string; amount: bigint }): Promise<Result<PreparedPurchase, SaleRefusal>>
  authorize(signed: { prepared: PreparedPurchase; signature: string }): Promise<Result<AuthorizedPurchase, SaleRefusal>>
  purchaseReceipt(settled: { buyer: string; transaction: SettledTransaction }): Result<PurchaseReceipt, SaleRefusal>
  read(): Promise<Result<SaleView, SaleRefusal>>
}
