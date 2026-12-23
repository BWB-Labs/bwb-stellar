import { readFileSync } from 'node:fs'

import { FeeBumpTransaction, Networks, scValToNative, StrKey, TransactionBuilder, xdr } from '@stellar/stellar-sdk/base'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'

import { reconcile, sharePriceOf } from '../src/index.js'

type Money = { amount: string; decimals: number; currency: string }

type Sent = { transaction: string; feeBump?: string }

type Entry = { transaction: string; event: string }

type Transfer = {
  id: string
  holder: string
  from: string
  state: string
  quote: { maxFee: Money }
  allowance?: Sent
  source?: Sent & { sent: Money }
  circle?: { messageHash: string; fee: Money }
  destination?: Sent & { received: Money }
}

type Withdrawal = { id: string; holder: string; ticket: string; source: Sent & { sent: Money }; fee: Money; paid: Money }

type Answer = { subject: string; state: string; operation: string; allowed: boolean }

type BrlOperation = {
  id: string
  kind: 'deposit' | 'withdrawal'
  holder: string
  state: string
  chain?: string
  asked: Money
  due?: Money
  fee?: Money
  payout?: string
  transfer?: Sent & { amount: Money }
}

type Saved = Sent & { envelope: string; events?: Array<string> }

type Offering = {
  sale: string
  unitsSold: string
  invested: Money
  investments: Array<{ id: string; investor: string; state: string; amount: Money; units?: string; payment?: Entry; refund?: string; distribution?: string; office?: string }>
  refunds: Array<{ id: string; transactions: Array<Sent>; entries: Array<Entry & { investor: string; amount: Money; reverses: Array<string> }> }>
  distributions: Array<{ id: string; transactions: Array<Sent>; shares: Array<Entry & { payee: string; percentage: number; treasury: string; amount: Money }>; deliveries: Array<Entry> }>
}

const EVIDENCE = '../../../docs/scf/evidence'
const WHOLE = 10_000n
const BRS_ISSUER = 'GDEIXKPKSWNJNZ6LUN6DLGHKXFHSDIVHST47ZWALZYGNXNJ2ZQQ6R4G6'

const textOf = (file: string) => readFileSync(new URL(`${EVIDENCE}/${file}`, import.meta.url), 'utf8')

const read = (file: string) => JSON.parse(textOf(file))

const transfers: Array<Transfer> = read('d5/transfers.json').transfers
const withdrawals: Array<Withdrawal> = read('d5/withdrawals.json').withdrawals
const answers: Array<Answer> = read('d4/access.json').answers
const brlOperations: Array<BrlOperation> = read('d4/brl-operations.json').operations
const saved: Array<Saved> = read('d4/stellar-transactions.json').transactions
const offerings: Array<Offering> = read('d3/offerings.json').offerings

function schemaErrors(name: string) {
  const ajv = new Ajv2020({ allErrors: true, strictRequired: false })
  ajv.validate(read(`${name}.schema.json`), read(`${name}.json`))
  return ajv.errors ?? []
}

const repeated = (values: Array<string>) => values.filter((value, index) => values.indexOf(value) !== index)

const hashesOf = (sent: Sent | undefined) => (sent ? [sent.transaction, ...(sent.feeBump ? [sent.feeBump] : [])] : [])

const totalOf = (amounts: Array<Money>) => amounts.reduce((sum, { amount }) => sum + BigInt(amount), 0n)

const unitsOf = ({ amount, decimals }: Money) => ({ units: BigInt(amount), decimals })

/** The one payment a saved transaction makes, which its one event has to repeat. */
function paymentOf(sent: Sent | undefined) {
  const copy = saved.find((entry) => sent && hashesOf(entry).includes(sent.transaction))
  if (!copy) throw new Error(`No saved copy of ${sent?.transaction}`)
  const signed = TransactionBuilder.fromXDR(copy.envelope, Networks.TESTNET)
  const { operations } = signed instanceof FeeBumpTransaction ? signed.innerTransaction : signed
  const [payment] = operations
  if (operations.length !== 1 || payment?.type !== 'payment' || !payment.source) throw new Error(`${copy.transaction} is not one payment`)
  const { source: from, destination: to, asset } = payment
  const units = BigInt(payment.amount.replace('.', ''))
  const events = (copy.events ?? []).map((event) => {
    const { topics, data } = xdr.ContractEvent.fromXDR(event, 'base64').body.v0
    return [...topics, data].map((value) => scValToNative(value))
  })
  expect(events).toEqual([['transfer', from, to, `${asset}`, units]])
  return { from, to, asset: `${asset}`, units }
}

/** What a sale paid out in a saved transaction, by the position of each transfer: the one right before a share or a refund. */
function paidBySale(sale: string, transaction: string) {
  const copy = saved.find((entry) => entry.transaction === transaction)
  if (!copy) throw new Error(`No saved copy of ${transaction}`)
  const events = (copy.events ?? []).map((event) => {
    const { contractId, body } = xdr.ContractEvent.fromXDR(event, 'base64')
    return { contract: contractId && StrKey.encodeContract(contractId.value), values: [...body.v0.topics, body.v0.data].map((value) => scValToNative(value)) }
  })
  return events.flatMap(({ contract, values: [name, account] }, position): Array<[string, string]> => {
    if (contract !== sale || !['payment_withdrawn', 'refunded'].includes(name)) return []
    const [kind, from, to, , units] = events[position - 1]?.values ?? []
    expect([kind, from, to]).toEqual(['transfer', sale, account])
    return [[`${transaction} 0:${position - 1}`, `${units}`]]
  })
}

const wei = ({ amount, decimals }: Money) => BigInt(amount) * 10n ** BigInt(18 - decimals)

const isUnderOneCent = (left: bigint) => left >= 0n && left < 10n ** 16n

describe('the export of transfers between Base and Stellar', () => {
  it('follows its public schema', () => {
    expect(schemaErrors('d5/transfers')).toEqual([])
  })

  it('holds one record per transfer id', () => {
    expect(repeated(transfers.map(({ id }) => id))).toEqual([])
  })

  it('uses no transaction and no Circle message twice', () => {
    const used = transfers.flatMap(({ allowance, source, circle, destination }) => [
      ...hashesOf(allowance),
      ...hashesOf(source),
      ...(circle ? [circle.messageHash] : []),
      ...hashesOf(destination),
    ])

    expect(repeated(used)).toEqual([])
  })

  it('reconciles every transfer: what left the source equals what arrived plus the fee Circle kept, within the quoted fee', () => {
    const unreconciled = transfers.filter(({ quote, source, circle, destination }) => {
      if (!source || !circle || !destination) return false
      const sides = { sent: unitsOf(source.sent), received: unitsOf(destination.received), fee: unitsOf(circle.fee) }
      return !reconcile(sides).success || BigInt(circle.fee.amount) > BigInt(quote.maxFee.amount)
    })

    expect(unreconciled).toEqual([])
  })
})

describe('the export of withdrawals in reais', () => {
  it('follows its public schema', () => {
    expect(schemaErrors('d5/withdrawals')).toEqual([])
  })

  it('pays each withdrawal once, with a payment no other withdrawal or transfer uses', () => {
    const payments = withdrawals.flatMap(({ source }) => hashesOf(source))

    expect(repeated(withdrawals.map(({ id }) => id))).toEqual([])
    expect(repeated(withdrawals.map(({ ticket }) => ticket))).toEqual([])
    expect(repeated([...payments, ...transfers.flatMap(({ source, destination }) => [...hashesOf(source), ...hashesOf(destination)])])).toEqual([])
  })

  it('pays in reais what was sent less the fee, to the cent', () => {
    const wrong = withdrawals.filter(({ source, fee, paid }) => !isUnderOneCent(wei(source.sent) - wei(fee) - wei(paid)))

    expect(wrong).toEqual([])
  })

  it('belongs to holders who also brought USDC from Stellar to Base', () => {
    const converted = transfers.filter(({ state, from }) => state === 'confirmed' && from === 'stellar').map(({ holder }) => holder)

    expect(withdrawals.filter(({ holder }) => !converted.includes(holder))).toEqual([])
  })
})

describe('the recorded access of each verification state', () => {
  it('follows its public schema', () => {
    expect(schemaErrors('d4/access')).toEqual([])
  })

  it('answers every operation once in every state of a person and of an organization', () => {
    const asked = answers.map(({ subject, state, operation }) => `${subject} ${state} ${operation}`)

    expect(repeated(asked)).toEqual([])
    for (const subject of ['person', 'organization']) {
      const states = new Set(answers.filter((answer) => answer.subject === subject).map(({ state }) => state))
      expect(asked.filter((question) => question.startsWith(`${subject} `))).toHaveLength(states.size * 4)
    }
  })

  it('lets an operation start in the approved state, and in no other', () => {
    expect(answers.filter(({ state, allowed }) => allowed !== (state === 'approved'))).toEqual([])
  })
})

describe('the export of deposits and withdrawals in reais', () => {
  const inState = (state: string) => brlOperations.filter((operation) => operation.state === state)

  it('follows its public schema', () => {
    expect(schemaErrors('d4/brl-operations')).toEqual([])
  })

  it('holds one record and one final state per operation, and uses no transaction twice', () => {
    expect(repeated(brlOperations.map(({ id }) => id))).toEqual([])
    expect(repeated(brlOperations.flatMap(({ transfer }) => hashesOf(transfer)))).toEqual([])
  })

  it('has confirmed, failed, expired and rejected operations, and no other case', () => {
    expect(new Set(brlOperations.map(({ state }) => state))).toEqual(new Set(['confirmed', 'failed', 'expired', 'rejected']))
  })

  it('gives in every confirmed operation what was asked: what was due less the fee, to the cent', () => {
    for (const { kind, asked, due, fee, payout, transfer } of inState('confirmed')) {
      if (!due || !fee || !transfer) throw new Error('A confirmed operation lacks its amounts')
      expect(isUnderOneCent(wei(due) - wei(fee) - wei(asked))).toBe(true)
      expect(transfer.amount).toEqual(kind === 'deposit' ? asked : due)
      expect(payout).toBe(kind === 'deposit' ? undefined : 'paid')
    }
  })

  it('joins every confirmed operation on Stellar to a payment of its BRS, in its amount, between the platform and its holder', () => {
    const onStellar = inState('confirmed').filter(({ chain }) => chain === 'stellar')
    const sides = onStellar.map(({ kind, holder, transfer }) => {
      const { from, to, asset, units } = paymentOf(transfer)
      expect({ asset, units: `${units}`, currency: transfer?.amount.currency }).toEqual({ asset: `BRS:${BRS_ISSUER}`, units: transfer?.amount.amount, currency: 'BRS' })
      return kind === 'deposit' ? { holder, account: to, platform: from } : { holder, account: from, platform: to }
    })
    const pairs = new Set(sides.map(({ holder, account }) => `${holder} ${account}`))

    expect(onStellar.map(({ kind }) => kind).sort()).toEqual(['deposit', 'deposit', 'deposit', 'deposit', 'deposit', 'withdrawal', 'withdrawal', 'withdrawal', 'withdrawal'])
    expect(new Set(sides.map(({ platform }) => platform)).size).toBe(1)
    expect(pairs.size).toBe(new Set(sides.map(({ holder }) => holder)).size)
    expect(pairs.size).toBe(new Set(sides.map(({ account }) => account)).size)
  })

  it('reports no payment in reais for a failed withdrawal, and shows the whole amount due where the tokens had left', () => {
    for (const { due, payout, transfer } of inState('failed')) {
      expect(payout).not.toBe('paid')
      if (transfer) expect(transfer.amount).toEqual(due)
    }
  })
})

describe('the export of offerings on Stellar', () => {
  const distributions = offerings.flatMap(({ investments, distributions }) =>
    distributions.map((distribution) => ({
      ...distribution,
      raise: totalOf(investments.filter((investment) => investment.distribution === distribution.id).map(({ amount }) => amount)),
    })),
  )

  it('follows its public schema', () => {
    expect(schemaErrors('d3/offerings')).toEqual([])
  })

  it('records every event once, and shares no transaction between two operations', () => {
    const entries = offerings.flatMap(({ investments, refunds, distributions }) => [
      ...investments.flatMap(({ payment }) => (payment ? [payment] : [])),
      ...refunds.flatMap(({ entries }) => entries),
      ...distributions.flatMap(({ shares, deliveries }) => [...shares, ...deliveries]),
    ])
    const operations = offerings.flatMap(({ investments, refunds, distributions }) => [
      ...investments.flatMap(({ payment }) => hashesOf(payment)),
      ...[...refunds, ...distributions].flatMap(({ transactions }) => transactions.flatMap(hashesOf)),
    ])

    expect(repeated(entries.map(({ transaction, event }) => `${transaction} ${event}`))).toEqual([])
    expect(repeated(operations)).toEqual([])
  })

  it('rebuilds every commission and refund entry from the events of its saved transaction, and adds none when they are read twice', () => {
    for (const { sale, refunds, distributions } of offerings) {
      const recorded = [...refunds.flatMap(({ entries }) => entries), ...distributions.flatMap(({ shares }) => shares)]
      const transactions = [...refunds, ...distributions].flatMap(({ transactions }) => transactions.map(({ transaction }) => transaction))
      const rebuilt = new Map([...transactions, ...transactions].flatMap((transaction) => paidBySale(sale, transaction)))

      expect([...rebuilt].sort()).toEqual(recorded.map(({ transaction, event, amount }) => [`${transaction} ${event}`, amount.amount]).sort())
    }
  })

  it('pays each payee once per distribution, two accredited offices among them', () => {
    for (const { shares } of distributions) {
      expect(repeated(shares.map(({ payee }) => payee))).toEqual([])
      expect(repeated(shares.map(({ treasury }) => treasury))).toEqual([])
    }
    expect(distributions.map(({ shares }) => shares.filter(({ payee }) => payee.startsWith('accredited office')).length)).toEqual([2, 2, 2])
  })

  it('reproduces every share from the raise and the split, adding up to the raise', () => {
    for (const { raise, shares } of distributions) {
      const basisPoints = shares.map(({ percentage }) => BigInt(Math.round(percentage * 100)))
      const rounded = basisPoints.map((points) => (raise * points) / WHOLE)
      const left = raise - rounded.slice(0, -1).reduce((sum, amount) => sum + amount, 0n)

      expect(basisPoints.reduce((sum, points) => sum + points, 0n)).toBe(WHOLE)
      expect(shares.map(({ amount }) => BigInt(amount.amount))).toEqual([...rounded.slice(0, -1), left])
      expect(totalOf(shares.map(({ amount }) => amount))).toBe(raise)
    }
  })

  it('pays the offices whose clients invested, in equal parts of 3%, where investments credit an office', () => {
    const credited = offerings.flatMap(({ investments, distributions }) =>
      distributions.flatMap(({ id, shares }) => {
        const offices = [...new Set(investments.flatMap(({ distribution, office }) => (distribution === id && office ? [office] : [])))]
        const paid = shares.filter(({ payee }) => payee.startsWith('accredited office'))
        return offices.length > 0 ? [{ offices, paid: Object.fromEntries(paid.map(({ payee, percentage }) => [payee, percentage])) }] : []
      }),
    )

    expect(credited.map(({ offices }) => offices.length)).toEqual([2, 2])
    for (const { offices, paid } of credited) {
      expect(paid).toEqual(Object.fromEntries(offices.map((office) => [office, 3 / offices.length])))
    }
  })

  it('pays every refunded investment back once and in full, and counts it in no commission', () => {
    for (const { investments, refunds, distributions } of offerings) {
      const refunded = investments.filter(({ state }) => state === 'refunded')

      expect(refunds.flatMap(({ entries }) => entries.flatMap(({ reverses }) => reverses)).sort()).toEqual(refunded.map(({ id }) => id).sort())
      for (const { id, entries } of refunds) {
        for (const { investor, amount, reverses } of entries) {
          const paidBack = refunded.filter((investment) => investment.refund === id && investment.investor === investor && reverses.includes(investment.id))

          expect(totalOf(paidBack.map((investment) => investment.amount))).toBe(BigInt(amount.amount))
        }
      }
      if (!investments.some(({ state }) => state === 'delivered')) {
        expect(distributions.flatMap(({ shares }) => shares)).toEqual([])
      }
    }
  })

  it('counts as invested and sold only the investments paid and not refunded', () => {
    for (const { investments, invested, unitsSold } of offerings) {
      const held = investments.filter(({ state }) => state === 'paid' || state === 'delivered')

      expect(BigInt(invested.amount)).toBe(totalOf(held.map(({ amount }) => amount)))
      expect(BigInt(unitsSold)).toBe(held.reduce((sum, { units }) => sum + BigInt(units ?? 0), 0n))
    }
  })
})

describe('the export of the yield vault', () => {
  const [header = [], ...lines] = textOf('d6/vault.csv')
    .trim()
    .split('\n')
    .map((line) => line.split(','))
  const rows = lines.map((line) => {
    const cell = (name: string) => line[header.indexOf(name)] ?? ''
    const units = (name: string) => BigInt(cell(name))
    return {
      event: cell('event'),
      tx: cell('tx'),
      holder: cell('address'),
      amount: units('amount'),
      shares: units('shares'),
      sharePrice: units('share_price'),
      before: { shares: units('total_shares_before'), funds: units('total_funds_before') },
      after: { shares: units('total_shares_after'), funds: units('total_funds_after') },
      income: units('income'),
    }
  })
  const flows = rows.slice(0, -1)
  const [opening, closing] = [rows[0]?.before, rows.at(-1)?.before]
  const sumOf = (event: string, unit: 'amount' | 'shares') =>
    flows.filter((row) => row.event === event).reduce((sum, row) => sum + row[unit], 0n)

  it('holds deposits and withdrawals by numbered holders and ends with a snapshot of the vault, naming no wallet', () => {
    expect(rows.at(-1)).toMatchObject({ event: 'snapshot', tx: '', holder: '' })
    expect(new Set(flows.map(({ event }) => event))).toEqual(new Set(['deposit', 'withdraw']))
    expect(flows.filter(({ holder }) => !/^holder \d+$/.test(holder))).toEqual([])
    expect(textOf('d6/vault.csv')).not.toMatch(/G[A-Z2-7]{55}/)
  })

  it('misses no operation: every row starts from what the one before left plus its income, and no transaction repeats', () => {
    for (const [index, { before, income }] of rows.slice(1).entries()) {
      const left = rows[index]?.after
      expect(before).toEqual({ shares: left?.shares, funds: (left?.funds ?? 0n) + income })
    }
    for (const { event, amount, shares, before, after } of rows) {
      const sign = event === 'withdraw' ? -1n : 1n
      expect(after).toEqual({ shares: before.shares + sign * shares, funds: before.funds + sign * amount })
    }
    expect(repeated(flows.map(({ tx }) => tx))).toEqual([])
  })

  it("converts at the vault's share price, with nothing kept back: shares minted and amounts paid follow from its totals", () => {
    for (const { event, amount, shares, before } of flows) {
      if (event === 'deposit') expect(shares).toBe((amount * before.shares) / before.funds)
      else expect(amount).toBe((shares * before.funds) / before.shares)
    }
    for (const { sharePrice, before } of rows) {
      expect(sharePrice).toBe(sharePriceOf(before.funds, before.shares))
    }
  })

  it('withdraws every share the holder had', () => {
    const held = new Map<string, bigint>()
    for (const { event, holder, shares } of flows) {
      if (event === 'withdraw') expect(shares).toBe(held.get(holder))
      held.set(holder, event === 'deposit' ? (held.get(holder) ?? 0n) + shares : 0n)
    }
  })

  it('reconciles shares and value from the opening totals to the snapshot, with income that never falls', () => {
    const income = rows.reduce((sum, row) => sum + row.income, 0n)

    expect((opening?.shares ?? 0n) + sumOf('deposit', 'shares') - sumOf('withdraw', 'shares')).toBe(closing?.shares)
    expect((opening?.funds ?? 0n) + sumOf('deposit', 'amount') - sumOf('withdraw', 'amount') + income).toBe(closing?.funds)
    expect(rows.filter((row) => row.income < 0n)).toEqual([])
  })
})
