import { Address, Networks, scValToNative, Transaction, xdr } from '@stellar/stellar-sdk/base'

import { scv } from '../../../src/stellar/soroban.js'
import { stubJsonRpc } from './chain.js'
import { LATEST_LEDGER, simulatedWith } from './soroban.js'

export { LATEST_LEDGER }

export const VAULT = 'CDN3QJI4KSAULT4I7TQ5PO5SBPDPW3VIUDOAGUFVHUHKLLEZZUYHV4AC'
export const ASSET = 'CCTIP7NU7SLPRO3CL5FXW7BSPZGSTQUZFE44SNVSV6ZBRDPC5Z2JILBM'
export const STRATEGY = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
export const OTHER_ASSET = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'
export const CLOSE_TIME = 1_793_000_000

export type ContractCall = { contract: string; method: string; args: Array<xdr.ScVal> }

/** A simulation answer: a return value, or a contract error code, or a full raw answer. */
export type Answer = xdr.ScVal | { contractError: number } | { raw: Record<string, unknown> }

export function callOf(params: unknown): ContractCall {
  if (typeof params !== 'object' || params === null || !('transaction' in params) || typeof params.transaction !== 'string') {
    throw new Error('No transaction simulated')
  }
  const [operation] = new Transaction(params.transaction, Networks.TESTNET).operations
  if (operation?.type !== 'invokeHostFunction' || operation.func.type !== 'hostFunctionTypeInvokeContract') {
    throw new Error('No contract call simulated')
  }
  const call = operation.func.invokeContract
  return {
    contract: Address.fromScAddress(call.contractAddress).toString(),
    method: call.functionName.toString(),
    args: call.args,
  }
}

export type VaultState = {
  assets?: Array<{ address: string; strategies: Array<{ address: string; name: string; paused: boolean }> }>
  totalFunds?: bigint
  investedFunds?: bigint
  totalShares?: bigint
  balance?: bigint
  decimals?: number
  fees?: [number, number]
  /** Value of a number of shares, as the vault rounds it. */
  sharesValue?: (shares: bigint) => bigint
  /** Overrides by method name. */
  answers?: Record<string, Answer | ((call: ContractCall) => Answer)>
  latestLedger?: number
  closeTime?: number
  /** False for an RPC whose getLatestLedger leaves out the close time. */
  reportsCloseTime?: boolean
  /**
   * Ledgers that close after each simulation, 5 seconds apart, so a later request sees a newer
   * ledger. 0 (the default) keeps the chain at `latestLedger`.
   */
  ledgersPerSimulation?: number
  /**
   * Answers to `getEvents`, one page per call; the last page repeats. A function answers with an
   * RPC error. A page given with `windowEnd` is one whose scan window ended at that ledger.
   */
  eventPages?: Array<EventPage | (() => unknown)>
}

type RpcEvent = Record<string, unknown> & { id: string }
type EventPage = Array<RpcEvent> | { events: Array<RpcEvent>; windowEnd: number }

/** An event id as stellar-rpc writes it: the toid (ledger << 32 | tx << 12 | op) and the event's order. */
export function eventIdAt(ledger: number, { tx = 1, op = 0, order = 0 }: { tx?: number; op?: number; order?: number } = {}) {
  const toid = (BigInt(ledger) << 32n) | (BigInt(tx) << 12n) | BigInt(op)
  return `${toid.toString().padStart(19, '0')}-${String(order).padStart(10, '0')}`
}

/** The cursor stellar-rpc returns when a scan window ending at `ledger` held fewer events than the limit. */
export function windowEndCursor(ledger: number): string {
  return eventIdAt(ledger, { tx: 0xfffff, op: 0xfff, order: 0xffffffff })
}

function numberIn(params: unknown, ...path: Array<string>): number | undefined {
  let value: unknown = params
  for (const key of path) value = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined
  return typeof value === 'number' ? value : undefined
}

export const ONE_STRATEGY = [{ address: ASSET, strategies: [{ address: STRATEGY, name: 'Fixed APR', paused: false }] }]

function assetsScVal(assets: NonNullable<VaultState['assets']>): xdr.ScVal {
  return scv.vec(
    assets.map(({ address, strategies }) =>
      scv.struct({
        address: scv.address(address),
        strategies: scv.vec(
          strategies.map((strategy) =>
            scv.struct({
              address: scv.address(strategy.address),
              name: scv.string(strategy.name),
              paused: scv.bool(strategy.paused),
            }),
          ),
        ),
      }),
    ),
  )
}

/** Stubs an RPC in front of a DeFindex-like vault and returns the requests it saw. */
export function stubVault({
  assets = ONE_STRATEGY,
  totalFunds = 1_008_000_000n,
  investedFunds = 1_000_000_000n,
  totalShares = 1_000_000_000n,
  balance = 0n,
  decimals = 7,
  fees = [1_000, 2_000],
  sharesValue = (shares) => (totalFunds * shares) / totalShares,
  answers = {},
  latestLedger: firstLedger = LATEST_LEDGER,
  closeTime: firstCloseTime = CLOSE_TIME,
  ledgersPerSimulation = 0,
  reportsCloseTime = true,
  eventPages = [[]],
}: VaultState = {}) {
  const pages = [...eventPages]
  let latestLedger = firstLedger
  let closeTime = firstCloseTime
  const defaults: Record<string, (call: ContractCall) => Answer> = {
    get_assets: () => assetsScVal(assets),
    fetch_total_managed_funds: () =>
      scv.vec(
        assets.map(({ address, strategies }) =>
          scv.struct({
            asset: scv.address(address),
            total_amount: scv.i128(totalFunds),
            idle_amount: scv.i128(totalFunds - investedFunds),
            invested_amount: scv.i128(investedFunds),
            strategy_allocations: scv.vec(
              strategies.map((strategy) =>
                scv.struct({
                  strategy_address: scv.address(strategy.address),
                  amount: scv.i128(investedFunds),
                  paused: scv.bool(strategy.paused),
                }),
              ),
            ),
          }),
        ),
      ),
    total_supply: () => scv.i128(totalShares),
    balance: () => scv.i128(balance),
    decimals: () => scv.u32(decimals),
    get_fees: () => scv.vec([scv.u32(fees[0]), scv.u32(fees[1])]),
    get_asset_amounts_per_shares: ({ args: [shares] }) =>
      scv.vec([scv.i128(sharesValue(BigInt(scValToNative(shares as xdr.ScVal))))]),
  }
  function simulate(params: unknown) {
    const call = callOf(params)
    const override = answers[call.method]
    const answer = typeof override === 'function' ? override(call) : (override ?? defaults[call.method]?.(call))
    if (answer === undefined) return { latestLedger, error: 'HostError: Error(WasmVm, MissingValue)', events: [] }
    if ('contractError' in answer) {
      return { latestLedger, error: `HostError: Error(Contract, #${answer.contractError})`, events: [] }
    }
    if ('raw' in answer) return { latestLedger, ...answer.raw }
    return simulatedWith(answer, { latestLedger })
  }

  return stubJsonRpc(({ method, params }) => {
    if (method === 'getNetwork') return { passphrase: Networks.TESTNET, protocolVersion: 23 }
    if (method === 'getLatestLedger') {
      const ledger = { id: 'ab'.repeat(32), sequence: latestLedger, protocolVersion: 23 }
      return reportsCloseTime ? { ...ledger, closeTime: String(closeTime) } : ledger
    }
    if (method === 'getEvents') {
      const page = pages.length > 1 ? pages.shift() : pages[0]
      if (typeof page === 'function') return page()
      const { events, windowEnd } = Array.isArray(page) || page === undefined ? { events: page ?? [], windowEnd: undefined } : page
      // As stellar-rpc does: the last event's id when the page is full, else the window's end.
      const limit = numberIn(params, 'pagination', 'limit') ?? 100
      const end = Math.min(latestLedger, (numberIn(params, 'endLedger') ?? latestLedger + 1) - 1)
      const lastEvent = events.at(-1)
      return {
        events,
        cursor: events.length >= limit && lastEvent !== undefined ? lastEvent.id : windowEndCursor(windowEnd ?? end),
        latestLedger,
        oldestLedger: 1,
        latestLedgerCloseTime: String(closeTime),
        oldestLedgerCloseTime: '0',
      }
    }
    if (method !== 'simulateTransaction') throw new Error(`Unexpected ${method}`)
    const simulated = simulate(params)
    latestLedger += ledgersPerSimulation
    closeTime += 5 * ledgersPerSimulation
    return simulated
  })
}
