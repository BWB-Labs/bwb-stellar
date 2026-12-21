import {
  Address,
  buildAuthorizationEntryPreimage,
  hash,
  Keypair,
  Networks,
  Operation,
  scValToNative,
  StrKey,
  xdr,
} from '@stellar/stellar-sdk/base'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  CHAIN_ID,
  createBwbSdk,
  YIELD_OPERATION,
  YIELD_REFUSAL,
  type PreparedDeposit,
  type PreparedWithdraw,
  type Yield,
} from '../../src/index.js'
import { connect, NETWORK } from '../../src/stellar/network.js'
import { toHex } from '../../src/stellar/signing.js'
import { scv } from '../../src/stellar/soroban.js'
import { RPC_URL } from './support/chain.js'
import { contractCall, entryFor, signatureOver, signatureOverEntry, simulatedWith } from './support/soroban.js'
import { ASSET, callOf, CLOSE_TIME, LATEST_LEDGER, ONE_STRATEGY, OTHER_ASSET, STRATEGY, stubVault, VAULT } from './support/vault.js'

const DAY = 86_400
const OWNER = Keypair.random()
const AMOUNT = 1_000_000_000n
const EXPIRATION_LEDGER = LATEST_LEDGER + 360

function depositEntry({
  owner = OWNER.publicKey(),
  amount = AMOUNT,
  recipient = VAULT,
  token = ASSET,
  signer = owner,
}: { owner?: string; amount?: bigint; recipient?: string; token?: string; signer?: string } = {}) {
  return entryFor(
    contractCall(VAULT, 'deposit', [scv.vec([scv.i128(amount)]), scv.vec([scv.i128(amount)]), scv.address(owner), scv.bool(true)]),
    [contractCall(token, 'transfer', [scv.address(owner), scv.address(recipient), scv.i128(amount)])],
    signer,
  )
}

const SHARES = 333_333_333n
// WITHDRAWN, what the simulated withdraw pays for SHARES, then 0.5% off, rounded down.
const MIN_AMOUNT_OUT = 334_319_999n

function withdrawEntry({
  shares = SHARES,
  minAmountOut = MIN_AMOUNT_OUT,
  extra = [],
}: { shares?: bigint; minAmountOut?: bigint; extra?: Array<xdr.SorobanAuthorizedFunction> } = {}) {
  return entryFor(
    contractCall(VAULT, 'withdraw', [scv.i128(shares), scv.vec([scv.i128(minAmountOut)]), scv.address(OWNER.publicKey())]),
    extra,
    OWNER.publicKey(),
  )
}

function answering(auth: Array<xdr.SorobanAuthorizationEntry>, latestLedger = LATEST_LEDGER) {
  return { raw: simulatedWith(xdr.ScVal.scvVoid(), { auth, latestLedger }) }
}

// 1_008_000_000 * 333_333_333 / 1_000_000_000 = 335_999_999.66, which the vault rounds down.
const WITHDRAWN = 335_999_999n

/**
 * Answers a simulated withdraw like the vault: it returns the amount paid out and asks the owner
 * for an entry covering the call as made (or `entry`, when given).
 */
function withdrawing({ withdrawn = WITHDRAWN, entry }: { withdrawn?: bigint; entry?: xdr.SorobanAuthorizationEntry } = {}) {
  return ({ args: [shares, minAmountsOut] }: { args: Array<xdr.ScVal> }) => {
    const [minAmountOut] = scValToNative(minAmountsOut as xdr.ScVal) as Array<bigint>
    const asked = entry ?? withdrawEntry({ shares: scValToNative(shares as xdr.ScVal) as bigint, minAmountOut })
    return { raw: simulatedWith(scv.vec([scv.i128(withdrawn)]), { auth: [asked] }) }
  }
}

function theVault(vault = VAULT): Yield {
  const rpc = connect({ network: NETWORK.TESTNET, rpcUrls: [RPC_URL] })
  const client = createBwbSdk({ chains: { [CHAIN_ID.STELLAR_TESTNET]: { rpc } } }).select(CHAIN_ID.STELLAR_TESTNET)
  if (!client.success) throw new Error(client.message)
  return client.data.yield({ vault })
}

afterEach(() => vi.unstubAllGlobals())

/** The contract calls the stubbed RPC simulated, in order. */
function simulatedCalls(requests: Array<{ method: string; params: unknown }>) {
  return requests.filter(({ method }) => method === 'simulateTransaction').map(({ params }) => callOf(params))
}

/** Each call that asks the chain, made for `owner`; `read` takes none. */
const CALLS = {
  read: () => theVault().read(),
  deposit: (owner = OWNER.publicKey()) => theVault().deposit({ owner, amount: AMOUNT }),
  withdraw: (owner = OWNER.publicKey()) => theVault().withdraw({ owner }),
  position: (owner = OWNER.publicKey()) => theVault().position({ owner }),
}
const METHODS = ['read', 'deposit', 'withdraw', 'position'] as const

/** A vault every call goes through on: the owner holds shares, and deposit and withdraw ask for their entries. */
function readyVault(state: Parameters<typeof stubVault>[0] = {}) {
  return stubVault({
    balance: SHARES,
    ...state,
    answers: { deposit: answering([depositEntry()]), withdraw: withdrawing(), ...state.answers },
  })
}

describe.each(['deposit', 'withdraw', 'position'] as const)('%s', (method) => {
  it('refuses an owner that is not an account address, without asking the chain', async () => {
    const requests = stubVault()

    for (const owner of ['GNOTANADDRESS', VAULT]) {
      expect(await CALLS[method](owner)).toMatchObject({ success: false, error: { code: YIELD_REFUSAL.INVALID_OWNER } })
    }
    expect(requests).toEqual([])
  })

  it('goes through when a strategy is paused', async () => {
    readyVault({ assets: [{ address: ASSET, strategies: [{ address: STRATEGY, name: 'Fixed APR', paused: true }] }] })

    expect(await CALLS[method]()).toMatchObject({ success: true })
  })
})

describe.each(METHODS)('%s', (method) => {
  it('refuses a vault of more than one asset, before simulating a deposit or withdraw', async () => {
    const requests = readyVault({ assets: [...ONE_STRATEGY, { address: OTHER_ASSET, strategies: [] }] })

    expect(await CALLS[method]()).toMatchObject({ success: false, error: { code: YIELD_REFUSAL.UNSUPPORTED_VAULT } })
    const methods = simulatedCalls(requests).map((call) => call.method)
    expect(methods).not.toContain('deposit')
    expect(methods).not.toContain('withdraw')
  })

  it.each([
    ['with something else', scv.u32(1)],
    ['with an error', { contractError: 1 }],
  ])('refuses an address that answers get_assets %s', async (_, getAssets) => {
    readyVault({ answers: { get_assets: getAssets } })

    expect(await CALLS[method]()).toMatchObject({ success: false, error: { code: YIELD_REFUSAL.UNSUPPORTED_VAULT } })
  })
})

describe.each(['read', 'position'] as const)('%s', (method) => {
  it('says the chain is unavailable when the RPC reports no ledger close time', async () => {
    stubVault({ balance: SHARES, reportsCloseTime: false })

    expect(await CALLS[method]()).toMatchObject({
      success: false,
      error: { code: YIELD_REFUSAL.CHAIN_UNAVAILABLE },
      message: 'The RPC reported no ledger close time',
    })
  })
})

describe('read', () => {
  it('reports the asset, share price, funds, fees and strategies, with the ledger it came from', async () => {
    stubVault({ totalFunds: 1_008_000_000n, investedFunds: 1_000_000_000n, totalShares: 1_000_000_000n, decimals: 6 })

    expect(await theVault().read()).toMatchObject({
      success: true,
      data: {
        asset: ASSET,
        assetDecimals: 6,
        sharePrice: 10_080_000n,
        totalShares: 1_000_000_000n,
        totalFunds: 1_008_000_000n,
        investedFunds: 1_000_000_000n,
        fees: { vaultBps: 1_000, protocolBps: 2_000 },
        strategies: [{ address: STRATEGY, name: 'Fixed APR', paused: false }],
        paused: false,
        ledger: LATEST_LEDGER,
        closeTime: CLOSE_TIME,
      },
    })
  })

  it('reports a ledger no newer than the reads it reports, while ledgers close between them', async () => {
    stubVault({ ledgersPerSimulation: 1 })

    expect(await theVault().read()).toMatchObject({
      success: true,
      data: { ledger: LATEST_LEDGER, closeTime: CLOSE_TIME },
    })
  })

  it('rounds the share price down', async () => {
    // 2 * 10^7 / 3 = 6_666_666.67 asset units per whole share.
    stubVault({ totalFunds: 2n, investedFunds: 0n, totalShares: 3n })

    expect(await theVault().read()).toMatchObject({ success: true, data: { sharePrice: 6_666_666n } })
  })

  it('has no share price while no share exists', async () => {
    stubVault({ totalFunds: 0n, investedFunds: 0n, totalShares: 0n })

    expect(await theVault().read()).toMatchObject({ success: true, data: { sharePrice: undefined, totalShares: 0n } })
  })

  it('reports a paused strategy, and the vault as paused', async () => {
    stubVault({
      assets: [
        {
          address: ASSET,
          strategies: [
            { address: STRATEGY, name: 'Fixed APR', paused: true },
            { address: OTHER_ASSET, name: 'Blend', paused: false },
          ],
        },
      ],
    })

    expect(await theVault().read()).toMatchObject({
      success: true,
      data: {
        paused: true,
        strategies: [
          { address: STRATEGY, paused: true },
          { address: OTHER_ASSET, paused: false },
        ],
      },
    })
  })

  it('names a simulation failure of a read as the vault’s refusal', async () => {
    stubVault({ answers: { fetch_total_managed_funds: { contractError: 141 } } })

    expect(await theVault().read()).toMatchObject({ success: false, error: { code: YIELD_REFUSAL.CONTRACT_REFUSED } })
  })

  it.each([
    ['fails', { contractError: 1 }],
    ['is not a number', scv.string('seven')],
  ])('names the asset contract as unsupported when its decimals read %s', async (_, answer) => {
    stubVault({ answers: { decimals: answer } })

    const read = await theVault().read()

    expect(read).toMatchObject({ success: false, error: { code: YIELD_REFUSAL.UNSUPPORTED_VAULT } })
    expect(read.message).toContain(ASSET)
  })

  it('gives a share price the annual rate can use', async () => {
    stubVault({ totalFunds: 1_000_000_000n, totalShares: 1_000_000_000n, closeTime: CLOSE_TIME })
    const earlier = await theVault().read()
    stubVault({ totalFunds: 1_010_000_000n, totalShares: 1_000_000_000n, closeTime: CLOSE_TIME + 365 * DAY })
    const later = await theVault().read()
    if (!earlier.success || !later.success) throw new Error('Read failed')
    const { sharePrice: fromPrice, closeTime: fromTime } = earlier.data
    const { sharePrice: toPrice, closeTime: toTime } = later.data
    if (fromPrice === undefined || toPrice === undefined) throw new Error('No share price')

    const rate = theVault().annualYield({
      from: { sharePrice: fromPrice, closeTime: fromTime },
      to: { sharePrice: toPrice, closeTime: toTime },
      now: toTime,
    })

    if (!rate.success) throw new Error(rate.message)
    expect(rate.data).toBeCloseTo(0.01, 10)
  })
})

describe('deposit', () => {
  it('returns the one entry covering the deposit and its transfer, with its hash and expiration ledger', async () => {
    const requests = stubVault({ answers: { deposit: answering([depositEntry()]) } })

    const deposit = await theVault().deposit({ owner: OWNER.publicKey(), amount: AMOUNT })

    if (!deposit.success) throw new Error(deposit.message)
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(deposit.data.entry, 'base64')
    const expectedHash = hash(buildAuthorizationEntryPreimage(entry, EXPIRATION_LEDGER, Networks.TESTNET).toXDR())
    expect(deposit.data).toMatchObject({
      chainId: CHAIN_ID.STELLAR_TESTNET,
      operation: YIELD_OPERATION.DEPOSIT,
      owner: OWNER.publicKey(),
      amount: AMOUNT,
      expirationLedger: EXPIRATION_LEDGER,
      entryHash: toHex(expectedHash),
    })
    const call = simulatedCalls(requests).find(({ method }) => method === 'deposit')
    expect(call?.args.map((arg) => arg.toXDR('base64'))).toEqual(
      [scv.vec([scv.i128(AMOUNT)]), scv.vec([scv.i128(AMOUNT)]), scv.address(OWNER.publicKey()), scv.bool(true)].map((arg) =>
        arg.toXDR('base64'),
      ),
    )
  })

  it.each([
    ['pays someone other than the vault', [depositEntry({ recipient: OTHER_ASSET })]],
    ['moves another token than the vault asset', [depositEntry({ token: OTHER_ASSET })]],
    ['moves another amount', [depositEntry({ amount: AMOUNT + 1n })]],
    ['another address would sign', [depositEntry({ signer: Keypair.random().publicKey() })]],
    ['comes in two entries', [depositEntry(), depositEntry()]],
  ])('refuses an authorization that %s', async (_, entries) => {
    stubVault({ answers: { deposit: answering(entries) } })

    expect(await theVault().deposit({ owner: OWNER.publicKey(), amount: AMOUNT })).toMatchObject({
      success: false,
      error: { code: YIELD_REFUSAL.UNEXPECTED_AUTHORIZATION },
    })
  })

  it.each([0n, -1n])('refuses the amount %s without asking the chain', async (amount) => {
    const requests = stubVault()

    expect(await theVault().deposit({ owner: OWNER.publicKey(), amount })).toMatchObject({
      success: false,
      error: { code: YIELD_REFUSAL.INVALID_AMOUNT },
    })
    expect(requests).toEqual([])
  })

  it.each([
    [10, YIELD_REFUSAL.INSUFFICIENT_BALANCE],
    [11, YIELD_REFUSAL.BALANCE_FROZEN],
    [13, YIELD_REFUSAL.TRUSTLINE_MISSING],
    [144, YIELD_REFUSAL.CONTRACT_REFUSED],
  ])('names the simulated contract error %i as %s', async (contractError, code) => {
    stubVault({ answers: { deposit: { contractError } } })

    expect(await theVault().deposit({ owner: OWNER.publicKey(), amount: AMOUNT })).toMatchObject({
      success: false,
      error: { code },
    })
  })

  it('says the chain is unavailable when no endpoint answers', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('offline'))))

    expect(await theVault().deposit({ owner: OWNER.publicKey(), amount: AMOUNT })).toMatchObject({
      success: false,
      error: { code: YIELD_REFUSAL.CHAIN_UNAVAILABLE },
    })
  })
})

describe('withdraw', () => {
  it('burns every share the owner holds, asking for at least 0.5% below what the simulated withdraw pays', async () => {
    const requests = stubVault({ balance: SHARES, answers: { withdraw: withdrawing() } })

    const withdraw = await theVault().withdraw({ owner: OWNER.publicKey() })

    expect(withdraw).toMatchObject({
      success: true,
      data: {
        chainId: CHAIN_ID.STELLAR_TESTNET,
        operation: YIELD_OPERATION.WITHDRAW,
        owner: OWNER.publicKey(),
        shares: SHARES,
        minAmountOut: MIN_AMOUNT_OUT,
        expirationLedger: EXPIRATION_LEDGER,
      },
    })
    const call = simulatedCalls(requests)
      .filter(({ method }) => method === 'withdraw')
      .at(-1)
    expect(call?.args.map((arg) => arg.toXDR('base64'))).toEqual(
      [scv.i128(SHARES), scv.vec([scv.i128(MIN_AMOUNT_OUT)]), scv.address(OWNER.publicKey())].map((arg) => arg.toXDR('base64')),
    )
  })

  it('takes the minimum out from what the simulated withdraw pays, not from the share conversion', async () => {
    // The vault would pay 400_000_000 for the shares; 0.5% off is 398_000_000.
    const requests = stubVault({
      balance: SHARES,
      answers: { withdraw: withdrawing({ withdrawn: 400_000_000n }), get_asset_amounts_per_shares: { contractError: 999 } },
    })

    expect(await theVault().withdraw({ owner: OWNER.publicKey() })).toMatchObject({
      success: true,
      data: { shares: SHARES, minAmountOut: 398_000_000n },
    })
    const withdraws = simulatedCalls(requests).filter(({ method }) => method === 'withdraw')
    expect(withdraws.at(-1)?.args[1]?.toXDR('base64')).toBe(scv.vec([scv.i128(398_000_000n)]).toXDR('base64'))
  })

  it('refuses a vault whose simulated withdraw does not say what it pays', async () => {
    stubVault({ balance: SHARES, answers: { withdraw: answering([withdrawEntry()]) } })

    expect(await theVault().withdraw({ owner: OWNER.publicKey() })).toMatchObject({
      success: false,
      error: { code: YIELD_REFUSAL.UNSUPPORTED_VAULT },
    })
  })

  it('refuses an owner with no shares, without simulating the withdraw', async () => {
    const requests = stubVault({ balance: 0n, answers: { withdraw: withdrawing() } })

    expect(await theVault().withdraw({ owner: OWNER.publicKey() })).toMatchObject({
      success: false,
      error: { code: YIELD_REFUSAL.NOTHING_TO_WITHDRAW },
    })
    expect(simulatedCalls(requests).map(({ method }) => method)).not.toContain('withdraw')
  })

  it.each([
    ['burns another number of shares', withdrawEntry({ shares: SHARES - 1n })],
    ['accepts less out', withdrawEntry({ minAmountOut: 0n })],
    ['also authorizes another call', withdrawEntry({ extra: [contractCall(ASSET, 'transfer', [])] })],
  ])('refuses an entry that %s', async (_, entry) => {
    stubVault({ balance: SHARES, answers: { withdraw: withdrawing({ entry }) } })

    expect(await theVault().withdraw({ owner: OWNER.publicKey() })).toMatchObject({
      success: false,
      error: { code: YIELD_REFUSAL.UNEXPECTED_AUTHORIZATION },
    })
  })

  it('names the vault’s refusal of the simulated withdraw', async () => {
    stubVault({ balance: SHARES, answers: { withdraw: { contractError: 160 } } })

    expect(await theVault().withdraw({ owner: OWNER.publicKey() })).toMatchObject({
      success: false,
      error: { code: YIELD_REFUSAL.CONTRACT_REFUSED },
    })
  })
})

async function preparedDeposit(): Promise<PreparedDeposit> {
  stubVault({ answers: { deposit: answering([depositEntry()]) } })
  const deposit = await theVault().deposit({ owner: OWNER.publicKey(), amount: AMOUNT })
  if (!deposit.success) throw new Error(deposit.message)
  return deposit.data
}

async function preparedWithdraw(): Promise<PreparedWithdraw> {
  stubVault({ balance: SHARES, answers: { withdraw: withdrawing() } })
  const withdraw = await theVault().withdraw({ owner: OWNER.publicKey() })
  if (!withdraw.success) throw new Error(withdraw.message)
  return withdraw.data
}

function invoked(invocation: string) {
  const operation = Operation.fromXDRObject(xdr.Operation.fromXDR(invocation, 'base64'))
  if (operation.type !== 'invokeHostFunction' || operation.func.type !== 'hostFunctionTypeInvokeContract') {
    throw new Error('Not a contract call')
  }
  const call = operation.func.invokeContract
  return {
    contract: Address.fromScAddress(call.contractAddress).toString(),
    method: call.functionName.toString(),
    auth: operation.auth ?? [],
  }
}

function expirationOf(entry: xdr.SorobanAuthorizationEntry | undefined): number | undefined {
  const credentials = entry?.credentials
  return credentials?.type === 'sorobanCredentialsAddressV2' ? credentials.addressV2.signatureExpirationLedger : undefined
}

describe('authorize', () => {
  it.each([
    ['deposit', preparedDeposit, 'deposit'],
    ['withdraw', preparedWithdraw, 'withdraw'],
  ])('returns the signed %s call for the relay, simulated again with the signature', async (_, prepare, method) => {
    const prepared = await prepare()
    const requests = stubVault({ answers: { [method]: answering([]) } })

    const authorized = await theVault().authorize({ prepared, signature: signatureOver(OWNER, prepared.entryHash) })

    if (!authorized.success) throw new Error(authorized.message)
    const call = invoked(authorized.data.invocation)
    const [entry] = call.auth
    expect(call).toMatchObject({ contract: VAULT, method })
    expect(expirationOf(entry)).toBe(EXPIRATION_LEDGER)
    expect(simulatedCalls(requests).at(-1)?.method).toBe(method)
  })

  it('refuses a signature made by another key', async () => {
    const prepared = await preparedDeposit()

    expect(
      await theVault().authorize({ prepared, signature: signatureOver(Keypair.random(), prepared.entryHash) }),
    ).toMatchObject({ success: false, error: { code: YIELD_REFUSAL.SIGNATURE_MISMATCH } })
  })

  it('refuses the owner’s signature over another hash', async () => {
    const prepared = await preparedWithdraw()

    expect(await theVault().authorize({ prepared, signature: signatureOver(OWNER, 'ab'.repeat(32)) })).toMatchObject({
      success: false,
      error: { code: YIELD_REFUSAL.SIGNATURE_MISMATCH },
    })
  })

  it('refuses an entry whose expiration ledger has been reached', async () => {
    const prepared = await preparedDeposit()
    stubVault({ answers: { deposit: answering([], EXPIRATION_LEDGER) } })

    expect(await theVault().authorize({ prepared, signature: signatureOver(OWNER, prepared.entryHash) })).toMatchObject({
      success: false,
      error: { code: YIELD_REFUSAL.ENTRY_EXPIRED },
    })
  })

  it('names the contract’s refusal of the signed call', async () => {
    const prepared = await preparedDeposit()
    stubVault({ answers: { deposit: { contractError: 10 } } })

    expect(await theVault().authorize({ prepared, signature: signatureOver(OWNER, prepared.entryHash) })).toMatchObject({
      success: false,
      error: { code: YIELD_REFUSAL.INSUFFICIENT_BALANCE },
    })
  })

  it('refuses an operation other than deposit or withdraw, without asking the chain', async () => {
    const deposit = await preparedDeposit()
    const prepared = { ...deposit, operation: 'transfer' } as unknown as PreparedDeposit
    const requests = stubVault({ answers: { transfer: answering([]) } })

    expect(await theVault().authorize({ prepared, signature: signatureOver(OWNER, prepared.entryHash) })).toMatchObject({
      success: false,
      error: { code: YIELD_REFUSAL.UNEXPECTED_AUTHORIZATION },
    })
    expect(requests).toEqual([])
  })

  const OTHER_OWNER = Keypair.random()
  const otherDepositEntry = depositEntry({ amount: AMOUNT + 1n }).toXDR('base64')

  it.each([
    ['a deposit of another amount', preparedDeposit, { amount: AMOUNT * 2n }, OWNER],
    ['a deposit for another owner', preparedDeposit, { owner: OTHER_OWNER.publicKey() }, OTHER_OWNER],
    ['a deposit carrying the entry of another deposit', preparedDeposit, { entry: otherDepositEntry }, OWNER],
    ['a withdraw of other shares', preparedWithdraw, { shares: SHARES - 1n }, OWNER],
    ['a withdraw with a lower minimum out', preparedWithdraw, { minAmountOut: 0n }, OWNER],
    ['a withdraw for another owner', preparedWithdraw, { owner: OTHER_OWNER.publicKey() }, OTHER_OWNER],
    ['a withdraw carrying the entry of a deposit', preparedWithdraw, { entry: depositEntry().toXDR('base64') }, OWNER],
  ] as const)('refuses %s, whose entry does not cover the call', async (_, prepare, tampering, signer) => {
    const prepared = { ...(await prepare()), ...tampering } as PreparedDeposit | PreparedWithdraw
    const requests = stubVault({ balance: SHARES, answers: { deposit: answering([]), withdraw: answering([]) } })

    const authorized = await theVault().authorize({
      prepared,
      signature: signatureOverEntry(signer, prepared.entry, prepared.expirationLedger),
    })

    expect(authorized).toMatchObject({ success: false, error: { code: YIELD_REFUSAL.UNEXPECTED_AUTHORIZATION } })
    expect(simulatedCalls(requests).map(({ method }) => method)).not.toContain(prepared.operation)
  })

  it('refuses a deposit whose entry moves another token than the vault’s asset', async () => {
    const deposit = await preparedDeposit()
    const prepared = { ...deposit, entry: depositEntry({ token: OTHER_ASSET }).toXDR('base64') }
    const requests = stubVault({ answers: { deposit: answering([]) } })

    const authorized = await theVault().authorize({
      prepared,
      signature: signatureOverEntry(OWNER, prepared.entry, prepared.expirationLedger),
    })

    expect(authorized).toMatchObject({ success: false, error: { code: YIELD_REFUSAL.UNEXPECTED_AUTHORIZATION } })
    expect(simulatedCalls(requests).map(({ method }) => method)).not.toContain('deposit')
  })
})

function vaultEvent(name: string, data: Record<string, xdr.ScVal>, emitter = VAULT): xdr.ContractEvent {
  return new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(),
    contractId: xdr.ContractId.fromXdrObject(StrKey.decodeContract(emitter)),
    type: xdr.ContractEventType.contract,
    body: xdr.ContractEventBody.v0(
      new xdr.ContractEventV0({ topics: [scv.string('DeFindexVault'), scv.symbol(name)], data: scv.struct(data) }),
    ),
  })
}

function settled(events: Array<xdr.ContractEvent>) {
  const meta = xdr.TransactionMeta.v4(
    new xdr.TransactionMetaV4({
      ext: xdr.ExtensionPoint.v0(),
      txChangesBefore: [],
      operations: [new xdr.OperationMetaV2({ ext: xdr.ExtensionPoint.v0(), changes: [], events })],
      txChangesAfter: [],
      sorobanMeta: null,
      events: [],
      diagnosticEvents: [],
    }),
  )
  return { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta: meta.toXDR('base64') }
}

/** The same, in the result meta an RPC returns for a transaction settled before protocol 23. */
function settledV3(events: Array<xdr.ContractEvent>) {
  const meta = xdr.TransactionMeta.v3(
    new xdr.TransactionMetaV3({
      ext: xdr.ExtensionPoint.v0(),
      txChangesBefore: [],
      operations: [new xdr.OperationMeta({ changes: [] })],
      txChangesAfter: [],
      sorobanMeta: new xdr.SorobanTransactionMeta({
        ext: xdr.SorobanTransactionMetaExt.v0(),
        events,
        returnValue: xdr.ScVal.scvVoid(),
        diagnosticEvents: [],
      }),
    }),
  )
  return { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta: meta.toXDR('base64') }
}

const before = { total_supply_before: scv.i128(1_000_000_000n), total_managed_funds_before: scv.vec([]) }

function depositEvent(owner = OWNER.publicKey(), emitter = VAULT) {
  return vaultEvent(
    'deposit',
    { depositor: scv.address(owner), amounts: scv.vec([scv.i128(1_008n)]), df_tokens_minted: scv.i128(1_000n), ...before },
    emitter,
  )
}

function withdrawEvent(owner = OWNER.publicKey()) {
  return vaultEvent('withdraw', {
    withdrawer: scv.address(owner),
    df_tokens_burned: scv.i128(1_000n),
    amounts_withdrawn: scv.vec([scv.i128(1_016n)]),
    ...before,
  })
}

describe('position', () => {
  it('reports the owner’s shares and what the vault says they are worth, with the ledger it came from', async () => {
    stubVault({ balance: SHARES, latestLedger: 6_000, closeTime: CLOSE_TIME + DAY })

    expect(await theVault().position({ owner: OWNER.publicKey() })).toMatchObject({
      success: true,
      data: { shares: SHARES, value: 335_999_999n, ledger: 6_000, closeTime: CLOSE_TIME + DAY },
    })
  })

  it('reports a ledger no newer than the reads it reports, while ledgers close between them', async () => {
    stubVault({ balance: SHARES, ledgersPerSimulation: 1 })

    expect(await theVault().position({ owner: OWNER.publicKey() })).toMatchObject({
      success: true,
      data: { shares: SHARES, ledger: LATEST_LEDGER, closeTime: CLOSE_TIME },
    })
  })

  it('reports a value below the deposit as it is', async () => {
    stubVault({ balance: 1_000n, sharesValue: () => 990n })

    expect(await theVault().position({ owner: OWNER.publicKey() })).toMatchObject({
      success: true,
      data: { shares: 1_000n, value: 990n },
    })
  })

  it('reports an owner with no shares as worth nothing, without asking the vault to convert', async () => {
    const requests = stubVault({ balance: 0n })

    expect(await theVault().position({ owner: OWNER.publicKey() })).toMatchObject({
      success: true,
      data: { shares: 0n, value: 0n },
    })
    expect(simulatedCalls(requests).map(({ method }) => method)).not.toContain('get_asset_amounts_per_shares')
  })

})

describe('receipt', () => {
  it('reads the amount paid in and the shares minted from the deposit event', () => {
    expect(theVault().receipt({ owner: OWNER.publicKey(), transaction: settled([depositEvent()]) })).toMatchObject({
      success: true,
      data: { operation: YIELD_OPERATION.DEPOSIT, amount: 1_008n, shares: 1_000n },
    })
  })

  it.each([
    ['v3', settledV3],
    ['v4', settled],
  ])('reads the receipt from %s result meta', (_, settle) => {
    expect(theVault().receipt({ owner: OWNER.publicKey(), transaction: settle([withdrawEvent()]) })).toMatchObject({
      success: true,
      data: { operation: YIELD_OPERATION.WITHDRAW, amount: 1_016n, shares: 1_000n },
    })
  })

  it('finds no receipt in v3 result meta of a transaction without Soroban meta', () => {
    const meta = xdr.TransactionMeta.v3(
      new xdr.TransactionMetaV3({
        ext: xdr.ExtensionPoint.v0(),
        txChangesBefore: [],
        operations: [],
        txChangesAfter: [],
        sorobanMeta: null,
      }),
    )

    expect(
      theVault().receipt({
        owner: OWNER.publicKey(),
        transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta: meta.toXDR('base64') },
      }),
    ).toMatchObject({ success: false, error: { code: YIELD_REFUSAL.RECEIPT_NOT_FOUND } })
  })

  it('finds no receipt for another owner', () => {
    const transaction = settled([depositEvent(Keypair.random().publicKey()), withdrawEvent(Keypair.random().publicKey())])

    expect(theVault().receipt({ owner: OWNER.publicKey(), transaction })).toMatchObject({
      success: false,
      error: { code: YIELD_REFUSAL.RECEIPT_NOT_FOUND },
    })
  })

  it('ignores a deposit event another contract emitted', () => {
    expect(
      theVault().receipt({ owner: OWNER.publicKey(), transaction: settled([depositEvent(OWNER.publicKey(), OTHER_ASSET)]) }),
    ).toMatchObject({ success: false, error: { code: YIELD_REFUSAL.RECEIPT_NOT_FOUND } })
  })

  it('says so when the transaction cannot be read, rather than reporting no receipt', () => {
    expect(
      theVault().receipt({
        owner: OWNER.publicKey(),
        transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta: 'bm90IHhkcg==' },
      }),
    ).toMatchObject({ success: false, error: { code: YIELD_REFUSAL.UNREADABLE_TRANSACTION } })
  })
})

describe('accruedYield', () => {
  it('is the value minus what was deposited', () => {
    const receipts = [
      { operation: YIELD_OPERATION.DEPOSIT, amount: 1_000n, shares: 1_000n },
      { operation: YIELD_OPERATION.DEPOSIT, amount: 500n, shares: 496n },
    ]

    expect(theVault().accruedYield({ value: 1_512n, receipts })).toBe(12n)
  })

  it('counts only deposits after the last withdraw, and reports a loss as negative', () => {
    const receipts = [
      { operation: YIELD_OPERATION.DEPOSIT, amount: 1_000n, shares: 1_000n },
      { operation: YIELD_OPERATION.WITHDRAW, amount: 1_008n, shares: 1_000n },
      { operation: YIELD_OPERATION.DEPOSIT, amount: 300n, shares: 297n },
    ]

    expect(theVault().accruedYield({ value: 299n, receipts })).toBe(-1n)
  })
})

describe('annualYield', () => {
  const from = { sharePrice: 10_000_000n, closeTime: CLOSE_TIME }

  it.each([
    ['compounds the share price change over a year', 10_100_000n, 30 * DAY, 0.128_698, 5],
    ['reports a falling share price as a negative rate', 9_900_000n, 365 * DAY, -0.01, 10],
  ])('%s', (_, sharePrice, elapsed, expected, digits) => {
    const to = { sharePrice, closeTime: CLOSE_TIME + elapsed }

    const rate = theVault().annualYield({ from, to, now: to.closeTime })

    if (!rate.success) throw new Error(rate.message)
    expect(rate.data).toBeCloseTo(expected, digits)
  })

  it('refuses readings less than a day apart', () => {
    const to = { sharePrice: 10_001_000n, closeTime: CLOSE_TIME + DAY - 1 }

    expect(theVault().annualYield({ from, to, now: to.closeTime })).toMatchObject({
      success: false,
      error: { code: YIELD_REFUSAL.HISTORY_TOO_SHORT },
    })
  })

  it.each([
    ['older', { sharePrice: 0n, closeTime: CLOSE_TIME }, { sharePrice: 10_100_000n, closeTime: CLOSE_TIME + 30 * DAY }],
    ['older', { sharePrice: undefined, closeTime: CLOSE_TIME }, { sharePrice: 10_100_000n, closeTime: CLOSE_TIME + 30 * DAY }],
    ['newer', from, { sharePrice: undefined, closeTime: CLOSE_TIME + 30 * DAY }],
  ])('refuses when the %s reading has no share price', (_, older, newer) => {
    expect(theVault().annualYield({ from: older, to: newer, now: newer.closeTime })).toMatchObject({
      success: false,
      error: { code: 'noSharePrice' },
      message: 'A reading has no share price: no share of the vault existed then',
    })
  })

  it.each([
    ['older reading', { from: { ...from, closeTime: Number.NaN } }],
    ['newer reading', { to: { sharePrice: 10_100_000n, closeTime: Number.POSITIVE_INFINITY } }],
    ['current time', { now: Number.NaN }],
  ])('refuses the %s when it is not a finite time', (_, change) => {
    const to = { sharePrice: 10_100_000n, closeTime: CLOSE_TIME + 30 * DAY }

    expect(theVault().annualYield({ from, to, now: to.closeTime, ...change })).toMatchObject({
      success: false,
      error: { code: YIELD_REFUSAL.STALE_READING },
    })
  })

  it('refuses a newer reading more than 48 hours old', () => {
    const to = { sharePrice: 10_100_000n, closeTime: CLOSE_TIME + 30 * DAY }

    expect(theVault().annualYield({ from, to, now: to.closeTime + 2 * DAY + 1 })).toMatchObject({
      success: false,
      error: { code: YIELD_REFUSAL.STALE_READING },
    })
  })
})
