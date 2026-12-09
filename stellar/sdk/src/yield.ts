import { CHAIN_REFUSAL, TOKEN_REFUSAL, type PreparedEntry, type SettledTransaction } from './chain-call.js'
import { refuse, succeed, type Result } from './result.js'
import type { StellarChainId } from './stellar/network.js'

export const YIELD_REFUSAL = {
  ...CHAIN_REFUSAL,
  ...TOKEN_REFUSAL,
  INVALID_OWNER: 'invalidOwner',
  INVALID_AMOUNT: 'invalidAmount',
  UNSUPPORTED_VAULT: 'unsupportedVault',
  NOTHING_TO_WITHDRAW: 'nothingToWithdraw',
  ENTRY_EXPIRED: 'entryExpired',
  SIGNATURE_MISMATCH: 'signatureMismatch',
  UNEXPECTED_AUTHORIZATION: 'unexpectedAuthorization',
  UNREADABLE_TRANSACTION: 'unreadableTransaction',
  RECEIPT_NOT_FOUND: 'receiptNotFound',
  HISTORY_TOO_SHORT: 'historyTooShort',
  STALE_READING: 'staleReading',
  NO_SHARE_PRICE: 'noSharePrice',
  CONTRACT_REFUSED: 'contractRefused',
} as const

export type YieldRefusalCode = (typeof YIELD_REFUSAL)[keyof typeof YIELD_REFUSAL]

export type YieldRefusal = { code: YieldRefusalCode }

export const YIELD_OPERATION = {
  DEPOSIT: 'deposit',
  WITHDRAW: 'withdraw',
} as const

export type YieldOperation = (typeof YIELD_OPERATION)[keyof typeof YIELD_OPERATION]

/**
 * The latest ledger when a read began, and its close time in Unix seconds. The values read come
 * from this ledger or a newer one, so the data is at least this fresh.
 */
export type Reading = { ledger: number; closeTime: number }

type Prepared = PreparedEntry & { owner: string }

export type PreparedDeposit = Prepared & { operation: typeof YIELD_OPERATION.DEPOSIT; amount: bigint }

/** Burns every share the owner holds; `minAmountOut` is 0.5% below the simulated value. */
export type PreparedWithdraw = Prepared & {
  operation: typeof YIELD_OPERATION.WITHDRAW
  shares: bigint
  minAmountOut: bigint
}

export type PreparedYieldOperation = PreparedDeposit | PreparedWithdraw

export type AuthorizedYieldOperation = {
  chainId: StellarChainId
  invocation: string
}

/** What a settled deposit or withdraw moved, in the asset's smallest unit and in shares. */
export type YieldReceipt = {
  operation: YieldOperation
  amount: bigint
  shares: bigint
}

export type YieldPosition = Reading & {
  shares: bigint
  value: bigint
}

export type YieldStrategy = {
  address: string
  name: string
  paused: boolean
}

export type VaultView = Reading & {
  asset: string
  assetDecimals: number
  /** Asset units per whole share (10^7 share units), rounded down; undefined while no share exists. */
  sharePrice: bigint | undefined
  totalShares: bigint
  totalFunds: bigint
  investedFunds: bigint
  fees: { vaultBps: number; protocolBps: number }
  strategies: Array<YieldStrategy>
  /** True when any strategy is paused. */
  paused: boolean
}

/** A share price and when it was read; undefined while the vault has no shares, as `read` reports it. */
export type SharePriceReading = { sharePrice: bigint | undefined; closeTime: number }

export type Yield = {
  deposit(request: { owner: string; amount: bigint }): Promise<Result<PreparedDeposit, YieldRefusal>>
  withdraw(request: { owner: string }): Promise<Result<PreparedWithdraw, YieldRefusal>>
  authorize(signed: {
    prepared: PreparedYieldOperation
    signature: string
  }): Promise<Result<AuthorizedYieldOperation, YieldRefusal>>
  receipt(settled: { owner: string; transaction: SettledTransaction }): Result<YieldReceipt, YieldRefusal>
  position(request: { owner: string }): Promise<Result<YieldPosition, YieldRefusal>>
  read(): Promise<Result<VaultView, YieldRefusal>>
  accruedYield: typeof accruedYield
  annualYield: typeof annualYield
}

export const SHARE_UNIT = 10_000_000n
const DAY_SECONDS = 86_400
const YEAR_SECONDS = 365 * DAY_SECONDS
const MAX_READING_AGE_SECONDS = 2 * DAY_SECONDS

/** Asset units per whole share (10^7 share units), rounded down; undefined while no share exists. */
export function sharePriceOf(totalFunds: bigint, totalShares: bigint): bigint | undefined {
  return totalShares > 0n ? (totalFunds * SHARE_UNIT) / totalShares : undefined
}

/**
 * Current value minus everything deposited since the last withdraw. Receipts are in the order
 * they settled. Negative when the position lost value.
 */
export function accruedYield({ value, receipts }: { value: bigint; receipts: Array<YieldReceipt> }): bigint {
  let deposited = 0n
  for (const { operation, amount } of receipts) {
    deposited = operation === YIELD_OPERATION.WITHDRAW ? 0n : deposited + amount
  }
  return value - deposited
}

/**
 * The yearly rate, compounding the share price change between two readings, as a fraction
 * (0.08 is 8% a year). Refuses readings less than a day apart, a newer reading more than
 * 48 hours old, a close time or `now` that is not a finite number (as stale: its age cannot be
 * told), and a reading without a share price (a vault with no shares, or an older price of zero,
 * from which no growth can be measured). `now` is in Unix seconds.
 */
export function annualYield({
  from,
  to,
  now = Math.floor(Date.now() / 1000),
}: {
  from: SharePriceReading
  to: SharePriceReading
  now?: number
}): Result<number, YieldRefusal> {
  if (![from.closeTime, to.closeTime, now].every(Number.isFinite)) {
    return refuse({ code: YIELD_REFUSAL.STALE_READING }, 'A reading or the current time is not a finite time')
  }
  const elapsed = to.closeTime - from.closeTime
  if (elapsed < DAY_SECONDS) {
    return refuse({ code: YIELD_REFUSAL.HISTORY_TOO_SHORT }, 'The readings are less than a day apart')
  }
  if (now - to.closeTime > MAX_READING_AGE_SECONDS) {
    return refuse({ code: YIELD_REFUSAL.STALE_READING }, 'The newer reading is more than 48 hours old')
  }
  if (from.sharePrice === undefined || from.sharePrice <= 0n || to.sharePrice === undefined) {
    return refuse(
      { code: YIELD_REFUSAL.NO_SHARE_PRICE },
      'A reading has no share price: no share of the vault existed then',
    )
  }
  const growth = Number(to.sharePrice) / Number(from.sharePrice)
  return succeed(growth ** (YEAR_SECONDS / elapsed) - 1, 'Annual rate from two share prices')
}
