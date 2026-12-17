import type { StellarChainId } from './stellar/network.js'
import type { Result } from './result.js'
import type { AddressSignature } from './stellar/signing.js'

export const SALE_REFUSAL = {
  CHAIN_NOT_CONFIGURED: 'chainNotConfigured',
  CHAIN_NOT_SUPPORTED: 'chainNotSupported',
  CHAIN_MISMATCH: 'chainMismatch',
  CHAIN_UNAVAILABLE: 'chainUnavailable',
  INVALID_BUYER: 'invalidBuyer',
  INVALID_TREASURY: 'invalidTreasury',
  INVESTOR_NOT_ENABLED: 'investorNotEnabled',
  ALLOCATION_EXCEEDED: 'allocationExceeded',
  TOO_MANY_RECEIPTS: 'tooManyReceipts',
  SALE_NOT_ACTIVE: 'saleNotActive',
  BELOW_MINIMUM: 'belowMinimum',
  NOT_WHOLE_QUOTAS: 'notWholeQuotas',
  EXCEEDS_SUPPLY: 'exceedsSupply',
  TOO_MANY_PURCHASES: 'tooManyPurchases',
  INSUFFICIENT_BALANCE: 'insufficientBalance',
  BALANCE_FROZEN: 'balanceFrozen',
  TRUSTLINE_MISSING: 'trustlineMissing',
  ENTRY_EXPIRED: 'entryExpired',
  VALID_UNTIL_PASSED: 'validUntilPassed',
  VALID_UNTIL_TOO_LATE: 'validUntilTooLate',
  SIGNATURE_MISMATCH: 'signatureMismatch',
  BELOW_THRESHOLD: 'belowThreshold',
  UNEXPECTED_AUTHORIZATION: 'unexpectedAuthorization',
  UNEXPECTED_RESPONSE: 'unexpectedResponse',
  UNREADABLE_TRANSACTION: 'unreadableTransaction',
  PURCHASE_NOT_FOUND: 'purchaseNotFound',
  COOLING_OFF_CLOSED: 'coolingOffClosed',
  NOTHING_RESERVED: 'nothingReserved',
  SALE_DECIDED: 'saleDecided',
  REFUND_NOT_FOUND: 'refundNotFound',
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

export type PreparedPurchase = {
  chainId: StellarChainId
  buyer: string
  amount: bigint
  entry: string
  entryHash: string
  expirationLedger: number
}

export type PreparedClose = {
  chainId: StellarChainId
  treasury: string
  entry: string
  entryHash: string
  expirationLedger: number
}

export type AuthorizedPurchase = {
  chainId: StellarChainId
  invocation: string
}

export type AuthorizedClose = AuthorizedPurchase

export type SettledTransaction = {
  chainId: StellarChainId
  resultMeta: string
}

export type PurchaseReceipt = {
  quotas: bigint
  paid: bigint
}

export type Investment = {
  receipt: number
  quotas: bigint
  paid: bigint
  purchasedAt: number
  refundableUntil: number
}

export type PreparedRefund = {
  chainId: StellarChainId
  buyer: string
  entry: string
  entryHash: string
  expirationLedger: number
}

export type PreparedTreasuryRefund = {
  chainId: StellarChainId
  treasury: string
  entry: string
  entryHash: string
  expirationLedger: number
}

export type AuthorizedRefund = AuthorizedPurchase

export type RefundReceipt = {
  quotas: bigint
  paid: bigint
  chargedReceipts: Array<number>
}

export type SaleView = {
  state: SaleState
  finalizableAt?: number
  pricePerQuota: bigint
  supply: bigint
  soldQuotas: bigint
  raised: bigint
  paymentAsset: string
}

export type Sale = {
  buy(purchase: { buyer: string; amount: bigint }): Promise<Result<PreparedPurchase, SaleRefusal>>
  authorize(signed: { prepared: PreparedPurchase; signature: string }): Promise<Result<AuthorizedPurchase, SaleRefusal>>
  close(closing: { treasury: string; validUntil: number }): Promise<Result<PreparedClose, SaleRefusal>>
  authorizeClose(signed: { prepared: PreparedClose; signatures: Array<AddressSignature> }): Promise<Result<AuthorizedClose, SaleRefusal>>
  purchaseReceipt(settled: { buyer: string; transaction: SettledTransaction }): Result<PurchaseReceipt, SaleRefusal>
  read(): Promise<Result<SaleView, SaleRefusal>>
  investments(holder: { buyer: string }): Promise<Result<Array<Investment>, SaleRefusal>>
  coolingOffRefund(refund: { buyer: string }): Promise<Result<PreparedRefund, SaleRefusal>>
  authorizeRefund(signed: { prepared: PreparedRefund; signature: string }): Promise<Result<AuthorizedRefund, SaleRefusal>>
  treasuryCoolingOffRefund(refund: { treasury: string; validUntil: number }): Promise<Result<PreparedTreasuryRefund, SaleRefusal>>
  authorizeTreasuryRefund(signed: {
    prepared: PreparedTreasuryRefund
    signatures: Array<AddressSignature>
  }): Promise<Result<AuthorizedRefund, SaleRefusal>>
  refundReceipt(settled: { buyer: string; transaction: SettledTransaction }): Result<RefundReceipt, SaleRefusal>
}
