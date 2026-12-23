import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { buildAuthorizationEntryPreimage, hash, Keypair, Networks, scValToNative, xdr } from '@stellar/stellar-sdk/base'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  CHAIN_ID,
  createBwbSdk,
  DISTRIBUTOR_REFUSAL,
  UNCLAIMABLE_REASON,
  type DistributorRefusalCode,
  type HoldingsDistributor,
  type PreparedHoldingsDeposit,
} from '../../src/index.js'
import { connect, NETWORK } from '../../src/stellar/network.js'
import { toHex } from '../../src/stellar/signing.js'
import { scv } from '../../src/stellar/soroban.js'
import { accountEntry, RPC_URL, stubChain } from './support/chain.js'
import {
  depositEntry,
  DISTRIBUTOR,
  OUT_OF_BUDGET,
  PAYMENT,
  PAYMENT_ISSUER,
  QUOTA_TOKEN,
  stubDistributor,
  TOO_MANY_ENTRIES,
  TREASURY,
} from './support/distributor.js'
import {
  contractCall,
  entryFor,
  FROZEN,
  FROZEN_KEEPING_OFFERS,
  LATEST_LEDGER,
  refusedWith,
  relayedCall,
  simulatedWith,
  TRUSTLINE_LIMIT,
} from './support/soroban.js'
import { FIRST, LATEST_CLOSE_TIME, OFFICERS, SECOND, signedBy, VALID_UNTIL } from './support/treasury.js'

const AMOUNT = 1_000n
const EXPIRATION_LEDGER = 5_360

function theDistributor(address = DISTRIBUTOR): HoldingsDistributor {
  const rpc = connect({ network: NETWORK.TESTNET, rpcUrls: [RPC_URL] })
  const client = createBwbSdk({ chains: { [CHAIN_ID.STELLAR_TESTNET]: { rpc } } }).select(CHAIN_ID.STELLAR_TESTNET)
  if (!client.success) throw new Error(client.message)
  return client.data.holdingsDistributor({ address })
}

const accounts = (count: number) => Array.from({ length: count }, () => Keypair.random().publicKey())

const refusedAs = (code: DistributorRefusalCode) => ({ success: false, error: { code } })

afterEach(() => vi.unstubAllGlobals())

describe('deposit', () => {
  const depositing = { treasury: TREASURY, amount: AMOUNT, validUntil: VALID_UNTIL }

  it('returns the one entry the treasury’s officers sign, covering the deposit and the transfer it makes', async () => {
    stubDistributor()

    const deposit = await theDistributor().deposit(depositing)

    const entry = depositEntry({ amount: AMOUNT })
    expect(deposit).toEqual({
      success: true,
      data: {
        chainId: CHAIN_ID.STELLAR_TESTNET,
        treasury: TREASURY,
        amount: AMOUNT,
        paymentAsset: PAYMENT.contract,
        entry: entry.toXDR('base64'),
        entryHash: toHex(hash(buildAuthorizationEntryPreimage(entry, EXPIRATION_LEDGER, Networks.TESTNET).toXDR())),
        expirationLedger: EXPIRATION_LEDGER,
      },
      message: expect.any(String),
    })
  })

  it('accepts the entry testnet asked a deposit’s owner for', async () => {
    const entry = readFileSync(join(import.meta.dirname, 'fixtures/holdings-deposit-entry.xdr'), 'utf8')
    const paymentAsset = 'CCW4PRV5CXNVX3NBPXL5GJ4AEGRNCGQAE3TYBXXK3E6E3HPR3DTXNJGY'
    stubDistributor({
      answers: {
        contracts: () => simulatedWith(scv.struct({ payment_asset: scv.address(paymentAsset), token: scv.address(QUOTA_TOKEN) })),
        deposit: () => simulatedWith(xdr.ScVal.scvVoid(), { auth: [xdr.SorobanAuthorizationEntry.fromXDR(entry, 'base64')] }),
      },
    })

    expect(
      await theDistributor().deposit({
        treasury: 'GCNVKLDVCW2UIVIOZVDB26E4SH4VP4KPKTQV4QY3WHIBBY4ROCLSJDIZ',
        amount: 10_000_000n,
        validUntil: VALID_UNTIL,
      }),
    ).toMatchObject({ success: true, data: { entry, paymentAsset } })
  })

  const [other] = accounts(1)
  const transfer = contractCall(PAYMENT.contract, 'transfer', [scv.address(TREASURY), scv.address(other), scv.i128(1n)])

  const depositCall = contractCall(DISTRIBUTOR, 'deposit', [scv.i128(AMOUNT), scv.address(TREASURY)])
  const transferArgs = [scv.address(TREASURY), scv.address(DISTRIBUTOR), scv.i128(AMOUNT)]
  const transferCall = contractCall(PAYMENT.contract, 'transfer', transferArgs)

  it.each([
    ['deposits another amount', [depositEntry({ amount: AMOUNT + 1n, moved: AMOUNT })]],
    ['deposits into another contract', [depositEntry({ distributor: QUOTA_TOKEN, recipient: DISTRIBUTOR })]],
    ['deposits for another caller', [depositEntry({ caller: other, payer: TREASURY, signer: TREASURY })]],
    ['makes another call', [entryFor(contractCall(DISTRIBUTOR, 'withdraw', depositCall.contractFn.args), [transferCall], TREASURY)]],
    ['deposits with one argument more', [entryFor(contractCall(DISTRIBUTOR, 'deposit', [...depositCall.contractFn.args, scv.u32(1)]), [transferCall], TREASURY)]],
    ['moves another amount', [depositEntry({ moved: AMOUNT + 1n })]],
    ['pays another recipient', [depositEntry({ recipient: other })]],
    ['takes the money from another account', [depositEntry({ payer: other })]],
    ['moves another asset', [depositEntry({ asset: QUOTA_TOKEN })]],
    ['approves a spender instead of paying', [entryFor(depositCall, [contractCall(PAYMENT.contract, 'approve', transferArgs)], TREASURY)]],
    ['pays with one argument more', [entryFor(depositCall, [contractCall(PAYMENT.contract, 'transfer', [...transferArgs, scv.u32(1)])], TREASURY)]],
    ['moves no money', [entryFor(depositCall, [], TREASURY)]],
    ['also moves money elsewhere', [depositEntry({ alsoAuthorized: [transfer] })]],
    ['another address would sign', [depositEntry({ signer: other })]],
    ['comes with a second entry', [depositEntry(), depositEntry()]],
  ])('refuses before anybody signs when the entry %s', async (_, auth) => {
    stubDistributor({ answers: { deposit: () => simulatedWith(xdr.ScVal.scvVoid(), { auth }) } })

    expect(await theDistributor().deposit(depositing)).toMatchObject(refusedAs(DISTRIBUTOR_REFUSAL.UNEXPECTED_AUTHORIZATION))
  })

  it('refuses before anybody signs when a call hides under the transfer', async () => {
    const entry = depositEntry()
    entry.rootInvocation.subInvocations[0].subInvocations.push(
      new xdr.SorobanAuthorizedInvocation({ function: transfer, subInvocations: [] }),
    )
    stubDistributor({ answers: { deposit: () => simulatedWith(xdr.ScVal.scvVoid(), { auth: [entry] }) } })

    expect(await theDistributor().deposit(depositing)).toMatchObject(refusedAs(DISTRIBUTOR_REFUSAL.UNEXPECTED_AUTHORIZATION))
  })

  it.each([
    ['the treasury holds less than the amount', 10, DISTRIBUTOR_REFUSAL.INSUFFICIENT_BALANCE],
    ['the treasury’s balance is frozen', 11, DISTRIBUTOR_REFUSAL.BALANCE_FROZEN],
    ['the treasury has no trustline', 13, DISTRIBUTOR_REFUSAL.TRUSTLINE_MISSING],
    ['the distributor is paused', 1000, DISTRIBUTOR_REFUSAL.PAUSED],
    ['another account owns the distributor', 6400, DISTRIBUTOR_REFUSAL.NOT_OWNER],
    ['the offering has no quotas', 6406, DISTRIBUTOR_REFUSAL.NO_SUPPLY],
    ['the amount does not fit the counter', 6407, DISTRIBUTOR_REFUSAL.AMOUNT_TOO_LARGE],
    ['the contract gives a reason the SDK does not know', 6499, DISTRIBUTOR_REFUSAL.CONTRACT_REFUSED],
  ])('refuses before anybody signs when %s', async (_, contractError, code) => {
    stubDistributor({ answers: { deposit: () => refusedWith(contractError) } })

    expect(await theDistributor().deposit(depositing)).toMatchObject(refusedAs(code))
  })

  it.each([
    ['an amount of zero', { amount: 0n }, DISTRIBUTOR_REFUSAL.INVALID_AMOUNT],
    ['a negative amount', { amount: -1n }, DISTRIBUTOR_REFUSAL.INVALID_AMOUNT],
    ['a treasury that is not an account address', { treasury: DISTRIBUTOR }, DISTRIBUTOR_REFUSAL.INVALID_TREASURY],
  ])('refuses %s, without asking the chain', async (_, asked, code) => {
    const { requests } = stubDistributor()

    expect(await theDistributor().deposit({ ...depositing, ...asked })).toMatchObject(refusedAs(code))
    expect(requests).toEqual([])
  })

  it('refuses a moment the chain has already passed', async () => {
    stubDistributor()

    expect(await theDistributor().deposit({ ...depositing, validUntil: LATEST_CLOSE_TIME * 1_000 })).toMatchObject(
      refusedAs(DISTRIBUTOR_REFUSAL.VALID_UNTIL_PASSED),
    )
  })

  it('says the response was unexpected when the address does not answer like a distributor', async () => {
    stubDistributor({ answers: { contracts: () => simulatedWith(scv.struct({ payment_asset: scv.address(PAYMENT.contract) })) } })

    expect(await theDistributor().deposit(depositing)).toMatchObject(refusedAs(DISTRIBUTOR_REFUSAL.UNEXPECTED_RESPONSE))
  })
})

describe('authorizeDeposit', () => {
  async function preparedDeposit(): Promise<PreparedHoldingsDeposit> {
    stubDistributor()
    const deposit = await theDistributor().deposit({ treasury: TREASURY, amount: AMOUNT, validUntil: VALID_UNTIL })
    if (!deposit.success) throw new Error(deposit.message)
    return deposit.data
  }

  function stubTreasury(simulated: Record<string, unknown> = simulatedWith(xdr.ScVal.scvVoid())) {
    const signers = OFFICERS.map((signer): [string, number] => [signer.publicKey(), 1])
    return stubChain({ accounts: [accountEntry(TREASURY, 1n, { thresholds: [0, 2, 2, 2], signers })], simulated })
  }

  it('puts the signatures of several officers over one hash on the deposit, and returns it for anyone to relay', async () => {
    const prepared = await preparedDeposit()
    stubTreasury()

    const authorized = await theDistributor().authorizeDeposit({ prepared, signatures: signedBy(prepared.entryHash, [FIRST, SECOND]) })

    if (!authorized.success) throw new Error(authorized.message)
    expect(relayedCall(authorized.data.invocation)).toEqual({ method: 'deposit', args: [AMOUNT, TREASURY] })
    const relayed = xdr.Operation.fromXDR(authorized.data.invocation, 'base64').body
    const [entry] = relayed.type === 'invokeHostFunction' ? relayed.invokeHostFunctionOp.auth : []
    if (entry?.credentials.type !== 'sorobanCredentialsAddressV2') throw new Error('No signed entry relayed')
    const signed: Array<{ public_key: Uint8Array }> = scValToNative(entry.credentials.addressV2.signature)
    expect(signed.map(({ public_key }) => toHex(public_key))).toEqual([FIRST, SECOND].map((key) => toHex(key.rawPublicKey())))
  })

  it.each([
    ['fewer officers than the treasury’s threshold', [FIRST], DISTRIBUTOR_REFUSAL.BELOW_THRESHOLD],
    ['someone who is not an officer', [FIRST, SECOND, Keypair.random()], DISTRIBUTOR_REFUSAL.SIGNATURE_MISMATCH],
  ])('refuses the signatures of %s, without simulating', async (_, officers, code) => {
    const prepared = await preparedDeposit()
    const requests = stubTreasury()

    expect(
      await theDistributor().authorizeDeposit({ prepared, signatures: signedBy(prepared.entryHash, officers) }),
    ).toMatchObject(refusedAs(code))
    expect(requests.map(({ method }) => method)).not.toContain('simulateTransaction')
  })

  it.each([
    ['whose amount was raised', { amount: AMOUNT + 1n }],
    ['whose amount came back as text', JSON.parse('{ "amount": "1000" }')],
    ['whose treasury was changed', { treasury: Keypair.random().publicKey() }],
    ['whose payment asset was changed', { paymentAsset: QUOTA_TOKEN }],
    ['whose entry pays another recipient', { entry: depositEntry({ recipient: QUOTA_TOKEN }).toXDR('base64') }],
    ['whose entry cannot be read', { entry: 'bm90IHhkcg==' }],
  ])('refuses a prepared deposit %s, without asking the chain', async (_, changed) => {
    const prepared = { ...(await preparedDeposit()), ...changed }
    const requests = stubTreasury()

    expect(
      await theDistributor().authorizeDeposit({ prepared, signatures: signedBy(prepared.entryHash, [FIRST, SECOND]) }),
    ).toMatchObject(refusedAs(DISTRIBUTOR_REFUSAL.UNEXPECTED_AUTHORIZATION))
    expect(requests).toEqual([])
  })

  it.each([
    ['the entry expired', { ...simulatedWith(xdr.ScVal.scvVoid()), latestLedger: EXPIRATION_LEDGER }, DISTRIBUTOR_REFUSAL.ENTRY_EXPIRED],
    [
      'the same deposit already landed and its answer was lost',
      { latestLedger: LATEST_LEDGER, error: 'HostError: Error(Auth, ExistingValue)\n\nEvent log (newest first):', events: [] },
      DISTRIBUTOR_REFUSAL.ENTRY_USED,
    ],
    ['the treasury spent the money while its officers signed', refusedWith(10), DISTRIBUTOR_REFUSAL.INSUFFICIENT_BALANCE],
    ['the distributor was paused while its officers signed', refusedWith(1000), DISTRIBUTOR_REFUSAL.PAUSED],
  ])('refuses when %s', async (_, simulated, code) => {
    const prepared = await preparedDeposit()
    stubTreasury(simulated)

    expect(
      await theDistributor().authorizeDeposit({ prepared, signatures: signedBy(prepared.entryHash, [FIRST, SECOND]) }),
    ).toMatchObject(refusedAs(code))
  })
})

async function planned(holders: Array<string>) {
  const plan = await theDistributor().claim({ holders })
  if (!plan.success) throw new Error(plan.message)
  return plan.data
}

describe('claim', () => {
  it('pays each holder their part of a deposit in one claim anyone can relay, a holder named twice once', async () => {
    const [first, second] = accounts(2)
    const chain = stubDistributor({ quotas: { [first]: 2n, [second]: 1n } })
    chain.deposit(33_000_000n)

    const plan = await planned([first, second, first])

    expect(plan).toEqual({
      batches: [{ chainId: CHAIN_ID.STELLAR_TESTNET, holders: [first, second], invocation: expect.any(String) }],
      nothingToClaim: [],
      unclaimable: [],
    })
    expect(relayedCall(plan.batches[0].invocation)).toEqual({ method: 'claim', args: [[first, second]] })
    expect(chain.land(plan.batches[0].invocation)).toEqual({ [first]: 22_000_000n, [second]: 11_000_000n })
  })

  it('pays parts rounded down, never more than the deposit', async () => {
    const [first, second] = accounts(2)
    const chain = stubDistributor({ quotas: { [first]: 2n, [second]: 1n } })
    chain.deposit(100n)

    const { batches } = await planned([first, second])

    expect(chain.land(batches[0].invocation)).toEqual({ [first]: 66n, [second]: 33n })
    expect(chain.pot()).toBe(1n)
  })

  it('has nothing to send when the claim already landed, whether or not its answer arrived', async () => {
    const [first, second] = accounts(2)
    const chain = stubDistributor({ quotas: { [first]: 2n, [second]: 1n } })
    chain.deposit(300n)
    const { batches } = await planned([first, second])
    chain.land(batches[0].invocation)

    expect(await planned([first, second])).toEqual({ batches: [], nothingToClaim: [first, second], unclaimable: [] })
  })

  it('pays nobody twice when one claim lands twice', async () => {
    const [holder] = accounts(1)
    const chain = stubDistributor({ quotas: { [holder]: 1n } })
    chain.deposit(300n)
    const { batches } = await planned([holder])
    chain.land(batches[0].invocation)

    expect(chain.land(batches[0].invocation)).toEqual({})
  })

  it('pays only what is new after a second deposit, and both to a holder who missed the first claim', async () => {
    const [first, second] = accounts(2)
    const chain = stubDistributor({ quotas: { [first]: 2n, [second]: 1n } })
    chain.deposit(300n)
    chain.land((await planned([first])).batches[0].invocation)
    chain.deposit(30n)

    const { batches } = await planned([first, second])

    expect(chain.land(batches[0].invocation)).toEqual({ [first]: 20n, [second]: 110n })
  })

  it('says who has nothing to receive, each once', async () => {
    const [holder, stranger] = accounts(2)
    const chain = stubDistributor({ quotas: { [holder]: 1n } })
    chain.deposit(10n)

    expect(await planned([stranger, holder, stranger])).toMatchObject({ batches: [{ holders: [holder] }], nothingToClaim: [stranger] })
  })

  it.each([
    ['has no trustline', null, UNCLAIMABLE_REASON.TRUSTLINE_MISSING],
    ['is frozen', { flags: FROZEN }, UNCLAIMABLE_REASON.BALANCE_FROZEN],
    ['is frozen but keeps its open offers', { flags: FROZEN_KEEPING_OFFERS }, UNCLAIMABLE_REASON.BALANCE_FROZEN],
    ['has no room under its limit', { balance: TRUSTLINE_LIMIT }, UNCLAIMABLE_REASON.TRUSTLINE_LIMIT_EXCEEDED],
  ])('leaves out a holder whose account %s, pays the others, and pays the holder once the reason is gone', async (_, trustline, reason) => {
    const [first, blocked, last] = accounts(3)
    const chain = stubDistributor({ quotas: { [first]: 1n, [blocked]: 1n, [last]: 1n }, trustlines: { [blocked]: trustline } })
    chain.deposit(300n)

    const plan = await planned([first, blocked, last])
    chain.land(plan.batches[0].invocation)
    chain.trustlines[blocked] = {}
    const retry = await planned([first, blocked, last])

    expect(plan).toMatchObject({ batches: [{ holders: [first, last] }], unclaimable: [{ holder: blocked, reason }] })
    expect(retry).toMatchObject({ batches: [{ holders: [blocked] }], nothingToClaim: [first, last], unclaimable: [] })
    expect(chain.land(retry.batches[0].invocation)).toEqual({ [blocked]: 100n })
  })

  it('leaves out an account on the offering token’s whitelist, which a claim never pays', async () => {
    const [holder, operational] = accounts(2)
    const chain = stubDistributor({ quotas: { [holder]: 1n, [operational]: 1n }, whitelisted: [operational] })
    chain.deposit(200n)

    expect(await planned([operational, holder])).toMatchObject({
      batches: [{ holders: [holder] }],
      nothingToClaim: [],
      unclaimable: [{ holder: operational, reason: UNCLAIMABLE_REASON.WHITELISTED }],
    })
  })

  it('leaves out whoever the distributor cannot afford after its owner withdrew, and pays those it can', async () => {
    const [first, second, third] = accounts(3)
    const chain = stubDistributor({ quotas: { [first]: 5n, [second]: 4n, [third]: 1n } })
    chain.deposit(1_000n)
    chain.withdraw(400n)

    const plan = await planned([first, second, third])

    expect(plan).toMatchObject({
      batches: [{ holders: [first, third] }],
      unclaimable: [{ holder: second, reason: UNCLAIMABLE_REASON.DISTRIBUTOR_SHORT }],
    })
    expect(chain.land(plan.batches[0].invocation)).toEqual({ [first]: 500n, [third]: 100n })
  })

  it('pays the asset’s own issuer, who needs no trustline', async () => {
    const chain = stubDistributor({ quotas: { [PAYMENT_ISSUER]: 1n }, trustlines: { [PAYMENT_ISSUER]: null } })
    chain.deposit(10n)

    expect(await planned([PAYMENT_ISSUER])).toMatchObject({ batches: [{ holders: [PAYMENT_ISSUER] }], unclaimable: [] })
  })

  it.each([
    ['50 holders in one claim', 50, [50]],
    ['a 51st holder in a second claim', 51, [50, 1]],
    ['more holders than one read of the ledger takes', 201, [50, 50, 50, 50, 1]],
  ])('puts %s, every holder once', async (_, count, sizes) => {
    const holders = accounts(count)
    const chain = stubDistributor({ quotas: Object.fromEntries(holders.map((holder) => [holder, 1n])) })
    chain.deposit(BigInt(count))

    const { batches } = await planned(holders)

    expect(batches.map((batch) => batch.holders.length)).toEqual(sizes)
    expect(batches.flatMap(({ invocation }) => Object.keys(chain.land(invocation)))).toEqual(holders)
  })

  it.each([
    ['its instructions or memory', OUT_OF_BUDGET],
    ['the entries it touches', TOO_MANY_ENTRIES],
  ])('splits a claim the network has no room for, by %s, until each part fits', async (_, tooLarge) => {
    const holders = accounts(50)
    const chain = stubDistributor({
      quotas: Object.fromEntries(holders.map((holder) => [holder, 1n])),
      answers: { claim: ({ args }) => (scValToNative(args[0]).length > 20 ? tooLarge : simulatedWith(xdr.ScVal.scvVoid())) },
    })
    chain.deposit(50n)

    const { batches } = await planned(holders)

    expect(batches.map((batch) => batch.holders.length)).toEqual([13, 12, 13, 12])
    expect(batches.flatMap((batch) => batch.holders)).toEqual(holders)
  })

  it.each([
    ['the network has no room for a single holder', () => OUT_OF_BUDGET, DISTRIBUTOR_REFUSAL.CLAIM_TOO_LARGE],
    ['the distributor is paused between the reads and the simulation', () => refusedWith(1000), DISTRIBUTOR_REFUSAL.PAUSED],
  ])('refuses when %s', async (_, claim, code) => {
    const holders = accounts(2)
    const chain = stubDistributor({ quotas: Object.fromEntries(holders.map((holder) => [holder, 1n])), answers: { claim } })
    chain.deposit(10n)

    expect(await theDistributor().claim({ holders })).toMatchObject(refusedAs(code))
  })

  it('refuses while the distributor is paused, even when nobody has anything to receive', async () => {
    stubDistributor({ answers: { paused: () => simulatedWith(scv.bool(true)) } })

    expect(await theDistributor().claim({ holders: accounts(1) })).toMatchObject(refusedAs(DISTRIBUTOR_REFUSAL.PAUSED))
  })

  it('refuses a holder that is not an account address, without asking the chain', async () => {
    const { requests } = stubDistributor()

    expect(await theDistributor().claim({ holders: [...accounts(1), QUOTA_TOKEN] })).toMatchObject(
      refusedAs(DISTRIBUTOR_REFUSAL.INVALID_HOLDER),
    )
    expect(requests).toEqual([])
  })

  it('refuses a distributor that pays in something other than an issued asset, since who can receive it cannot be read', async () => {
    stubDistributor({ answers: { name: () => simulatedWith(scv.string('Demo token')) } })

    expect(await theDistributor().claim({ holders: accounts(1) })).toMatchObject(refusedAs(DISTRIBUTOR_REFUSAL.UNEXPECTED_RESPONSE))
  })

  it('says the chain is unavailable, not that nobody has anything to receive, when no endpoint answers', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')))

    expect(await theDistributor().claim({ holders: accounts(1) })).toMatchObject(refusedAs(DISTRIBUTOR_REFUSAL.CHAIN_UNAVAILABLE))
  })
})
