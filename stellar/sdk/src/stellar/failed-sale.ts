import { Asset, Keypair, StrKey, xdr } from '@stellar/stellar-sdk/base'
import type { Server } from '@stellar/stellar-sdk/rpc'

import { UNPAYABLE_REASON, type UnpayableReason } from '../sale.js'
import { isRecord } from './contract-calls.js'

/** The most investors, and the most event units, the contract refunds in one call. */
const MAX_BATCH_BUYERS = 16
const MAX_BATCH_UNITS = 48
/** What a buyer costs a call in event units, besides one for each investment they hold. */
const UNITS_PER_BUYER = 2
/** The most ledger entries an RPC endpoint reads in one request. */
const MAX_LEDGER_KEYS = 200
/** The most reads one plan sends an RPC endpoint at once. */
const CALLS_AT_ONCE = 16

/** What a buyer still holds in a sale: how many investments, and what they paid for them. */
export type Holding = { buyer: string; investments: number; paid: bigint }

/** A buyer's holding from the sale's answer: none for a buyer with nothing reserved, undefined when it cannot be read. */
export function holdingsIn(buyer: string, reservation: unknown): Array<Holding> | undefined {
  if (reservation === null) return []
  if (!isRecord(reservation) || typeof reservation.paid !== 'bigint' || !isRecord(reservation.purchases)) return undefined
  return [{ buyer, investments: Object.keys(reservation.purchases).length, paid: reservation.paid }]
}

/** The buyers in batches the contract accepts, in the order given. */
export function batchesOf(holdings: Array<Holding>): Array<Array<string>> {
  const batches: Array<{ buyers: Array<string>; units: number }> = []
  for (const { buyer, investments } of holdings) {
    const units = UNITS_PER_BUYER + investments
    const batch = batches.at(-1)
    if (batch !== undefined && batch.buyers.length < MAX_BATCH_BUYERS && batch.units + units <= MAX_BATCH_UNITS) {
      batch.buyers.push(buyer)
      batch.units += units
    } else {
      batches.push({ buyers: [buyer], units })
    }
  }
  return batches.map(({ buyers }) => buyers)
}

/** The issued asset `contract` moves, from the name it answers; undefined for a token of any other kind. */
export function issuedAssetOf(contract: string, name: unknown, passphrase: string): Asset | undefined {
  const [code, issuer] = typeof name === 'string' ? name.split(':') : []
  if (code === undefined || issuer === undefined) return undefined
  try {
    const asset = new Asset(code, issuer)
    return asset.contractId(passphrase) === contract ? asset : undefined
  } catch {
    return undefined
  }
}

async function trustlinesOf(server: Server, asset: Asset, accounts: Array<string>): Promise<Map<string, xdr.TrustLineEntry>> {
  const trustlines = new Map<string, xdr.TrustLineEntry>()
  for (const group of groupsOf(accounts, MAX_LEDGER_KEYS)) {
    const { entries } = await server.getLedgerEntries(
      ...group.map((account) =>
        xdr.LedgerKey.trustline(
          new xdr.LedgerKeyTrustLine({ accountId: Keypair.fromPublicKey(account).xdrPublicKey(), asset: asset.toTrustLineXDRObject() }),
        ),
      ),
    )
    for (const { val } of entries) {
      if (val.type === 'trustline') trustlines.set(StrKey.encodeEd25519PublicKey(val.trustLine.accountId.ed25519.value), val.trustLine)
    }
  }
  return trustlines
}

/**
 * Why a payment to a trustline would fail, by the checks the asset's contract makes: only
 * `AUTHORIZED_FLAG` lets it receive, so a frozen balance that keeps its offers cannot, and the
 * balance must stay under the limit with what its open offers may still buy.
 */
function blockOf(trustline: xdr.TrustLineEntry | undefined, paid: bigint): UnpayableReason | undefined {
  if (trustline === undefined) return UNPAYABLE_REASON.TRUSTLINE_MISSING
  const { flags, balance, limit, ext } = trustline
  if ((flags & xdr.TrustLineFlags.authorizedFlag.value) === 0) return UNPAYABLE_REASON.BALANCE_FROZEN
  const buying = ext.type === 'v1' ? ext.v1.liabilities.buying : 0n
  return balance + paid > limit - buying ? UNPAYABLE_REASON.TRUSTLINE_LIMIT_EXCEEDED : undefined
}

/** The accounts a payment in `asset` of the amount each is owed would fail to reach, each with the reason. */
export async function unpayableAmong(server: Server, asset: Asset, owed: Map<string, bigint>): Promise<Map<string, UnpayableReason>> {
  const trustlines = await trustlinesOf(server, asset, [...owed.keys()])
  const unpayable = new Map<string, UnpayableReason>()
  for (const [account, amount] of owed) {
    const reason = account === asset.getIssuer() ? undefined : blockOf(trustlines.get(account), amount)
    if (reason !== undefined) unpayable.set(account, reason)
  }
  return unpayable
}

export function groupsOf<T>(items: Array<T>, size: number): Array<Array<T>> {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, group) => items.slice(group * size, (group + 1) * size))
}

/** `call` over every item, at most `CALLS_AT_ONCE` at a time, with the answers in the items' order. */
export async function inGroups<T, R>(items: Array<T>, call: (item: T) => Promise<R>): Promise<Array<R>> {
  const answers: Array<R> = []
  for (const group of groupsOf(items, CALLS_AT_ONCE)) answers.push(...(await Promise.all(group.map(call))))
  return answers
}
