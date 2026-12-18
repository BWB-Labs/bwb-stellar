import type { Api } from '@stellar/stellar-sdk/rpc'

import { sharePriceOf, YIELD_OPERATION, type YieldOperation } from '../yield.js'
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

/** The CSV's columns: a header and how a row gives its value. */
const COLUMNS: Array<[string, (row: HistoryRow) => unknown]> = [
  ['ledger', (row) => row.ledger],
  ['time', (row) => row.time],
  ['tx', (row) => row.tx],
  ['event', (row) => row.event],
  ['address', (row) => row.address],
  ['amount', (row) => row.amount],
  ['shares', (row) => row.shares],
  ['share_price', (row) => row.sharePrice],
  ['total_shares_before', (row) => row.totalSharesBefore],
  ['total_funds_before', (row) => row.totalFundsBefore],
  ['total_shares_after', (row) => row.totalSharesAfter],
  ['total_funds_after', (row) => row.totalFundsAfter],
  ['income', (row) => row.income],
]

const TX_AND_OP_BITS = 0xffff_ffffn

/**
 * Where a getEvents cursor points: its ledger, and whether it marks the end of the scan window
 * (stellar-rpc's MaxCursor with the window's last ledger, every transaction and operation bit
 * set) rather than the last event of a full page. Undefined for a cursor in another format.
 */
function cursorPosition(cursor: string): { ledger: number; windowEnd: boolean } | undefined {
  const [, toid] = /^(\d+)-\d+$/.exec(cursor) ?? []
  if (toid === undefined) return undefined
  const id = BigInt(toid)
  return { ledger: Number(id >> 32n), windowEnd: (id & TX_AND_OP_BITS) === TX_AND_OP_BITS }
}

/**
 * The vault's events from `startLedger` through `lastLedger`.
 * stellar-rpc scans at most 10,000 ledgers a request and returns a page shorter than the limit,
 * or empty, when that window ends; its cursor then marks the window's last ledger. So paging
 * goes on until an event or a window end passes the range or reaches the chain's tip, not until
 * a short page.
 */
async function vaultEvents(
  rpc: StellarRpc,
  { vault, startLedger, lastLedger, pageSize }: { vault: string; startLedger: number; lastLedger: number; pageSize: number },
): Promise<Array<Api.EventResponse>> {
  const filters: Array<Api.EventFilter> = [{ type: 'contract', contractIds: [vault] }]
  // getEvents' endLedger is exclusive.
  const endLedger = lastLedger + 1
  try {
    return await rpc(async (server) => {
      const found: Array<Api.EventResponse> = []
      let cursor: string | undefined
      for (;;) {
        const page = await server.getEvents(
          cursor === undefined ? { filters, startLedger, endLedger, limit: pageSize } : { filters, cursor, limit: pageSize },
        )
        const inRange = page.events.filter(({ ledger }) => ledger <= lastLedger)
        found.push(...inRange)
        if (inRange.length < page.events.length) return found
        const position = cursorPosition(page.cursor)
        if (position === undefined) throw new Error(`unreadable cursor "${page.cursor}"`)
        if (position.windowEnd && position.ledger >= Math.min(lastLedger, page.latestLedger)) return found
        if (page.cursor === cursor) throw new Error(`the cursor did not move past "${cursor}"`)
        cursor = page.cursor
      }
    })
  } catch (error) {
    throw new Error(
      `The RPC did not return the vault's events from ledger ${startLedger} (it keeps about seven days of events): ${error instanceof Error ? error.message : JSON.stringify(error)}`,
    )
  }
}

/**
 * Reads the vault's deposit and withdraw events over a ledger range from the RPC and builds the
 * reconciling export. Without `endLedger` the vault's totals are read first, and the range runs
 * to the ledger of that snapshot, which closes it: a deposit landing after the read is left out
 * of both. With `endLedger` (included) there is no snapshot, since the RPC serves no past state.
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

  const snapshot = endLedger === undefined ? await stellarYield(chainId, rpc, vault).read() : undefined
  if (snapshot?.success === false) throw new Error(`The vault could not be read for the closing snapshot: ${snapshot.message}`)
  const lastLedger = snapshot?.data.ledger ?? endLedger
  if (lastLedger === undefined) throw new Error('No end ledger and no snapshot')

  for (const event of await vaultEvents(rpc, { vault, startLedger, lastLedger, pageSize })) {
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
      sharePrice: sharePriceOf(totalFundsBefore, totalSharesBefore),
      totalSharesBefore,
      totalFundsBefore,
      totalSharesAfter: totalSharesBefore + sign * shares,
      totalFundsAfter: totalFundsBefore + sign * amount,
      income: last === undefined ? undefined : totalFundsBefore - last.totalFundsAfter,
    })
  }

  if (snapshot !== undefined) {
    const { ledger, closeTime, totalShares, totalFunds } = snapshot.data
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
      sharePrice: sharePriceOf(totalFunds, totalShares),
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
  const lines = rows.map((row) => COLUMNS.map(([, value]) => String(value(row) ?? '')).join(','))
  return [COLUMNS.map(([header]) => header).join(','), ...lines, ''].join('\n')
}
