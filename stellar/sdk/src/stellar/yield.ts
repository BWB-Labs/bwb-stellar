import {
  Address,
  authorizeEntry,
  buildAuthorizationEntryPreimage,
  hash,
  inspectAuthEntry,
  Operation,
  scValToNative,
  StrKey,
  xdr,
} from '@stellar/stellar-sdk/base'
import { Api, type Server } from '@stellar/stellar-sdk/rpc'

import { refuse, succeed, type Result, type ResultError } from '../result.js'
import {
  accruedYield,
  annualYield,
  SHARE_UNIT,
  YIELD_OPERATION,
  YIELD_REFUSAL,
  type Reading,
  type VaultView,
  type Yield,
  type YieldRefusal,
  type YieldReceipt,
  type YieldRefusalCode,
  type YieldStrategy,
} from '../yield.js'
import { passphraseOf, STELLAR_NETWORK, StellarChainMismatchError, type StellarChainId, type StellarRpc } from './network.js'
import { fromHex, toHex } from './signing.js'
import { scv, simulateOperation, simulateRead, SorobanSimulationError } from './soroban.js'

const VAULT_EVENT_TOPIC = 'DeFindexVault'
const SIMULATION_SOURCE = StrKey.encodeEd25519PublicKey(new Uint8Array(32))
const ENTRY_LIFETIME_LEDGERS = 360
/** Withdraw asks for at least 99.5% of the simulated value. */
const MIN_OUT_PER_MILLE = 995n

const CONTRACT_REFUSALS: Record<string, YieldRefusalCode> = {
  10: YIELD_REFUSAL.INSUFFICIENT_BALANCE,
  11: YIELD_REFUSAL.BALANCE_FROZEN,
  13: YIELD_REFUSAL.TRUSTLINE_MISSING,
}

function refused(code: YieldRefusalCode, message: string): ResultError<YieldRefusal> {
  return refuse({ code }, message)
}

function contractRefusal(simulationError: string): ResultError<YieldRefusal> {
  const [, contractCode] = simulationError.match(/Error\(Contract, #(\d+)\)/) ?? []
  const code = contractCode === undefined ? undefined : CONTRACT_REFUSALS[contractCode]
  return refused(code ?? YIELD_REFUSAL.CONTRACT_REFUSED, `The vault refused the call: ${simulationError}`)
}

/** Thrown inside a chain call to return a refusal from it. */
class Refused extends Error {
  constructor(readonly refusal: ResultError<YieldRefusal>) {
    super(refusal.message)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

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

type ContractCall = { contract: string; method: string; args: Array<unknown> }

function contractCallOf(invocation: xdr.SorobanAuthorizedInvocation): ContractCall | undefined {
  const authorized = invocation.function
  if (authorized.type !== 'sorobanAuthorizedFunctionTypeContractFn') return undefined
  const { contractAddress, functionName, args } = authorized.contractFn
  return {
    contract: Address.fromScAddress(contractAddress).toString(),
    method: functionName.toString(),
    args: args.map((arg) => scValToNative(arg)),
  }
}

function isAmounts(value: unknown, amount: bigint): boolean {
  return Array.isArray(value) && value.length === 1 && value[0] === amount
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
    isAmounts(root.args[0], amount) &&
    isAmounts(root.args[1], amount) &&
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
    isAmounts(root.args[1], minAmountOut) &&
    root.args[2] === owner
  )
}

function eventsOf(resultMeta: string): Array<xdr.ContractEvent> | undefined {
  try {
    const meta = xdr.TransactionMeta.fromXDR(resultMeta, 'base64')
    return meta.type === 'v4' ? meta.v4.operations.flatMap(({ events }) => events) : undefined
  } catch {
    return undefined
  }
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
  if (event.contractId === null) return undefined
  if (Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(event.contractId)).toString() !== vault) return undefined
  const { topics, data } = event.body.v0
  const flow = vaultFlowOf(topics, data)
  return flow?.account === owner ? { operation: flow.operation, amount: flow.amount, shares: flow.shares } : undefined
}

function singleAmount(answer: unknown): bigint | undefined {
  return Array.isArray(answer) && answer.length === 1 && typeof answer[0] === 'bigint' ? answer[0] : undefined
}

export function stellarYield(chainId: StellarChainId, rpc: StellarRpc, vault: string): Yield {
  const passphrase = passphraseOf(STELLAR_NETWORK[chainId])

  function view(server: Server, method: string, args: Array<xdr.ScVal> = [], contract = vault): Promise<unknown> {
    return simulateRead(server, passphrase, {
      source: SIMULATION_SOURCE,
      operation: Operation.invokeContractFunction({ contract, function: method, args }),
    })
  }

  async function vaultAssets(server: Server): Promise<VaultAssets> {
    let answer: unknown
    try {
      answer = await view(server, 'get_assets')
    } catch (error) {
      if (error instanceof SorobanSimulationError) {
        throw new Refused(refused(YIELD_REFUSAL.UNSUPPORTED_VAULT, `${vault} did not answer like a vault: ${error.message}`))
      }
      throw error
    }
    const assets = assetsOf(answer)
    if (assets === undefined) {
      throw new Refused(refused(YIELD_REFUSAL.UNSUPPORTED_VAULT, `${vault} is not a vault of exactly one asset`))
    }
    return assets
  }

  function depositOperation(owner: string, amount: bigint, auth: Array<xdr.SorobanAuthorizationEntry>) {
    return Operation.invokeContractFunction({
      contract: vault,
      function: 'deposit',
      args: [scv.vec([scv.i128(amount)]), scv.vec([scv.i128(amount)]), scv.address(owner), scv.bool(true)],
      auth,
    })
  }

  function withdrawOperation(owner: string, shares: bigint, minAmountOut: bigint, auth: Array<xdr.SorobanAuthorizationEntry>) {
    return Operation.invokeContractFunction({
      contract: vault,
      function: 'withdraw',
      args: [scv.i128(shares), scv.vec([scv.i128(minAmountOut)]), scv.address(owner)],
      auth,
    })
  }

  function unexpected(method: string): never {
    throw new Refused(refused(YIELD_REFUSAL.UNSUPPORTED_VAULT, `${vault} did not answer ${method} like a vault`))
  }

  async function sharesOf(server: Server, owner: string): Promise<bigint> {
    const shares = await view(server, 'balance', [scv.address(owner)])
    return typeof shares === 'bigint' ? shares : unexpected('balance')
  }

  async function valueOf(server: Server, shares: bigint): Promise<bigint> {
    if (shares === 0n) return 0n
    const value = singleAmount(await view(server, 'get_asset_amounts_per_shares', [scv.i128(shares)]))
    return value ?? unexpected('get_asset_amounts_per_shares')
  }

  /** Simulates the call and returns the one entry the owner signs, if it is the one `covers` expects. */
  async function prepareEntry(
    server: Server,
    owner: string,
    operation: xdr.Operation,
    covers: (entry: xdr.SorobanAuthorizationEntry) => boolean,
  ) {
    const simulation = await simulateOperation(server, passphrase, { source: SIMULATION_SOURCE, operation })
    if (!Api.isSimulationSuccess(simulation)) throw new Refused(contractRefusal(simulation.error))
    const entries = simulation.result?.auth ?? []
    const [entry] = entries
    if (entry === undefined || entries.length !== 1 || inspectAuthEntry(entry).address !== owner || !covers(entry)) {
      throw new Refused(
        refused(YIELD_REFUSAL.UNEXPECTED_AUTHORIZATION, 'The vault did not ask the owner for one entry covering the call'),
      )
    }
    const expirationLedger = simulation.latestLedger + ENTRY_LIFETIME_LEDGERS
    return {
      chainId,
      owner,
      entry: entry.toXDR('base64'),
      entryHash: toHex(hash(buildAuthorizationEntryPreimage(entry, expirationLedger, passphrase).toXDR())),
      expirationLedger,
    }
  }

  async function reading(server: Server): Promise<Reading> {
    const { sequence, closeTime } = await server._getLatestLedger()
    return { ledger: sequence, closeTime: Number(closeTime) }
  }

  async function onChain<T>(call: (server: Server) => Promise<Result<T, YieldRefusal>>): Promise<Result<T, YieldRefusal>> {
    try {
      return await rpc((server, served) =>
        toHex(hash(served)) === chainId
          ? call(server)
          : Promise.resolve(refused(YIELD_REFUSAL.CHAIN_MISMATCH, `The client serves network "${served}", not chain ${chainId}`)),
      )
    } catch (error) {
      if (error instanceof Refused) return error.refusal
      if (error instanceof SorobanSimulationError) return contractRefusal(error.message)
      if (error instanceof StellarChainMismatchError) return refused(YIELD_REFUSAL.CHAIN_MISMATCH, error.message)
      return refused(YIELD_REFUSAL.CHAIN_UNAVAILABLE, `The chain did not answer: ${String(error)}`)
    }
  }

  return {
    deposit: async ({ owner, amount }) => {
      if (!StrKey.isValidEd25519PublicKey(owner)) {
        return refused(YIELD_REFUSAL.INVALID_OWNER, `${owner} is not an account address`)
      }
      if (amount <= 0n) return refused(YIELD_REFUSAL.INVALID_AMOUNT, 'The amount must be positive')
      return onChain(async (server) => {
        const { asset } = await vaultAssets(server)
        const prepared = await prepareEntry(server, owner, depositOperation(owner, amount, []), (entry) =>
          coversDeposit(entry, { vault, asset, owner, amount }),
        )
        return succeed({ ...prepared, operation: YIELD_OPERATION.DEPOSIT, amount }, 'Deposit prepared for the owner to sign')
      })
    },

    withdraw: async ({ owner }) => {
      if (!StrKey.isValidEd25519PublicKey(owner)) {
        return refused(YIELD_REFUSAL.INVALID_OWNER, `${owner} is not an account address`)
      }
      return onChain(async (server) => {
        await vaultAssets(server)
        const shares = await sharesOf(server, owner)
        if (shares <= 0n) return refused(YIELD_REFUSAL.NOTHING_TO_WITHDRAW, `${owner} holds no shares of ${vault}`)
        const minAmountOut = ((await valueOf(server, shares)) * MIN_OUT_PER_MILLE) / 1_000n
        const prepared = await prepareEntry(server, owner, withdrawOperation(owner, shares, minAmountOut, []), (entry) =>
          coversWithdraw(entry, { vault, owner, shares, minAmountOut }),
        )
        return succeed(
          { ...prepared, operation: YIELD_OPERATION.WITHDRAW, shares, minAmountOut },
          'Withdraw prepared for the owner to sign',
        )
      })
    },

    async authorize({ prepared, signature }) {
      const { owner, entry, expirationLedger } = prepared
      let signed: xdr.SorobanAuthorizationEntry
      try {
        signed = await authorizeEntry(
          xdr.SorobanAuthorizationEntry.fromXDR(entry, 'base64'),
          async () => ({ signature: fromHex(signature), publicKey: owner }),
          expirationLedger,
          passphrase,
          owner,
        )
      } catch (error) {
        return refused(YIELD_REFUSAL.SIGNATURE_MISMATCH, `The signature is not of the entry: ${String(error)}`)
      }
      const operation =
        prepared.operation === YIELD_OPERATION.DEPOSIT
          ? depositOperation(owner, prepared.amount, [signed])
          : withdrawOperation(owner, prepared.shares, prepared.minAmountOut, [signed])
      return onChain(async (server) => {
        const simulation = await simulateOperation(server, passphrase, { source: SIMULATION_SOURCE, operation })
        if (simulation.latestLedger >= expirationLedger) {
          return refused(YIELD_REFUSAL.ENTRY_EXPIRED, `The entry expired at ledger ${expirationLedger}`)
        }
        if (!Api.isSimulationSuccess(simulation)) return contractRefusal(simulation.error)
        return succeed({ chainId, invocation: operation.toXDR('base64') }, `${prepared.operation} authorized`)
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
      if (!StrKey.isValidEd25519PublicKey(owner)) {
        return refused(YIELD_REFUSAL.INVALID_OWNER, `${owner} is not an account address`)
      }
      return onChain(async (server) => {
        await vaultAssets(server)
        const [shares, at] = await Promise.all([sharesOf(server, owner), reading(server)])
        return succeed({ shares, value: await valueOf(server, shares), ...at }, 'Position read from the chain')
      })
    },

    read: () =>
      onChain(async (server) => {
        const { asset, strategies } = await vaultAssets(server)
        const [funds, totalShares, fees, decimals, at] = await Promise.all([
          view(server, 'fetch_total_managed_funds'),
          view(server, 'total_supply'),
          view(server, 'get_fees'),
          view(server, 'decimals', [], asset),
          reading(server),
        ])
        const vaultView = vaultViewOf({ asset, strategies, funds, totalShares, fees, decimals, at })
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
}: VaultAssets & { funds: unknown; totalShares: unknown; fees: unknown; decimals: unknown; at: Reading }): VaultView | undefined {
  const [managed] = Array.isArray(funds) && funds.length === 1 ? funds : []
  if (!isRecord(managed) || managed.asset !== asset) return undefined
  const { total_amount: totalFunds, invested_amount: investedFunds } = managed
  const [vaultBps, protocolBps] = Array.isArray(fees) ? fees : []
  if (
    typeof totalFunds !== 'bigint' ||
    typeof investedFunds !== 'bigint' ||
    typeof totalShares !== 'bigint' ||
    typeof vaultBps !== 'number' ||
    typeof protocolBps !== 'number' ||
    typeof decimals !== 'number'
  ) {
    return undefined
  }
  return {
    asset,
    assetDecimals: decimals,
    sharePrice: totalShares > 0n ? (totalFunds * SHARE_UNIT) / totalShares : undefined,
    totalShares,
    totalFunds,
    investedFunds,
    fees: { vaultBps, protocolBps },
    strategies,
    paused: strategies.some(({ paused }) => paused),
    ...at,
  }
}

