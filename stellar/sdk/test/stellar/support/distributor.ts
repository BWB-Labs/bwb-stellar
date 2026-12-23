import { Keypair, Networks, scValToNative, xdr } from '@stellar/stellar-sdk/base'

import { NETWORK, usdcOf } from '../../../src/stellar/network.js'
import { scv } from '../../../src/stellar/soroban.js'
import { stubJsonRpc } from './chain.js'
import {
  contractCall,
  entryFor,
  LATEST_LEDGER,
  refusedWith,
  relayedCall,
  simulatedWith,
  trustlineEntry,
  TRUSTLINE_LIMIT,
  type HeldTrustline,
} from './soroban.js'
import { LATEST_LEDGER_ANSWER, ledgerSettings } from './treasury.js'
import { callOf, type ContractCall } from './vault.js'

export const DISTRIBUTOR = 'CCJ5MOSXNJUXANFVQS7JKYC7UCMNUDLZ7EOAPXKOU2CXQGDZV365EYGG'
export const QUOTA_TOKEN = 'CACNDXN74YKAIIGATVUZCSZHAKKWA5MARPX7FV4IEIDPGYIN6XLSZZWT'
export const TREASURY = Keypair.random().publicKey()
export const PAYMENT = usdcOf(NETWORK.TESTNET)
export const PAYMENT_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'

/** The simulation of a claim the network has no room for, with the refused payment of an earlier holder still in its log. */
export const OUT_OF_BUDGET = {
  latestLedger: LATEST_LEDGER,
  error: 'HostError: Error(Budget, ExceededLimit)\n\nEvent log (newest first):\n   0: [Diagnostic Event] data:["contract try_call failed", Error(Contract, #13)]',
  events: [],
}

/** The same from the RPC endpoint itself, as testnet's words it. */
export const TOO_MANY_ENTRIES = {
  latestLedger: LATEST_LEDGER,
  error: "the simulation read more than 400 ledger entries, the most a transaction's footprint may hold",
  events: [],
}

const MAGNITUDE = 10n ** 18n

/** The entry a deposit asks `signer` for: the deposit and, under it, the asset's one transfer. */
export function depositEntry({
  distributor = DISTRIBUTOR,
  amount = 1_000n,
  caller = TREASURY,
  asset = PAYMENT.contract,
  payer = caller,
  recipient = distributor,
  moved = amount,
  signer = caller,
  alsoAuthorized = [],
}: {
  distributor?: string
  amount?: bigint
  caller?: string
  asset?: string
  payer?: string
  recipient?: string
  moved?: bigint
  signer?: string
  alsoAuthorized?: Array<xdr.SorobanAuthorizedFunction>
} = {}) {
  return entryFor(
    contractCall(distributor, 'deposit', [scv.i128(amount), scv.address(caller)]),
    [contractCall(asset, 'transfer', [scv.address(payer), scv.address(recipient), scv.i128(moved)]), ...alsoAuthorized],
    signer,
  )
}

export type DistributorState = {
  quotas?: Record<string, bigint>
  /** Each holder's trustline, `null` for none; a holder left out has an empty one with room. */
  trustlines?: Record<string, HeldTrustline | null>
  whitelisted?: Array<string>
  /** Overrides by method name. */
  answers?: Record<string, (call: ContractCall) => Record<string, unknown>>
}

/**
 * Stubs an RPC in front of a holdings distributor that keeps the contract's rules: a deposit raises
 * what one quota has earned, rounded down, and a claim pays each holder what their quotas earned less
 * what they were paid, passing over whoever the asset refuses. `land` applies a planned claim and
 * answers whom it paid how much; `trustlines` can change between calls.
 */
export function stubDistributor({ quotas = {}, trustlines = {}, whitelisted = [], answers = {} }: DistributorState = {}) {
  const supply = Object.values(quotas).reduce((sum, held) => sum + held, 0n)
  const credited: Record<string, bigint> = {}
  let perQuota = 0n
  let pot = 0n

  const earned = (holder: string) => ((quotas[holder] ?? 0n) * perQuota) / MAGNITUDE
  const owed = (holder: string) => earned(holder) - (credited[holder] ?? 0n)
  const trustlineOf = (holder: string) => (trustlines[holder] === undefined ? {} : trustlines[holder])

  function takes(holder: string, amount: bigint) {
    if (holder === PAYMENT_ISSUER) return true
    const trustline = trustlineOf(holder)
    if (trustline === null) return false
    const { flags = 1, balance = 0n, limit = TRUSTLINE_LIMIT, buying = 0n } = trustline
    return flags === 1 && balance + amount <= limit - buying
  }

  function pay(holders: Array<string>) {
    const paid: Record<string, bigint> = {}
    for (const holder of holders) {
      const amount = owed(holder)
      if (amount <= 0n || whitelisted.includes(holder) || amount > pot || !takes(holder, amount)) continue
      credited[holder] = earned(holder)
      pot -= amount
      paid[holder] = amount
    }
    return paid
  }

  const views: Record<string, (args: Array<unknown>) => xdr.ScVal> = {
    contracts: () => scv.struct({ payment_asset: scv.address(PAYMENT.contract), token: scv.address(QUOTA_TOKEN) }),
    paused: () => scv.bool(false),
    name: () => scv.string(`USDC:${PAYMENT_ISSUER}`),
    balance: () => scv.i128(pot),
    claimable: ([holder]) => scv.i128(whitelisted.includes(String(holder)) ? 0n : owed(String(holder))),
    is_transfer_whitelisted: ([holder]) => scv.bool(whitelisted.includes(String(holder))),
    claim: () => xdr.ScVal.scvVoid(),
  }

  const requests = stubJsonRpc(({ method, params }) => {
    if (method === 'getNetwork') return { passphrase: Networks.TESTNET, protocolVersion: 23 }
    if (method === 'getLatestLedger') return LATEST_LEDGER_ANSWER
    if (method === 'getLedgerEntries') {
      const keys = typeof params === 'object' && params !== null && 'keys' in params && Array.isArray(params.keys) ? params.keys : []
      const held = Object.keys(quotas).flatMap((holder) => {
        const trustline = trustlineOf(holder)
        return trustline === null ? [] : [trustlineEntry(holder, trustline)]
      })
      return { entries: [...ledgerSettings(), ...held].filter(({ key }) => keys.includes(key)), latestLedger: LATEST_LEDGER }
    }
    const call = callOf(params)
    const override = answers[call.method]
    if (override !== undefined) return override(call)
    if (call.method === 'deposit') {
      const [amount, caller] = call.args.map((arg) => scValToNative(arg))
      return simulatedWith(xdr.ScVal.scvVoid(), { auth: [depositEntry({ amount, caller })] })
    }
    const view = views[call.method]
    return view === undefined ? refusedWith(1) : simulatedWith(view(call.args.map((arg) => scValToNative(arg))))
  })

  return {
    requests,
    trustlines,
    pot: () => pot,
    deposit(amount: bigint) {
      perQuota += (amount * MAGNITUDE) / supply
      pot += amount
    },
    /** The owner takes `amount` back into its own account. */
    withdraw(amount: bigint) {
      pot -= amount
    },
    land: (invocation: string) => pay(relayedCall(invocation).args[0]),
  }
}
