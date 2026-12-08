import { Address, Networks, scValToNative, SorobanDataBuilder, Transaction, xdr } from '@stellar/stellar-sdk/base'

import { scv } from '../../../src/stellar/soroban.js'
import { stubJsonRpc } from './chain.js'

export const VAULT = 'CDN3QJI4KSAULT4I7TQ5PO5SBPDPW3VIUDOAGUFVHUHKLLEZZUYHV4AC'
export const ASSET = 'CCTIP7NU7SLPRO3CL5FXW7BSPZGSTQUZFE44SNVSV6ZBRDPC5Z2JILBM'
export const STRATEGY = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
export const OTHER_ASSET = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'
export const LATEST_LEDGER = 5_000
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

export function simulatedWith(
  retval: xdr.ScVal,
  { auth = [], latestLedger = LATEST_LEDGER, resourceFee = '500' }: {
    auth?: Array<xdr.SorobanAuthorizationEntry>
    latestLedger?: number
    resourceFee?: string
  } = {},
) {
  return {
    latestLedger,
    minResourceFee: resourceFee,
    transactionData: new SorobanDataBuilder().setResourceFee(resourceFee).build().toXDR('base64'),
    results: [{ xdr: retval.toXDR('base64'), auth: auth.map((entry) => entry.toXDR('base64')) }],
    events: [],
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
  /**
   * Ledgers that close after each simulation, 5 seconds apart, so a later request sees a newer
   * ledger. 0 (the default) keeps the chain at `latestLedger`.
   */
  ledgersPerSimulation?: number
  /** Answers to `getEvents`, one page per call; the last page repeats. A function answers with an RPC error. */
  eventPages?: Array<Array<Record<string, unknown>> | (() => unknown)>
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
      return { id: 'ab'.repeat(32), sequence: latestLedger, protocolVersion: 23, closeTime: String(closeTime) }
    }
    if (method === 'getEvents') {
      const page = pages.length > 1 ? pages.shift() : pages[0]
      if (typeof page === 'function') return page()
      return {
        events: page,
        cursor: `after-${pages.length}`,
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
