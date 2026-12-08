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

import { succeed } from '../result.js'
import {
  accruedYield,
  annualYield,
  sharePriceOf,
  YIELD_OPERATION,
  YIELD_REFUSAL,
  type Reading,
  type VaultView,
  type Yield,
  type YieldReceipt,
  type YieldRefusalCode,
  type YieldStrategy,
} from '../yield.js'
import {
  contractCallOf,
  contractCalls,
  ENTRY_LIFETIME_LEDGERS,
  eventsOf,
  isRecord,
  Refused,
  SIMULATION_SOURCE,
  TOKEN_CONTRACT_REFUSALS,
} from './contract-calls.js'
import { passphraseOf, STELLAR_NETWORK, type StellarChainId, type StellarRpc } from './network.js'
import { fromHex, toHex } from './signing.js'
import { scv, simulateOperation, simulateRead, SorobanSimulationError } from './soroban.js'

const VAULT_EVENT_TOPIC = 'DeFindexVault'
/** Withdraw asks for at least 99.5% of the simulated value. */
const MIN_OUT_PER_MILLE = 995n

const CONTRACT_REFUSALS: Record<string, YieldRefusalCode> = TOKEN_CONTRACT_REFUSALS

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
  const { refused, contractRefusal, onChain } = contractCalls({
    chainId,
    rpc,
    contract: 'vault',
    codes: YIELD_REFUSAL,
    contractRefusals: CONTRACT_REFUSALS,
  })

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

  function withdrawArgs(owner: string, shares: bigint, minAmountOut: bigint) {
    return [scv.i128(shares), scv.vec([scv.i128(minAmountOut)]), scv.address(owner)]
  }

  function withdrawOperation(owner: string, shares: bigint, minAmountOut: bigint, auth: Array<xdr.SorobanAuthorizationEntry>) {
    return Operation.invokeContractFunction({
      contract: vault,
      function: 'withdraw',
      args: withdrawArgs(owner, shares, minAmountOut),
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

  /**
   * The latest closed ledger and its close time. Called before the reads it stamps: each read is
   * a simulation against the ledger that is latest when it runs, which is this one or a newer
   * one, so the stamp never claims fresher data than was read. A simulation answer carries its
   * ledger but not that ledger's close time, so the stamp cannot be taken from the reads.
   */
  async function reading(server: Server): Promise<Reading> {
    const { sequence, closeTime } = await server._getLatestLedger()
    return { ledger: sequence, closeTime: Number(closeTime) }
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
        // The withdraw itself, simulated with no minimum, says what it would pay now; the entry
        // the owner signs then asks for at least 99.5% of that.
        const paid = singleAmount(await view(server, 'withdraw', withdrawArgs(owner, shares, 0n)))
        if (paid === undefined) unexpected('withdraw')
        const minAmountOut = (paid * MIN_OUT_PER_MILLE) / 1_000n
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
        const at = await reading(server)
        await vaultAssets(server)
        const shares = await sharesOf(server, owner)
        return succeed({ shares, value: await valueOf(server, shares), ...at }, 'Position read from the chain')
      })
    },

    read: () =>
      onChain(async (server) => {
        const at = await reading(server)
        const { asset, strategies } = await vaultAssets(server)
        const [funds, totalShares, fees, decimals] = await Promise.all([
          view(server, 'fetch_total_managed_funds'),
          view(server, 'total_supply'),
          view(server, 'get_fees'),
          view(server, 'decimals', [], asset),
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

