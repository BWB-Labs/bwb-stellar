import type { StellarChainId } from './stellar/network.js'

/** Refusals of any chain call: the SDK's chain configuration and the chain's answer. */
export const CHAIN_REFUSAL = {
  CHAIN_NOT_CONFIGURED: 'chainNotConfigured',
  CHAIN_NOT_SUPPORTED: 'chainNotSupported',
  CHAIN_MISMATCH: 'chainMismatch',
  CHAIN_UNAVAILABLE: 'chainUnavailable',
} as const

export type ChainRefusal = { code: (typeof CHAIN_REFUSAL)[keyof typeof CHAIN_REFUSAL] }

/** Refusals of a token transfer a contract call makes. */
export const TOKEN_REFUSAL = {
  INSUFFICIENT_BALANCE: 'insufficientBalance',
  BALANCE_FROZEN: 'balanceFrozen',
  TRUSTLINE_MISSING: 'trustlineMissing',
} as const

/**
 * An authorization entry prepared for its signer: they sign `entryHash`, which commits to
 * `entry` and `expirationLedger` on `chainId`.
 */
export type PreparedEntry = {
  chainId: StellarChainId
  entry: string
  entryHash: string
  expirationLedger: number
}

export type SettledTransaction = {
  chainId: StellarChainId
  resultMeta: string
}
