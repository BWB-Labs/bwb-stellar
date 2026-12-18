import { Keypair, StrKey, xdr } from '@stellar/stellar-sdk/base'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CHAIN_ID } from '../../src/index.js'
import { connect, NETWORK } from '../../src/stellar/network.js'
import { scv } from '../../src/stellar/soroban.js'
import { exportVaultHistory } from '../../src/stellar/yield-export.js'
import { RPC_URL, rpcError } from './support/chain.js'
import { ASSET, CLOSE_TIME, eventIdAt, LATEST_LEDGER, stubVault, VAULT, windowEndCursor } from './support/vault.js'

const BWB = Keypair.random().publicKey()
const ANA = Keypair.random().publicKey()
const HEADER =
  'ledger,time,tx,event,address,amount,shares,share_price,total_shares_before,total_funds_before,total_shares_after,total_funds_after,income'

afterEach(() => {
  vi.unstubAllGlobals()
})

function managedFunds(total: bigint): xdr.ScVal {
  return scv.vec([
    scv.struct({
      asset: scv.address(ASSET),
      total_amount: scv.i128(total),
      idle_amount: scv.i128(0n),
      invested_amount: scv.i128(total),
      strategy_allocations: scv.vec([]),
    }),
  ])
}

type Flow = {
  ledger: number
  account: string
  amount: bigint
  shares: bigint
  sharesBefore: bigint
  fundsBefore: bigint
  name?: string
  emitter?: string
}

/** A vault event as the RPC's getEvents returns it. */
function rpcEvent(operation: 'deposit' | 'withdraw', flow: Flow) {
  const { ledger, account, amount, shares, sharesBefore, fundsBefore, name = operation, emitter = VAULT } = flow
  const before = { total_supply_before: scv.i128(sharesBefore), total_managed_funds_before: managedFunds(fundsBefore) }
  const data =
    operation === 'deposit'
      ? { depositor: scv.address(account), amounts: scv.vec([scv.i128(amount)]), df_tokens_minted: scv.i128(shares), ...before }
      : { withdrawer: scv.address(account), amounts_withdrawn: scv.vec([scv.i128(amount)]), df_tokens_burned: scv.i128(shares), ...before }
  return {
    id: eventIdAt(ledger),
    type: 'contract',
    ledger,
    ledgerClosedAt: time(ledger),
    transactionIndex: 1,
    operationIndex: 0,
    txHash: String(ledger).padStart(64, '0'),
    contractId: emitter,
    topic: [scv.string('DeFindexVault'), scv.symbol(name)].map((topic) => topic.toXDR('base64')),
    value: scv.struct(data).toXDR('base64'),
  }
}

// The spec's worked example: BWB's first deposit, Ana deposits 100, the strategy is
// harvested (+0.808), Ana withdraws everything.
const bwbDeposit = () =>
  rpcEvent('deposit', { ledger: 100, account: BWB, amount: 10_000_000n, shares: 10_000_000n, sharesBefore: 0n, fundsBefore: 0n })
const anaDeposit = () =>
  rpcEvent('deposit', {
    ledger: 200,
    account: ANA,
    amount: 1_000_000_000n,
    shares: 1_000_000_000n,
    sharesBefore: 10_000_000n,
    fundsBefore: 10_000_000n,
  })
const anaWithdraw = () =>
  rpcEvent('withdraw', {
    ledger: 300,
    account: ANA,
    amount: 1_008_000_000n,
    shares: 1_000_000_000n,
    sharesBefore: 1_010_000_000n,
    fundsBefore: 1_018_080_000n,
  })

function theExport(options: { startLedger: number; endLedger?: number; pageSize?: number } = { startLedger: 100 }) {
  return exportVaultHistory({
    chainId: CHAIN_ID.STELLAR_TESTNET,
    rpc: connect({ network: NETWORK.TESTNET, rpcUrls: [RPC_URL] }),
    vault: VAULT,
    ...options,
  })
}

/** The close time these tests give an event's ledger, 5 seconds a ledger from CLOSE_TIME; `time(0)` is the snapshot's. */
function time(ledger: number): string {
  return new Date((CLOSE_TIME + ledger * 5) * 1000).toISOString().replace('.000', '')
}

describe('exportVaultHistory', () => {
  it('writes one row per deposit and withdraw and a closing snapshot that reconcile', async () => {
    stubVault({ eventPages: [[bwbDeposit(), anaDeposit(), anaWithdraw()], []], totalShares: 10_000_000n, totalFunds: 10_080_000n })

    const { csv, problems } = await theExport()

    expect(problems).toEqual([])
    expect(csv.split('\n')).toEqual([
      HEADER,
      `100,${time(100)},${'100'.padStart(64, '0')},deposit,${BWB},10000000,10000000,,0,0,10000000,10000000,`,
      `200,${time(200)},${'200'.padStart(64, '0')},deposit,${ANA},1000000000,1000000000,10000000,10000000,10000000,1010000000,1010000000,0`,
      `300,${time(300)},${'300'.padStart(64, '0')},withdraw,${ANA},1008000000,1000000000,10080000,1010000000,1018080000,10000000,10080000,8080000`,
      `${LATEST_LEDGER},${time(0)},,snapshot,,,,10080000,10000000,10080000,10000000,10080000,0`,
      '',
    ])
  })

  it('reports a missing event when an event does not start from the shares the previous one left', async () => {
    stubVault({ eventPages: [[bwbDeposit(), anaWithdraw()]], totalShares: 10_000_000n, totalFunds: 10_080_000n })

    const { rows, problems } = await theExport()

    expect(rows).toHaveLength(3)
    expect(problems).toEqual([
      'Shares go from 10000000 to 1010000000 between ledgers 100 and 300: an event is missing',
    ])
  })

  it('reports a missing event when the events do not leave the vault’s current total supply', async () => {
    stubVault({ eventPages: [[bwbDeposit(), anaDeposit()]], totalShares: 10_000_000n, totalFunds: 10_080_000n })

    const { problems } = await theExport()

    expect(problems).toEqual([
      `The events leave 1010000000 shares but the vault holds 10000000 at ledger ${LATEST_LEDGER}: an event is missing`,
    ])
  })

  it('takes the snapshot first and leaves out events after its ledger, so a deposit landing meanwhile does not break it', async () => {
    const landedAfter = rpcEvent('deposit', { ...flowOf(LATEST_LEDGER + 1), amount: 5_000_000n, shares: 5_000_000n })
    const requests = stubVault({ eventPages: [[bwbDeposit(), landedAfter]], totalShares: 10_000_000n, totalFunds: 10_000_000n })

    const { rows, problems } = await theExport()

    expect(problems).toEqual([])
    expect(rows.map(({ ledger, event }) => [ledger, event])).toEqual([
      [100, 'deposit'],
      [LATEST_LEDGER, 'snapshot'],
    ])
    const methods = requests.map(({ method }) => method)
    expect(methods.indexOf('getLatestLedger')).toBeLessThan(methods.indexOf('getEvents'))
    expect(requests.find(({ method }) => method === 'getEvents')?.params).toMatchObject({ endLedger: LATEST_LEDGER + 1 })
  })

  it('stops after the end ledger, which it includes, and writes no snapshot, since the RPC serves no past state', async () => {
    const requests = stubVault({ eventPages: [[bwbDeposit(), anaDeposit(), anaWithdraw()]] })

    const { csv, problems } = await theExport({ startLedger: 100, endLedger: 200 })

    expect(problems).toEqual([])
    expect(csv.split('\n').map((line) => line.split(',')[3])).toEqual(['event', 'deposit', 'deposit', undefined])
    expect(requests.filter(({ method }) => method === 'getEvents').map(({ params }) => params)).toEqual([
      // getEvents' endLedger is exclusive.
      expect.objectContaining({ startLedger: 100, endLedger: 201, filters: [{ type: 'contract', contractIds: [VAULT] }] }),
    ])
  })

  it('leaves out the vault’s other events and events of other contracts', async () => {
    const other = StrKey.encodeContract(Buffer.alloc(32, 9))
    stubVault({
      eventPages: [
        [
          bwbDeposit(),
          rpcEvent('deposit', { ...flowOf(200), name: 'rebalance' }),
          rpcEvent('deposit', { ...flowOf(250), emitter: other }),
        ],
      ],
      totalShares: 10_000_000n,
      totalFunds: 10_000_000n,
    })

    const { rows, problems } = await theExport()

    expect(rows.map(({ event }) => event)).toEqual(['deposit', 'snapshot'])
    expect(problems).toEqual([])
  })

  it('follows the cursor past a full page', async () => {
    const full = [bwbDeposit(), anaDeposit()]
    const requests = stubVault({ eventPages: [full, [anaWithdraw()]], totalShares: 10_000_000n, totalFunds: 10_080_000n })

    const { rows, problems } = await theExport({ startLedger: 100, pageSize: 2 })

    expect(rows.map(({ ledger }) => ledger)).toEqual([100, 200, 300, LATEST_LEDGER])
    expect(problems).toEqual([])
    expect(requests.filter(({ method }) => method === 'getEvents').map(({ params }) => params)).toEqual([
      expect.objectContaining({ startLedger: 100, pagination: { limit: 2 } }),
      expect.objectContaining({ pagination: { cursor: full[1]?.id, limit: 2 } }),
    ])
  })

  it('follows the cursor past a short page whose scan window ended before the range', async () => {
    const requests = stubVault({
      eventPages: [{ events: [bwbDeposit()], windowEnd: 150 }, [anaDeposit(), anaWithdraw()]],
      totalShares: 10_000_000n,
      totalFunds: 10_080_000n,
    })

    const { rows, problems } = await theExport({ startLedger: 100 })

    expect(rows.map(({ ledger }) => ledger)).toEqual([100, 200, 300, LATEST_LEDGER])
    expect(problems).toEqual([])
    expect(requests.filter(({ method }) => method === 'getEvents').map(({ params }) => params)).toEqual([
      expect.objectContaining({ startLedger: 100 }),
      expect.objectContaining({ pagination: { cursor: windowEndCursor(150), limit: 1_000 } }),
    ])
  })

  it('follows the cursor past an empty window before the range ends', async () => {
    stubVault({
      eventPages: [{ events: [], windowEnd: 150 }, [bwbDeposit()]],
      totalShares: 10_000_000n,
      totalFunds: 10_000_000n,
    })

    const { rows, problems } = await theExport({ startLedger: 100 })

    expect(rows.map(({ ledger }) => ledger)).toEqual([100, LATEST_LEDGER])
    expect(problems).toEqual([])
  })

  it('says the events are gone when the start ledger is past the RPC’s retention', async () => {
    stubVault({ eventPages: [() => rpcError(-32600, 'startLedger must be between the oldest ledger: 4000 and the latest ledger: 5000')] })

    await expect(theExport()).rejects.toThrow(/keeps about seven days of events.*oldest ledger: 4000/)
  })
})

function flowOf(ledger: number): Flow {
  return { ledger, account: ANA, amount: 5n, shares: 5n, sharesBefore: 10_000_000n, fundsBefore: 10_000_000n }
}
