import { CHAIN_REFUSAL, TOKEN_REFUSAL, type PreparedEntry } from './chain-call.js'
import type { Result } from './result.js'
import { UNPAYABLE_REASON } from './sale.js'
import type { StellarChainId } from './stellar/network.js'
import type { AddressSignature } from './stellar/signing.js'

export const DISTRIBUTOR_REFUSAL = {
  ...CHAIN_REFUSAL,
  ...TOKEN_REFUSAL,
  INVALID_TREASURY: 'invalidTreasury',
  NOT_OWNER: 'notOwner',
  INVALID_AMOUNT: 'invalidAmount',
  NO_SUPPLY: 'noSupply',
  AMOUNT_TOO_LARGE: 'amountTooLarge',
  PAUSED: 'paused',
  INVALID_HOLDER: 'invalidHolder',
  CLAIM_TOO_LARGE: 'claimTooLarge',
  VALID_UNTIL_PASSED: 'validUntilPassed',
  VALID_UNTIL_TOO_LATE: 'validUntilTooLate',
  ENTRY_EXPIRED: 'entryExpired',
  ENTRY_USED: 'entryUsed',
  SIGNATURE_MISMATCH: 'signatureMismatch',
  BELOW_THRESHOLD: 'belowThreshold',
  UNEXPECTED_AUTHORIZATION: 'unexpectedAuthorization',
  UNEXPECTED_RESPONSE: 'unexpectedResponse',
  CONTRACT_REFUSED: 'contractRefused',
} as const

export type DistributorRefusalCode = (typeof DISTRIBUTOR_REFUSAL)[keyof typeof DISTRIBUTOR_REFUSAL]

export type DistributorRefusal = { code: DistributorRefusalCode }

/** Why a claim would pass over a holder who has something to receive. */
export const UNCLAIMABLE_REASON = {
  ...UNPAYABLE_REASON,
  WHITELISTED: 'whitelisted',
  DISTRIBUTOR_SHORT: 'distributorShort',
} as const

export type UnclaimableReason = (typeof UNCLAIMABLE_REASON)[keyof typeof UNCLAIMABLE_REASON]

export type PreparedHoldingsDeposit = PreparedEntry & {
  treasury: string
  amount: bigint
  paymentAsset: string
}

export type AuthorizedHoldingsDeposit = {
  chainId: StellarChainId
  invocation: string
}

export type ClaimBatch = {
  chainId: StellarChainId
  holders: Array<string>
  invocation: string
}

export type ClaimPlan = {
  batches: Array<ClaimBatch>
  nothingToClaim: Array<string>
  unclaimable: Array<{ holder: string; reason: UnclaimableReason }>
}

/** Pays an offering's returns to whoever holds its quotas: its owner deposits, anyone sends the claims. */
export type HoldingsDistributor = {
  deposit(deposit: { treasury: string; amount: bigint; validUntil: number }): Promise<Result<PreparedHoldingsDeposit, DistributorRefusal>>
  authorizeDeposit(signed: {
    prepared: PreparedHoldingsDeposit
    signatures: Array<AddressSignature>
  }): Promise<Result<AuthorizedHoldingsDeposit, DistributorRefusal>>
  claim(claim: { holders: Array<string> }): Promise<Result<ClaimPlan, DistributorRefusal>>
}
