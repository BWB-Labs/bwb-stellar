import { CHAIN_REFUSAL, TOKEN_REFUSAL, type PreparedEntry, type SettledTransaction } from './chain-call.js'
import type { Result } from './result.js'
import type { StellarChainId } from './stellar/network.js'
import type { AddressSignature } from './stellar/signing.js'

export const SALE_REFUSAL = {
  ...CHAIN_REFUSAL,
  ...TOKEN_REFUSAL,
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
  SALE_NOT_FAILED: 'saleNotFailed',
  REFUND_NOT_FOUND: 'refundNotFound',
  INVALID_RECEIPTS: 'invalidReceipts',
  UNKNOWN_RECEIPT: 'unknownReceipt',
  SALE_NOT_CLOSING: 'saleNotClosing',
  COOLING_OFF_OPEN: 'coolingOffOpen',
  QUOTAS_MISSING: 'quotasMissing',
  PAUSED: 'paused',
  FINALIZE_NOT_FOUND: 'finalizeNotFound',
  SALE_NOT_SUCCESSFUL: 'saleNotSuccessful',
  SALE_NOT_WHITELISTED: 'saleNotWhitelisted',
  INVALID_PAYOUTS: 'invalidPayouts',
  TOO_MANY_PAYEES: 'tooManyPayees',
  EXCEEDS_WITHDRAWABLE: 'exceedsWithdrawable',
  UNPAYABLE_PAYEES: 'unpayablePayees',
  PAYOUT_NOT_FOUND: 'payoutNotFound',
  CONTRACT_REFUSED: 'contractRefused',
} as const

export type SaleRefusalCode = (typeof SALE_REFUSAL)[keyof typeof SALE_REFUSAL]

/** Every refusal names its code; one that names payees who cannot be paid also lists them, with the reason. */
export type SaleRefusal =
  | { code: Exclude<SaleRefusalCode, typeof SALE_REFUSAL.UNPAYABLE_PAYEES> }
  | { code: typeof SALE_REFUSAL.UNPAYABLE_PAYEES; unpayable: Array<UnpayablePayee> }

export const SALE_STATE = {
  PREPARING: 'preparing',
  ACTIVE: 'active',
  CLOSING: 'closing',
  SUCCESSFUL: 'successful',
  FAILED: 'failed',
} as const

export type SaleState = (typeof SALE_STATE)[keyof typeof SALE_STATE]

export type Purchase = {
  buyer: string
  amount: bigint
}

export type TreasuryPurchase = {
  treasury: string
  amount: bigint
  validUntil: number
}

export type PreparedPurchase = PreparedEntry & {
  buyer: string
  amount: bigint
}

export type PreparedTreasuryPurchase = PreparedEntry & {
  treasury: string
  amount: bigint
}

export type SignedPurchase = {
  prepared: PreparedPurchase
  signature: string
}

export type SignedTreasuryPurchase = {
  prepared: PreparedTreasuryPurchase
  signatures: Array<AddressSignature>
}

export type PreparedClose = {
  chainId: StellarChainId
  treasury: string
  entry: string
  entryHash: string
  expirationLedger: number
}

export type PreparedCancel = PreparedEntry & { treasury: string }

export type AuthorizedPurchase = {
  chainId: StellarChainId
  invocation: string
}

export type AuthorizedClose = AuthorizedPurchase

export type AuthorizedCancel = AuthorizedPurchase

export type AuthorizedFinalize = AuthorizedPurchase

export type FinalizeReceipt = { burned: bigint }

export type ReleaseBatch = AuthorizedPurchase & { buyers: Array<string> }

export type ReleaseReceipt = { buyer: string; quotas: bigint; paid: bigint }

export type PayoutLeg = { payee: string; amount: bigint }

export type PreparedPayout = PreparedEntry & { treasury: string; legs: Array<PayoutLeg> }

export type AuthorizedPayout = AuthorizedPurchase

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

export type Refund = {
  buyer: string
}

export type TreasuryRefund = {
  treasury: string
  validUntil: number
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

export type SignedRefund = {
  prepared: PreparedRefund
  signature: string
}

export type SignedTreasuryRefund = {
  prepared: PreparedTreasuryRefund
  signatures: Array<AddressSignature>
}

export type PreparedTokenizerRefund = PreparedTreasuryRefund & {
  buyer: string
  receipts: Array<number>
}

export type AuthorizedRefund = AuthorizedPurchase

export type RefundReceipt = {
  quotas: bigint
  paid: bigint
  receipts: Array<number>
  chargedReceipts: Array<number>
}

export type FailedSaleRefundReceipt = RefundReceipt & { buyer: string }

export type SettledRefund = {
  buyer: string
  transaction: SettledTransaction
}

export type SettledFailedSaleRefund = {
  buyers: Array<string>
  transaction: SettledTransaction
}

export const UNPAYABLE_REASON = {
  TRUSTLINE_MISSING: TOKEN_REFUSAL.TRUSTLINE_MISSING,
  BALANCE_FROZEN: TOKEN_REFUSAL.BALANCE_FROZEN,
  TRUSTLINE_LIMIT_EXCEEDED: 'trustlineLimitExceeded',
} as const

export type UnpayableReason = (typeof UNPAYABLE_REASON)[keyof typeof UNPAYABLE_REASON]

export type UnpayablePayee = { payee: string; reason: UnpayableReason }

export type FailedSaleRefund = {
  batches: Array<AuthorizedRefund & { buyers: Array<string> }>
  unpayable: Array<{ buyer: string; reason: UnpayableReason }>
}

export type SaleView = {
  state: SaleState
  finalizableAt?: number
  pricePerQuota: bigint
  supply: bigint
  soldQuotas: bigint
  releasedQuotas: bigint
  raised: bigint
  withdrawable: bigint
  paymentAsset: string
}

export type Sale = {
  buy(purchase: TreasuryPurchase): Promise<Result<PreparedTreasuryPurchase, SaleRefusal>>
  buy(purchase: Purchase): Promise<Result<PreparedPurchase, SaleRefusal>>
  authorize(signed: SignedPurchase | SignedTreasuryPurchase): Promise<Result<AuthorizedPurchase, SaleRefusal>>
  close(closing: { treasury: string; validUntil: number }): Promise<Result<PreparedClose, SaleRefusal>>
  authorizeClose(signed: { prepared: PreparedClose; signatures: Array<AddressSignature> }): Promise<Result<AuthorizedClose, SaleRefusal>>
  cancel(cancelling: { treasury: string; validUntil: number }): Promise<Result<PreparedCancel, SaleRefusal>>
  authorizeCancel(signed: { prepared: PreparedCancel; signatures: Array<AddressSignature> }): Promise<Result<AuthorizedCancel, SaleRefusal>>
  purchaseReceipt(settled: { buyer: string; transaction: SettledTransaction }): Result<PurchaseReceipt, SaleRefusal>
  read(): Promise<Result<SaleView, SaleRefusal>>
  investments(holder: { buyer: string }): Promise<Result<Array<Investment>, SaleRefusal>>
  coolingOffRefund(refund: TreasuryRefund): Promise<Result<PreparedTreasuryRefund, SaleRefusal>>
  coolingOffRefund(refund: Refund): Promise<Result<PreparedRefund, SaleRefusal>>
  authorizeRefund(signed: SignedRefund | SignedTreasuryRefund): Promise<Result<AuthorizedRefund, SaleRefusal>>
  refundReceipt(settled: SettledFailedSaleRefund): Result<Array<FailedSaleRefundReceipt>, SaleRefusal>
  refundReceipt(settled: SettledRefund): Result<RefundReceipt, SaleRefusal>
  tokenizerRefund(refund: {
    treasury: string
    buyer: string
    receipts: Array<number>
    validUntil: number
  }): Promise<Result<PreparedTokenizerRefund, SaleRefusal>>
  authorizeTokenizerRefund(signed: {
    prepared: PreparedTokenizerRefund
    signatures: Array<AddressSignature>
  }): Promise<Result<AuthorizedRefund, SaleRefusal>>
  tokenizerRefundReceipt(settled: { buyer: string; transaction: SettledTransaction }): Result<RefundReceipt, SaleRefusal>
  failedSaleRefund(refund: { buyers: Array<string> }): Promise<Result<FailedSaleRefund, SaleRefusal>>
  finalize(): Promise<Result<AuthorizedFinalize, SaleRefusal>>
  finalizeReceipt(settled: { transaction: SettledTransaction }): Result<FinalizeReceipt, SaleRefusal>
  release(release: { buyers: Array<string> }): Promise<Result<Array<ReleaseBatch>, SaleRefusal>>
  releaseReceipt(settled: { transaction: SettledTransaction }): Result<Array<ReleaseReceipt>, SaleRefusal>
  payout(payout: { treasury: string; legs: Array<PayoutLeg>; validUntil: number }): Promise<Result<PreparedPayout, SaleRefusal>>
  authorizePayout(signed: { prepared: PreparedPayout; signatures: Array<AddressSignature> }): Promise<Result<AuthorizedPayout, SaleRefusal>>
  payoutReceipt(settled: { transaction: SettledTransaction }): Result<Array<PayoutLeg>, SaleRefusal>
}
