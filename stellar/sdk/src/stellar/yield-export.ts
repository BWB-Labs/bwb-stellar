import type { Api } from '@stellar/stellar-sdk/rpc'

import { SHARE_UNIT, YIELD_OPERATION, type YieldOperation } from '../yield.js'
import type { StellarChainId, StellarRpc } from './network.js'
import { stellarYield, vaultFlowOf } from './yield.js'

/**
 * One line of the D6 reconciliation export. A deposit or withdraw row carries the vault's
 * totals just before and just after it; a snapshot row carries the vault's totals as read at
 * the end of the range. `income` is the change in total funds since the previous row that no
 * deposit or withdraw explains: the yield the strategy reported in between, net of fees.
 */
export type HistoryRow = {
  ledger: number
  time: string
  tx: string | undefined
  event: YieldOperation | 'snapshot'
  address: string | undefined
  amount: bigint | undefined
  shares: bigint | undefined
  /** Asset units per whole share before the event, rounded down; undefined while no share exists. */
  sharePrice: bigint | undefined
  totalSharesBefore: bigint
  totalFundsBefore: bigint
  totalSharesAfter: bigint
  totalFundsAfter: bigint
  income: bigint | undefined
}

export type VaultHistory = {
  rows: Array<HistoryRow>
  /** Empty when the rows reconcile; otherwise one sentence per break found. */
  problems: Array<string>
  csv: string
}

const PAGE_SIZE = 1_000
const COLUMNS = [
  'ledger',
  'time',
  'tx',
  'event',
  'address',
  'amount',
  'shares',
  'share_price',
  'total_shares_before',
  'total_funds_before',
  'total_shares_after',
  'total_funds_after',
  'income',
] as const

function priceOf(funds: bigint, shares: bigint): bigint | undefined {
  return shares > 0n ? (funds * SHARE_UNIT) / shares : undefined
}

async function vaultEvents(
  rpc: StellarRpc,
  { vault, startLedger, endLedger, pageSize }: { vault: string; startLedger: number; endLedger?: number; pageSize: number },
): Promise<Array<Api.EventResponse>> {
  const filters: Array<Api.EventFilter> = [{ type: 'contract', contractIds: [vault] }]
  const found: Array<Api.EventResponse> = []
  let cursor: string | undefined
  for (;;) {
    let page: Api.GetEventsResponse
    try {
      page = await rpc((server) =>
        server.getEvents(
          cursor === undefined ? { filters, startLedger, endLedger, limit: pageSize } : { filters, cursor, limit: pageSize },
        ),
      )
    } catch (error) {
      throw new Error(
        `The RPC did not return the vault's events from ledger ${startLedger} (it keeps about seven days of events): ${error instanceof Error ? error.message : JSON.stringify(error)}`,
      )
    }
    const inRange = page.events.filter(({ ledger }) => endLedger === undefined || ledger <= endLedger)
    found.push(...inRange)
    if (page.events.length < pageSize || inRange.length < page.events.length) return found
    cursor = page.cursor
  }
}

/**
 * Reads the vault's deposit and withdraw events over a ledger range from the RPC and builds the
 * reconciling export. Without `endLedger` the range runs to the latest ledger and closes with a
 * snapshot of the vault's totals; with it there is no snapshot, since the RPC serves no past state.
 *
 * Checks that each event starts from the shares the previous one left (no event is missing) and
 * that the last one leaves the vault's current total supply. The RPC keeps events for about seven
 * days, so run it within a week of the flow.
 */
export async function exportVaultHistory({
  chainId,
  rpc,
  vault,
  startLedger,
  endLedger,
  pageSize = PAGE_SIZE,
}: {
  chainId: StellarChainId
  rpc: StellarRpc
  vault: string
  startLedger: number
  endLedger?: number
  pageSize?: number
}): Promise<VaultHistory> {
  const rows: Array<HistoryRow> = []
  const problems: Array<string> = []
  const previous = () => rows.at(-1)

  for (const event of await vaultEvents(rpc, { vault, startLedger, endLedger, pageSize })) {
    if (event.contractId?.contractId() !== vault) continue
    const flow = vaultFlowOf(event.topic, event.value)
    if (flow === undefined) continue
    const { operation, account, amount, shares, totalSharesBefore, totalFundsBefore } = flow
    if (totalSharesBefore === undefined || totalFundsBefore === undefined) {
      problems.push(`The ${operation} at ledger ${event.ledger} (${event.txHash}) carries no vault totals`)
      continue
    }
    const last = previous()
    if (last !== undefined && last.totalSharesAfter !== totalSharesBefore) {
      problems.push(
        `Shares go from ${last.totalSharesAfter} to ${totalSharesBefore} between ledgers ${last.ledger} and ${event.ledger}: an event is missing`,
      )
    }
    const sign = operation === YIELD_OPERATION.DEPOSIT ? 1n : -1n
    rows.push({
      ledger: event.ledger,
      time: event.ledgerClosedAt,
      tx: event.txHash,
      event: operation,
      address: account,
      amount,
      shares,
      sharePrice: priceOf(totalFundsBefore, totalSharesBefore),
      totalSharesBefore,
      totalFundsBefore,
      totalSharesAfter: totalSharesBefore + sign * shares,
      totalFundsAfter: totalFundsBefore + sign * amount,
      income: last === undefined ? undefined : totalFundsBefore - last.totalFundsAfter,
    })
  }

  if (endLedger === undefined) {
    const read = await stellarYield(chainId, rpc, vault).read()
    if (!read.success) throw new Error(`The vault could not be read for the closing snapshot: ${read.message}`)
    const { ledger, closeTime, totalShares, totalFunds } = read.data
    const last = previous()
    if (last !== undefined && last.totalSharesAfter !== totalShares) {
      problems.push(
        `The events leave ${last.totalSharesAfter} shares but the vault holds ${totalShares} at ledger ${ledger}: an event is missing`,
      )
    }
    rows.push({
      ledger,
      time: new Date(closeTime * 1000).toISOString().replace('.000Z', 'Z'),
      tx: undefined,
      event: 'snapshot',
      address: undefined,
      amount: undefined,
      shares: undefined,
      sharePrice: priceOf(totalFunds, totalShares),
      totalSharesBefore: totalShares,
      totalFundsBefore: totalFunds,
      totalSharesAfter: totalShares,
      totalFundsAfter: totalFunds,
      income: last === undefined ? undefined : totalFunds - last.totalFundsAfter,
    })
  }

  return { rows, problems, csv: csvOf(rows) }
}

function csvOf(rows: Array<HistoryRow>): string {
  const lines = rows.map((row) =>
    [
      row.ledger,
      row.time,
      row.tx,
      row.event,
      row.address,
      row.amount,
      row.shares,
      row.sharePrice,
      row.totalSharesBefore,
      row.totalFundsBefore,
      row.totalSharesAfter,
      row.totalFundsAfter,
      row.income,
    ]
      .map((value) => (value === undefined ? '' : String(value)))
      .join(','),
  )
  return [COLUMNS.join(','), ...lines, ''].join('\n')
}
