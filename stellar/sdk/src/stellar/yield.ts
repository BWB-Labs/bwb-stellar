import { Operation, scValToNative, StrKey, xdr } from '@stellar/stellar-sdk/base'
import type { Server } from '@stellar/stellar-sdk/rpc'

import { succeed, type Result } from '../result.js'
import {
  accruedYield,
  annualYield,
  sharePriceOf,
  YIELD_OPERATION,
  YIELD_REFUSAL,
  type PreparedDeposit,
  type PreparedWithdraw,
  type PreparedYieldOperation,
  type Reading,
  type VaultView,
  type Yield,
  type YieldReceipt,
  type YieldRefusal,
  type YieldRefusalCode,
  type YieldStrategy,
} from '../yield.js'
import { contractCallOf, contractCalls, emittedBy, eventsOf, isRecord, TOKEN_CONTRACT_REFUSALS } from './contract-calls.js'
import type { StellarChainId, StellarRpc } from './network.js'
import { scv, SorobanSimulationError } from './soroban.js'

const VAULT_EVENT_TOPIC = 'DeFindexVault'
/** Withdraw asks for at least 99.5% of the simulated value. */
const MIN_OUT_PER_MILLE = 995n

type VaultAssets = { asset: string; strategies: Array<YieldStrategy> }

function assetsOf(answer: unknown): VaultAssets | undefined {
  if (!Array.isArray(answer) || answer.length !== 1) return undefined
  const [set] = answer
  if (!isRecord(set) || typeof set.address !== 'string' || !Array.isArray(set.strategies)) return undefined
  const strategies = set.strategies.map((strategy: unknown) =>
    isRecord(strategy) &&
    typeof strategy.address === 'string' &&
    typeof strategy.name === 'string' &&
    typeof strategy.paused === 'boolean'
      ? { address: strategy.address, name: strategy.name, paused: strategy.paused }
      : undefined,
  )
  return strategies.every((strategy) => strategy !== undefined) ? { asset: set.address, strategies } : undefined
}

function coversDeposit(
  { rootInvocation }: xdr.SorobanAuthorizationEntry,
  { vault, asset, owner, amount }: { vault: string; asset: string; owner: string; amount: bigint },
): boolean {
  const root = contractCallOf(rootInvocation)
  const [payment, ...others] = rootInvocation.subInvocations
  const transfer = payment === undefined ? undefined : contractCallOf(payment)
  return (
    others.length === 0 &&
    payment?.subInvocations.length === 0 &&
    root?.contract === vault &&
    root.method === 'deposit' &&
    singleAmount(root.args[0]) === amount &&
    singleAmount(root.args[1]) === amount &&
    root.args[2] === owner &&
    root.args[3] === true &&
    transfer?.contract === asset &&
    transfer.method === 'transfer' &&
    transfer.args[0] === owner &&
    transfer.args[1] === vault &&
    transfer.args[2] === amount
  )
}

function coversWithdraw(
  { rootInvocation }: xdr.SorobanAuthorizationEntry,
  { vault, owner, shares, minAmountOut }: { vault: string; owner: string; shares: bigint; minAmountOut: bigint },
): boolean {
  const root = contractCallOf(rootInvocation)
  return (
    rootInvocation.subInvocations.length === 0 &&
    root?.contract === vault &&
    root.method === 'withdraw' &&
    root.args[0] === shares &&
    singleAmount(root.args[1]) === minAmountOut &&
    root.args[2] === owner
  )
}

/** The contract a deposit entry's transfer calls: the asset it moves. */
function transferredAsset({ rootInvocation }: xdr.SorobanAuthorizationEntry): string | undefined {
  const [payment] = rootInvocation.subInvocations
  return payment === undefined ? undefined : contractCallOf(payment)?.contract
}

/** A deposit or withdraw as the vault emits it, with the vault's totals just before it. */
export type VaultFlow = YieldReceipt & {
  account: string
  totalSharesBefore: bigint | undefined
  totalFundsBefore: bigint | undefined
}

/** Decodes a `("DeFindexVault", deposit | withdraw)` event; undefined for any other event. */
export function vaultFlowOf(topics: Array<xdr.ScVal>, data: xdr.ScVal): VaultFlow | undefined {
  const [topic, name] = topics.map((value) => scValToNative(value))
  if (topic !== VAULT_EVENT_TOPIC) return undefined
  const fields: unknown = scValToNative(data)
  if (!isRecord(fields)) return undefined
  const [managed] = Array.isArray(fields.total_managed_funds_before) ? fields.total_managed_funds_before : []
  const before = {
    totalSharesBefore: typeof fields.total_supply_before === 'bigint' ? fields.total_supply_before : undefined,
    totalFundsBefore: isRecord(managed) && typeof managed.total_amount === 'bigint' ? managed.total_amount : undefined,
  }
  const [operation, account, amount, shares] =
    name === YIELD_OPERATION.DEPOSIT
      ? [YIELD_OPERATION.DEPOSIT, fields.depositor, singleAmount(fields.amounts), fields.df_tokens_minted]
      : name === YIELD_OPERATION.WITHDRAW
        ? [YIELD_OPERATION.WITHDRAW, fields.withdrawer, singleAmount(fields.amounts_withdrawn), fields.df_tokens_burned]
        : []
  if (operation === undefined || typeof account !== 'string' || amount === undefined || typeof shares !== 'bigint') {
    return undefined
  }
  return { operation, account, amount, shares, ...before }
}

function receiptIn(event: xdr.ContractEvent, vault: string, owner: string): YieldReceipt | undefined {
  if (!emittedBy(event, vault)) return undefined
  const { topics, data } = event.body.v0
  const flow = vaultFlowOf(topics, data)
  return flow?.account === owner ? { operation: flow.operation, amount: flow.amount, shares: flow.shares } : undefined
}

function singleAmount(answer: unknown): bigint | undefined {
  return Array.isArray(answer) && answer.length === 1 && typeof answer[0] === 'bigint' ? answer[0] : undefined
}

/** The vault call a deposit or a withdraw makes. */
type VaultCall =
  | Pick<PreparedDeposit, 'operation' | 'owner' | 'amount'>
  | Pick<PreparedWithdraw, 'operation' | 'owner' | 'shares' | 'minAmountOut'>

export function stellarYield(chainId: StellarChainId, rpc: StellarRpc, vault: string): Yield {
  const { refused, onChain, view, prepareEntry, authorize } = contractCalls<YieldRefusalCode>({
    chainId,
    rpc,
    contract: 'vault',
    codes: YIELD_REFUSAL,
    contractRefusals: TOKEN_CONTRACT_REFUSALS,
  })

  function read(server: Server, method: string, args: Array<xdr.ScVal> = [], contract = vault): Promise<unknown> {
    return view(server, Operation.invokeContractFunction({ contract, function: method, args }))
  }

  /**
   * Whether an entry covers the call `prepared` describes; undefined for an operation other than
   * deposit and withdraw. A deposit entry's asset is checked against the vault separately.
   */
  function coversCall(prepared: PreparedYieldOperation): ((entry: xdr.SorobanAuthorizationEntry) => boolean) | undefined {
    if (prepared.operation === YIELD_OPERATION.DEPOSIT) {
      const { owner, amount } = prepared
      return (entry) => {
        const asset = transferredAsset(entry)
        return asset !== undefined && coversDeposit(entry, { vault, asset, owner, amount })
      }
    }
    if (prepared.operation === YIELD_OPERATION.WITHDRAW) {
      const { owner, shares, minAmountOut } = prepared
      return (entry) => coversWithdraw(entry, { vault, owner, shares, minAmountOut })
    }
    return undefined
  }

  /** The deposit or withdraw call, carrying `auth`. */
  function invoke(call: VaultCall, auth: Array<xdr.SorobanAuthorizationEntry> = []): xdr.Operation {
    const args =
      call.operation === YIELD_OPERATION.DEPOSIT
        ? [scv.vec([scv.i128(call.amount)]), scv.vec([scv.i128(call.amount)]), scv.address(call.owner), scv.bool(true)]
        : [scv.i128(call.shares), scv.vec([scv.i128(call.minAmountOut)]), scv.address(call.owner)]
    return Operation.invokeContractFunction({ contract: vault, function: call.operation, args, auth })
  }

  function invalidOwner(owner: string) {
    return StrKey.isValidEd25519PublicKey(owner)
      ? undefined
      : refused(YIELD_REFUSAL.INVALID_OWNER, `${owner} is not an account address`)
  }

  function unexpected(method: string) {
    return refused(YIELD_REFUSAL.UNSUPPORTED_VAULT, `${vault} did not answer ${method} like a vault`)
  }

  async function vaultAssets(server: Server): Promise<Result<VaultAssets, YieldRefusal>> {
    let answer: unknown
    try {
      answer = await read(server, 'get_assets')
    } catch (error) {
      if (error instanceof SorobanSimulationError) {
        return refused(YIELD_REFUSAL.UNSUPPORTED_VAULT, `${vault} did not answer like a vault: ${error.message}`)
      }
      throw error
    }
    const assets = assetsOf(answer)
    return assets === undefined
      ? refused(YIELD_REFUSAL.UNSUPPORTED_VAULT, `${vault} is not a vault of exactly one asset`)
      : succeed(assets, 'Vault of one asset')
  }

  /**
   * Checks the vault while `reads` run. A refused check wins over whatever the reads answered or
   * threw, as if the check had run first.
   */
  async function checked<T>(server: Server, reads: Promise<T>): Promise<Result<[VaultAssets, T], YieldRefusal>> {
    reads.catch(() => undefined) // awaited below, once the check passed
    const assets = await vaultAssets(server)
    return assets.success ? succeed([assets.data, await reads], assets.message) : assets
  }

  /** The asset's decimals; a failed or malformed answer means the vault's asset is not a token this SDK reads. */
  async function decimalsOf(server: Server, asset: string): Promise<Result<number, YieldRefusal>> {
    let decimals: unknown
    try {
      decimals = await read(server, 'decimals', [], asset)
    } catch (error) {
      if (!(error instanceof SorobanSimulationError)) throw error
      return refused(YIELD_REFUSAL.UNSUPPORTED_VAULT, `The vault's asset ${asset} did not answer decimals: ${error.message}`)
    }
    return typeof decimals === 'number'
      ? succeed(decimals, 'Decimals read')
      : refused(YIELD_REFUSAL.UNSUPPORTED_VAULT, `The vault's asset ${asset} did not answer decimals with a number`)
  }

  async function sharesOf(server: Server, owner: string): Promise<Result<bigint, YieldRefusal>> {
    const shares = await read(server, 'balance', [scv.address(owner)])
    return typeof shares === 'bigint' ? succeed(shares, 'Shares read') : unexpected('balance')
  }

  /** The owner's shares, once the vault is checked. */
  async function checkedShares(server: Server, owner: string): Promise<Result<bigint, YieldRefusal>> {
    const shares = await checked(server, sharesOf(server, owner))
    return shares.success ? shares.data[1] : shares
  }

  async function valueOf(server: Server, shares: bigint): Promise<Result<bigint, YieldRefusal>> {
    if (shares === 0n) return succeed(0n, 'No shares')
    const value = singleAmount(await read(server, 'get_asset_amounts_per_shares', [scv.i128(shares)]))
    return value === undefined ? unexpected('get_asset_amounts_per_shares') : succeed(value, 'Value read')
  }

  /**
   * The latest closed ledger and its close time. Called before the reads it stamps: each read is
   * a simulation against the ledger that is latest when it runs, which is this one or a newer
   * one, so the stamp never claims fresher data than was read. A simulation answer carries its
   * ledger but not that ledger's close time, so the stamp cannot be taken from the reads.
   */
  async function reading(server: Server): Promise<Result<Reading, YieldRefusal>> {
    const { sequence, closeTime } = await server._getLatestLedger()
    const seconds = Number(closeTime)
    return Number.isFinite(seconds)
      ? succeed({ ledger: sequence, closeTime: seconds }, 'Latest ledger read')
      : refused(YIELD_REFUSAL.CHAIN_UNAVAILABLE, 'The RPC reported no ledger close time')
  }

  return {
    deposit: async ({ owner, amount }) => {
      const invalid = invalidOwner(owner)
      if (invalid !== undefined) return invalid
      if (amount <= 0n) return refused(YIELD_REFUSAL.INVALID_AMOUNT, 'The amount must be positive')
      return onChain(async (server) => {
        const assets = await vaultAssets(server)
        if (!assets.success) return assets
        const call = { operation: YIELD_OPERATION.DEPOSIT, owner, amount }
        const prepared = await prepareEntry(server, {
          operation: invoke(call),
          signer: owner,
          covers: (entry) => coversDeposit(entry, { vault, asset: assets.data.asset, owner, amount }),
          unexpected: 'The vault did not ask the owner for one entry covering the call',
        })
        return prepared.success ? succeed({ ...prepared.data, ...call }, 'Deposit prepared for the owner to sign') : prepared
      })
    },

    withdraw: async ({ owner }) => {
      const invalid = invalidOwner(owner)
      if (invalid !== undefined) return invalid
      return onChain(async (server) => {
        const shares = await checkedShares(server, owner)
        if (!shares.success) return shares
        if (shares.data <= 0n) return refused(YIELD_REFUSAL.NOTHING_TO_WITHDRAW, `${owner} holds no shares of ${vault}`)
        // The withdraw itself, simulated with no minimum, says what it would pay now; the entry
        // the owner signs then asks for at least 99.5% of that.
        const dryRun = { operation: YIELD_OPERATION.WITHDRAW, owner, shares: shares.data, minAmountOut: 0n }
        const paid = singleAmount(await view(server, invoke(dryRun)))
        if (paid === undefined) return unexpected('withdraw')
        const call = { ...dryRun, minAmountOut: (paid * MIN_OUT_PER_MILLE) / 1_000n }
        const prepared = await prepareEntry(server, {
          operation: invoke(call),
          signer: owner,
          covers: (entry) => coversWithdraw(entry, { vault, ...call }),
          unexpected: 'The vault did not ask the owner for one entry covering the call',
        })
        return prepared.success ? succeed({ ...prepared.data, ...call }, 'Withdraw prepared for the owner to sign') : prepared
      })
    },

    authorize: async ({ prepared, signature }) => {
      const covers = coversCall(prepared)
      if (covers === undefined) {
        return refused(YIELD_REFUSAL.UNEXPECTED_AUTHORIZATION, `"${String(prepared.operation)}" is neither a deposit nor a withdraw`)
      }
      return authorize({
        prepared,
        signer: prepared.owner,
        signature,
        covers,
        // The asset a deposit's entry moves is taken from the entry (already checked to cover the
        // call): it must be the vault's.
        confirm: async (server) => {
          if (prepared.operation !== YIELD_OPERATION.DEPOSIT) return undefined
          const asset = transferredAsset(xdr.SorobanAuthorizationEntry.fromXDR(prepared.entry, 'base64'))
          const assets = await vaultAssets(server)
          if (!assets.success) return assets
          return assets.data.asset === asset
            ? undefined
            : refused(YIELD_REFUSAL.UNEXPECTED_AUTHORIZATION, `The entry moves ${asset}, not the vault's asset ${assets.data.asset}`)
        },
        call: (auth) => invoke(prepared, auth),
        message: `${prepared.operation} authorized`,
      })
    },

    receipt({ owner, transaction }) {
      const events = eventsOf(transaction.resultMeta)
      if (events === undefined) return refused(YIELD_REFUSAL.UNREADABLE_TRANSACTION, 'The settled transaction could not be read')
      const receipt = events.map((event) => receiptIn(event, vault, owner)).find((found) => found !== undefined)
      return receipt === undefined
        ? refused(YIELD_REFUSAL.RECEIPT_NOT_FOUND, `No deposit or withdraw by ${owner} in this transaction`)
        : succeed(receipt, 'Receipt read from the vault event')
    },

    position: async ({ owner }) => {
      const invalid = invalidOwner(owner)
      if (invalid !== undefined) return invalid
      return onChain(async (server) => {
        const at = await reading(server)
        if (!at.success) return at
        const shares = await checkedShares(server, owner)
        if (!shares.success) return shares
        const value = await valueOf(server, shares.data)
        return value.success
          ? succeed({ shares: shares.data, value: value.data, ...at.data }, 'Position read from the chain')
          : value
      })
    },

    read: () =>
      onChain(async (server) => {
        const at = await reading(server)
        if (!at.success) return at
        const reads = await checked(
          server,
          Promise.all(['fetch_total_managed_funds', 'total_supply', 'get_fees'].map((method) => read(server, method))),
        )
        if (!reads.success) return reads
        const [{ asset, strategies }, [funds, totalShares, fees]] = reads.data
        const decimals = await decimalsOf(server, asset)
        if (!decimals.success) return decimals
        const vaultView = vaultViewOf({ asset, strategies, funds, totalShares, fees, decimals: decimals.data, at: at.data })
        return vaultView === undefined
          ? refused(YIELD_REFUSAL.UNSUPPORTED_VAULT, `${vault} did not answer like a vault`)
          : succeed(vaultView, 'Vault read from the chain')
      }),

    accruedYield,
    annualYield,
  }
}

function vaultViewOf({
  asset,
  strategies,
  funds,
  totalShares,
  fees,
  decimals,
  at,
}: VaultAssets & { funds: unknown; totalShares: unknown; fees: unknown; decimals: number; at: Reading }): VaultView | undefined {
  const [managed] = Array.isArray(funds) && funds.length === 1 ? funds : []
  if (!isRecord(managed) || managed.asset !== asset) return undefined
  const { total_amount: totalFunds, invested_amount: investedFunds } = managed
  const [vaultBps, protocolBps] = Array.isArray(fees) ? fees : []
  if (
    typeof totalFunds !== 'bigint' ||
    typeof investedFunds !== 'bigint' ||
    typeof totalShares !== 'bigint' ||
    typeof vaultBps !== 'number' ||
    typeof protocolBps !== 'number'
  ) {
    return undefined
  }
  return {
    asset,
    assetDecimals: decimals,
    sharePrice: sharePriceOf(totalFunds, totalShares),
    totalShares,
    totalFunds,
    investedFunds,
    fees: { vaultBps, protocolBps },
    strategies,
    paused: strategies.some(({ paused }) => paused),
    ...at,
  }
}

