import { Operation, StrKey, xdr } from '@stellar/stellar-sdk/base'
import { Api, type Server } from '@stellar/stellar-sdk/rpc'

import {
  DISTRIBUTOR_REFUSAL,
  UNCLAIMABLE_REASON,
  type ClaimBatch,
  type DistributorRefusalCode,
  type HoldingsDistributor,
  type UnclaimableReason,
} from '../holdings-distributor.js'
import { succeed } from '../result.js'
import { contractCallOf, contractCalls, isRecord, TOKEN_CONTRACT_REFUSALS } from './contract-calls.js'
import { groupsOf, inGroups, issuedAssetOf, unpayableAmong } from './failed-sale.js'
import type { StellarChainId, StellarRpc } from './network.js'
import { officerCalls, type TreasuryCall } from './officer-calls.js'
import { scv, SorobanSimulationError } from './soroban.js'

/** The most holders the contract pays in one claim. */
const MAX_CLAIM_HOLDERS = 50

const CONTRACT_REFUSALS: Record<string, DistributorRefusalCode> = {
  ...TOKEN_CONTRACT_REFUSALS,
  1000: DISTRIBUTOR_REFUSAL.PAUSED,
  6400: DISTRIBUTOR_REFUSAL.NOT_OWNER,
  6406: DISTRIBUTOR_REFUSAL.NO_SUPPLY,
  6407: DISTRIBUTOR_REFUSAL.AMOUNT_TOO_LARGE,
  'Auth, ExistingValue': DISTRIBUTOR_REFUSAL.ENTRY_USED,
  'Budget, ExceededLimit': DISTRIBUTOR_REFUSAL.CLAIM_TOO_LARGE,
}

type Deposit = { distributor: string; treasury: string; amount: bigint; paymentAsset: string }

function coversDeposit(
  { rootInvocation }: xdr.SorobanAuthorizationEntry,
  { distributor, treasury, amount, paymentAsset }: Deposit,
): boolean {
  const root = contractCallOf(rootInvocation)
  const [payment, ...others] = rootInvocation.subInvocations
  const transfer = payment === undefined ? undefined : contractCallOf(payment)
  return (
    others.length === 0 &&
    root?.contract === distributor &&
    root.method === 'deposit' &&
    root.args.length === 2 &&
    root.args[0] === amount &&
    root.args[1] === treasury &&
    payment?.subInvocations.length === 0 &&
    transfer?.contract === paymentAsset &&
    transfer.method === 'transfer' &&
    transfer.args.length === 3 &&
    transfer.args[0] === treasury &&
    transfer.args[1] === distributor &&
    transfer.args[2] === amount
  )
}

export function stellarHoldingsDistributor(chainId: StellarChainId, rpc: StellarRpc, address: string): HoldingsDistributor {
  const calls = contractCalls({
    chainId,
    rpc,
    contract: 'holdings distributor',
    codes: DISTRIBUTOR_REFUSAL,
    contractRefusals: CONTRACT_REFUSALS,
  })
  const { passphrase, refused, onChain, simulate, view } = calls
  const { preparedForOfficers, authorizedByOfficers } = officerCalls({ rpc, contract: address, codes: DISTRIBUTOR_REFUSAL, calls })

  function answer(server: Server, method: string, args: Array<xdr.ScVal> = [], contract = address): Promise<unknown> {
    return view(server, Operation.invokeContractFunction({ contract, function: method, args }))
  }

  function unlikeADistributor() {
    return refused(DISTRIBUTOR_REFUSAL.UNEXPECTED_RESPONSE, `${address} did not answer like a holdings distributor`)
  }

  async function contractsOf(server: Server): Promise<{ token: string; paymentAsset: string } | undefined> {
    const contracts = await answer(server, 'contracts')
    return isRecord(contracts) && typeof contracts.token === 'string' && typeof contracts.payment_asset === 'string'
      ? { token: contracts.token, paymentAsset: contracts.payment_asset }
      : undefined
  }

  function depositing(amount: bigint, paymentAsset: string): TreasuryCall {
    return {
      method: 'deposit',
      operation: (treasury, auth) =>
        Operation.invokeContractFunction({
          contract: address,
          function: 'deposit',
          args: [scv.i128(amount), scv.address(treasury)],
          auth,
        }),
      covers: (entry, treasury) => coversDeposit(entry, { distributor: address, treasury, amount, paymentAsset }),
      authorized: 'Deposit authorized',
    }
  }

  /**
   * The claim of `holders`, simulated, for anyone to relay; halved for as long as the network has no
   * room for it. The network and its RPC endpoints word their limits differently, so every failure
   * but the contract's own refusal is taken for one.
   */
  async function claimsOf(server: Server, holders: Array<string>): Promise<Array<ClaimBatch>> {
    const operation = Operation.invokeContractFunction({
      contract: address,
      function: 'claim',
      args: [scv.vec(holders.map(scv.address))],
    })
    const simulation = await simulate(server, operation)
    if (Api.isSimulationSuccess(simulation)) return [{ chainId, holders, invocation: operation.toXDR('base64') }]
    if (holders.length === 1 || simulation.error.startsWith('HostError: Error(Contract, ')) {
      throw new SorobanSimulationError(simulation.error)
    }
    const halves = groupsOf(holders, Math.ceil(holders.length / 2))
    return (await Promise.all(halves.map((half) => claimsOf(server, half)))).flat()
  }

  return {
    deposit: async ({ treasury, amount, validUntil }) => {
      if (!StrKey.isValidEd25519PublicKey(treasury)) {
        return refused(DISTRIBUTOR_REFUSAL.INVALID_TREASURY, `${treasury} is not an account address`)
      }
      if (amount <= 0n) return refused(DISTRIBUTOR_REFUSAL.INVALID_AMOUNT, `A deposit of ${amount} is not positive`)
      const contracts = await onChain(async (server) => {
        const read = await contractsOf(server)
        return read === undefined ? unlikeADistributor() : succeed(read, `The contracts of ${address}`)
      })
      if (!contracts.success) return contracts
      const { paymentAsset } = contracts.data
      const prepared = await preparedForOfficers({ treasury, validUntil }, depositing(amount, paymentAsset))
      return prepared.success ? succeed({ ...prepared.data, amount, paymentAsset }, prepared.message) : prepared
    },

    authorizeDeposit: ({ prepared, signatures }) =>
      authorizedByOfficers({ ...prepared, signatures }, depositing(prepared.amount, prepared.paymentAsset)),

    claim: async ({ holders }) => {
      const invalid = holders.filter((holder) => !StrKey.isValidEd25519PublicKey(holder))
      if (invalid.length > 0) return refused(DISTRIBUTOR_REFUSAL.INVALID_HOLDER, `Not account addresses: ${invalid.join(', ')}`)
      return onChain(async (server) => {
        const [contracts, paused] = await Promise.all([contractsOf(server), answer(server, 'paused')])
        if (contracts === undefined) return unlikeADistributor()
        if (paused === true) return refused(DISTRIBUTOR_REFUSAL.PAUSED, `${address} is paused`)
        const { token, paymentAsset } = contracts
        const asset = issuedAssetOf(paymentAsset, await answer(server, 'name', [], paymentAsset), passphrase)
        if (asset === undefined) {
          return refused(DISTRIBUTOR_REFUSAL.UNEXPECTED_RESPONSE, `${address} does not pay in an issued asset, so who can receive it cannot be read`)
        }
        // Read before the shares, so a claim that lands in between cannot make the distributor look short.
        const held = await answer(server, 'balance', [scv.address(address)], paymentAsset)
        const shares = await inGroups([...new Set(holders)], async (holder) => {
          const claimable = await answer(server, 'claimable', [scv.address(holder)])
          const whitelisted = claimable === 0n && (await answer(server, 'is_transfer_whitelisted', [scv.address(holder)], token)) === true
          return { holder, claimable, whitelisted }
        })
        if (typeof held !== 'bigint') return unlikeADistributor()
        const owed = new Map<string, bigint>()
        const blocked = new Map<string, UnclaimableReason>()
        const nothingToClaim: Array<string> = []
        for (const { holder, claimable, whitelisted } of shares) {
          if (typeof claimable !== 'bigint') return unlikeADistributor()
          if (whitelisted) blocked.set(holder, UNCLAIMABLE_REASON.WHITELISTED)
          else if (claimable === 0n) nothingToClaim.push(holder)
          else owed.set(holder, claimable)
        }
        for (const [holder, reason] of await unpayableAmong(server, asset, owed)) blocked.set(holder, reason)
        const payable: Array<string> = []
        let left = held
        for (const [holder, amount] of owed) {
          if (blocked.has(holder)) continue
          if (amount > left) {
            blocked.set(holder, UNCLAIMABLE_REASON.DISTRIBUTOR_SHORT)
          } else {
            left -= amount
            payable.push(holder)
          }
        }
        const batches = await inGroups(groupsOf(payable, MAX_CLAIM_HOLDERS), (batch) => claimsOf(server, batch))
        const unclaimable = [...blocked].map(([holder, reason]) => ({ holder, reason }))
        return succeed(
          { batches: batches.flat(), nothingToClaim, unclaimable },
          `${payable.length} holders ready to be paid, ${unclaimable.length} left out`,
        )
      })
    },
  }
}
