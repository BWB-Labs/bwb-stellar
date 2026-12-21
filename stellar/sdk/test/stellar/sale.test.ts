import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  Address,
  type Asset,
  buildAuthorizationEntryPreimage,
  hash,
  inspectAuthEntry,
  Keypair,
  nativeToScVal,
  Networks,
  scValToNative,
  SorobanDataBuilder,
  StrKey,
  Transaction,
  xdr,
} from '@stellar/stellar-sdk/base'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  CHAIN_ID,
  createBwbSdk,
  SALE_REFUSAL,
  SALE_STATE,
  UNPAYABLE_REASON,
  type PreparedPurchase,
  type PreparedRefund,
  type Sale,
  type SaleRefusalCode,
  type StellarChainId,
} from '../../src/index.js'
import { connect, NETWORK, usdcOf, type Network } from '../../src/stellar/network.js'
import { createRelay } from '../../src/stellar/relay.js'
import { keypairSigner, toHex } from '../../src/stellar/signing.js'
import { scv } from '../../src/stellar/soroban.js'
import { accountEntry, rpcError, RPC_URL, stubChain, stubJsonRpc } from './support/chain.js'
import { contractCall, entryFor, LATEST_LEDGER, signatureOver, signatureOverEntry, simulatedWith } from './support/soroban.js'

const RECEIPT_BUYER = 'GBW4N3ZYILVVU3R7B4ONAEMZS7PN6FTGD4OIY2ROPTK4CKHAHPU6JEJM'
const RECEIPT = readFileSync(join(import.meta.dirname, 'fixtures/purchase-meta.xdr'), 'utf8').trim()

const SALE = 'CDN3QJI4KSAULT4I7TQ5PO5SBPDPW3VIUDOAGUFVHUHKLLEZZUYHV4AC'
const USDC = 'CCTIP7NU7SLPRO3CL5FXW7BSPZGSTQUZFE44SNVSV6ZBRDPC5Z2JILBM'
const BUYER = Keypair.random()
const AMOUNT = 300_000_000n
const EXPIRATION_LEDGER = 5_360

function purchaseEntry({
  sale = SALE,
  recipient = SALE,
  buyer = BUYER.publicKey(),
  signer = BUYER.publicKey(),
  amount = AMOUNT,
  paid = amount,
  alsoAuthorized = [],
}: {
  sale?: string
  recipient?: string
  buyer?: string
  signer?: string
  amount?: bigint
  paid?: bigint
  alsoAuthorized?: Array<xdr.SorobanAuthorizedFunction>
} = {}) {
  return entryFor(
    contractCall(sale, 'buy', [scv.address(buyer), scv.i128(amount)]),
    [contractCall(USDC, 'transfer', [scv.address(buyer), scv.address(recipient), scv.i128(paid)]), ...alsoAuthorized],
    signer,
  )
}

function simulated(auth: Array<xdr.SorobanAuthorizationEntry>, latestLedger?: number, resourceFee?: string) {
  return simulatedWith(xdr.ScVal.scvVoid(), { auth, latestLedger, resourceFee })
}

function stubSimulation(answer: Record<string, unknown>, passphrase: string = Networks.TESTNET) {
  return stubJsonRpc(({ method }) => (method === 'getNetwork' ? { passphrase, protocolVersion: 23 } : answer))
}

function rpc(network: Network = NETWORK.TESTNET) {
  return connect({ network, rpcUrls: [RPC_URL] })
}

function theSale(address = SALE, chainId: StellarChainId = CHAIN_ID.STELLAR_TESTNET, network?: Network): Sale {
  const client = createBwbSdk({ chains: { [chainId]: { rpc: rpc(network) } } }).select(chainId)
  if (!client.success) throw new Error(client.message)
  return client.data.sale({ address })
}

async function prepared(): Promise<PreparedPurchase> {
  stubSimulation(simulated([purchaseEntry()]))
  const purchase = await theSale().buy({ buyer: BUYER.publicKey(), amount: AMOUNT })
  if (!purchase.success) throw new Error(purchase.message)
  return purchase.data
}

function simulatedEntries(params: unknown): Array<xdr.SorobanAuthorizationEntry> {
  if (typeof params !== 'object' || params === null || !('transaction' in params) || typeof params.transaction !== 'string') {
    throw new Error('No transaction simulated')
  }
  const [operation] = new Transaction(params.transaction, Networks.TESTNET).operations
  if (operation?.type !== 'invokeHostFunction') throw new Error('No contract call simulated')
  return operation.auth ?? []
}

afterEach(() => vi.unstubAllGlobals())

const PURCHASE_REFUSALS: Array<[number, SaleRefusalCode]> = [
  [6100, SALE_REFUSAL.INVESTOR_NOT_ENABLED],
  [6101, SALE_REFUSAL.ALLOCATION_EXCEEDED],
  [6107, SALE_REFUSAL.TOO_MANY_RECEIPTS],
  [6201, SALE_REFUSAL.SALE_NOT_ACTIVE],
  [6206, SALE_REFUSAL.NOT_WHOLE_QUOTAS],
  [6207, SALE_REFUSAL.EXCEEDS_SUPPLY],
  [6220, SALE_REFUSAL.TOO_MANY_PURCHASES],
  [10, SALE_REFUSAL.INSUFFICIENT_BALANCE],
  [11, SALE_REFUSAL.BALANCE_FROZEN],
  [13, SALE_REFUSAL.TRUSTLINE_MISSING],
  [6229, SALE_REFUSAL.CONTRACT_REFUSED],
]

describe('buy', () => {
  it('returns the one entry covering the purchase and the payment, with its hash and expiration ledger', async () => {
    const purchase = await prepared()
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(purchase.entry, 'base64')
    const expectedHash = hash(buildAuthorizationEntryPreimage(entry, EXPIRATION_LEDGER, Networks.TESTNET).toXDR())

    expect(purchase).toMatchObject({
      chainId: CHAIN_ID.STELLAR_TESTNET,
      buyer: BUYER.publicKey(),
      amount: AMOUNT,
      expirationLedger: EXPIRATION_LEDGER,
      entryHash: toHex(expectedHash),
    })
    expect(entry.rootInvocation.subInvocations).toHaveLength(1)
  })

  it('refuses a simulation asking for more than one entry', async () => {
    stubSimulation(simulated([purchaseEntry(), purchaseEntry()]))

    expect(await theSale().buy({ buyer: BUYER.publicKey(), amount: AMOUNT })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION },
    })
  })

  it('refuses an entry that pays someone other than the sale', async () => {
    stubSimulation(simulated([purchaseEntry({ recipient: USDC })]))

    expect(await theSale().buy({ buyer: BUYER.publicKey(), amount: AMOUNT })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION },
    })
  })

  it('refuses a buyer that is not an account address, without asking the chain', async () => {
    const requests = stubSimulation(simulated([purchaseEntry()]))

    expect(await theSale().buy({ buyer: 'GNOTANADDRESS', amount: AMOUNT })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.INVALID_BUYER },
    })
    expect(requests).toEqual([])
  })

  it('refuses an entry another address would sign', async () => {
    stubSimulation(simulated([purchaseEntry({ signer: Keypair.random().publicKey() })]))

    expect(await theSale().buy({ buyer: BUYER.publicKey(), amount: AMOUNT })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION },
    })
  })

  it.each(PURCHASE_REFUSALS)('names contract error %i as %s', async (contractError, code) => {
    stubSimulation({ latestLedger: LATEST_LEDGER, error: `HostError: Error(Contract, #${contractError})`, events: [] })

    expect(await theSale().buy({ buyer: BUYER.publicKey(), amount: AMOUNT })).toMatchObject({
      success: false,
      error: { code },
    })
  })

  it('binds the entry hash to the network of the chain id', async () => {
    stubSimulation(simulated([purchaseEntry()]), Networks.PUBLIC)

    const purchase = await theSale(SALE, CHAIN_ID.STELLAR_MAINNET, NETWORK.MAINNET).buy({
      buyer: BUYER.publicKey(),
      amount: AMOUNT,
    })

    if (!purchase.success) throw new Error(purchase.message)
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(purchase.data.entry, 'base64')
    const mainnetHash = hash(buildAuthorizationEntryPreimage(entry, EXPIRATION_LEDGER, Networks.PUBLIC).toXDR())
    expect(purchase.data).toMatchObject({ chainId: CHAIN_ID.STELLAR_MAINNET, entryHash: toHex(mainnetHash) })
  })

  it('refuses a client that serves another network than the chain id', async () => {
    stubSimulation(simulated([purchaseEntry()]))

    expect(await theSale(SALE, CHAIN_ID.STELLAR_MAINNET).buy({ buyer: BUYER.publicKey(), amount: AMOUNT })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.CHAIN_MISMATCH },
    })
  })

  it('refuses the same way when the client itself finds its endpoint on another network', async () => {
    stubSimulation(simulated([purchaseEntry()]))

    expect(
      await theSale(SALE, CHAIN_ID.STELLAR_MAINNET, NETWORK.MAINNET).buy({ buyer: BUYER.publicKey(), amount: AMOUNT }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.CHAIN_MISMATCH } })
  })

  it('says the chain is unavailable when no endpoint answers', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('offline'))))

    expect(await theSale().buy({ buyer: BUYER.publicKey(), amount: AMOUNT })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.CHAIN_UNAVAILABLE },
    })
  })
})

describe('authorize', () => {
  it('refuses a signature made by another key', async () => {
    const purchase = await prepared()

    expect(
      await theSale().authorize({ prepared: purchase, signature: signatureOver(Keypair.random(), purchase.entryHash) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.SIGNATURE_MISMATCH } })
  })

  it('refuses the buyer’s signature over another hash', async () => {
    const purchase = await prepared()

    expect(
      await theSale().authorize({ prepared: purchase, signature: signatureOver(BUYER, 'ab'.repeat(32)) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.SIGNATURE_MISMATCH } })
  })

  it('simulates the signed entry again', async () => {
    const purchase = await prepared()
    const requests = stubSimulation(simulated([]))

    const authorized = await theSale().authorize({ prepared: purchase, signature: signatureOver(BUYER, purchase.entryHash) })

    const simulation = requests.find(({ method }) => method === 'simulateTransaction')
    const [entry] = simulatedEntries(simulation?.params)
    expect(authorized.success).toBe(true)
    expect(entry?.credentials.type).toBe('sorobanCredentialsAddressV2')
    expect(entry?.toXDR('base64')).not.toBe(purchase.entry)
  })

  it('assembles the transaction with the resources the signed simulation reports', async () => {
    const purchase = await prepared()
    stubSimulation(simulated([]))
    const authorized = await theSale().authorize({ prepared: purchase, signature: signatureOver(BUYER, purchase.entryHash) })
    if (!authorized.success) throw new Error(authorized.message)
    const channel = Keypair.random()
    stubChain({ accounts: [accountEntry(channel.publicKey(), 7n)], simulated: simulated([], LATEST_LEDGER, '91234') })

    const assembled = await createRelay({ rpc: rpc(), sponsor: keypairSigner(Keypair.random()) }).prepareForSigners({
      source: channel.publicKey(),
      operations: [xdr.Operation.fromXDR(authorized.data.invocation, 'base64')],
      timeBound: 1_793_000_060,
    })

    if (!assembled.success) throw new Error(assembled.message)
    const transaction = new Transaction(assembled.data.envelope, Networks.TESTNET)
    const envelope = transaction.toEnvelope()
    const ext = envelope.type === 'envelopeTypeTx' ? envelope.value.tx.ext : undefined
    const [operation] = transaction.operations
    expect(ext?.type === 'sorobanData' ? String(ext.value.resourceFee) : undefined).toBe('91234')
    expect(operation?.type === 'invokeHostFunction' ? operation.auth?.length : undefined).toBe(1)
  })

  it('refuses an entry whose expiration ledger has been reached', async () => {
    const purchase = await prepared()
    stubSimulation(simulated([], EXPIRATION_LEDGER))

    expect(
      await theSale().authorize({ prepared: purchase, signature: signatureOver(BUYER, purchase.entryHash) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.ENTRY_EXPIRED } })
  })

  it('names the contract’s refusal of the signed call', async () => {
    const purchase = await prepared()
    stubSimulation({ latestLedger: LATEST_LEDGER, error: 'HostError: Error(Contract, #6207)', events: [] })

    expect(
      await theSale().authorize({ prepared: purchase, signature: signatureOver(BUYER, purchase.entryHash) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.EXCEEDS_SUPPLY } })
  })
})

describe('authorize, with a prepared purchase changed after buy returned it', () => {
  const OTHER_BUYER = Keypair.random()

  it.each([
    ['another amount', { amount: AMOUNT * 2n }, BUYER],
    ['another buyer', { buyer: OTHER_BUYER.publicKey() }, OTHER_BUYER],
    ['the entry of another call', { entry: purchaseEntry({ recipient: USDC }).toXDR('base64') }, BUYER],
  ] as const)('refuses %s, whose entry does not cover the purchase, without simulating it', async (_, tampering, signer) => {
    const purchase = { ...(await prepared()), ...tampering }
    const requests = stubSimulation(simulated([]))

    const authorized = await theSale().authorize({
      prepared: purchase,
      signature: signatureOverEntry(signer, purchase.entry, purchase.expirationLedger),
    })

    expect(authorized).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION } })
    expect(requests.filter(({ method }) => method === 'simulateTransaction')).toEqual([])
  })
})

const TREASURY = Keypair.random().publicKey()

function closeEntry({ caller = TREASURY, signer = TREASURY }: { caller?: string; signer?: string } = {}) {
  return entryFor(contractCall(SALE, 'close', [scv.address(caller)]), [], signer  )
}

const LATEST_CLOSE_TIME = 1_795_000_000
const LEDGER_MS = 5_000
const MAX_ENTRY_TTL = 3_110_400
const VALID_UNTIL = (LATEST_CLOSE_TIME + 1_800) * 1_000

function ledgerSettings() {
  const scpTiming = xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingScpTiming(
      new xdr.ConfigSettingScpTiming({
        ledgerTargetCloseTimeMilliseconds: LEDGER_MS,
        nominationTimeoutInitialMilliseconds: 1_000,
        nominationTimeoutIncrementMilliseconds: 1_000,
        ballotTimeoutInitialMilliseconds: 1_000,
        ballotTimeoutIncrementMilliseconds: 1_000,
      }),
    ),
  )
  const stateArchival = xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingStateArchival(
      new xdr.StateArchivalSettings({
        maxEntryTtl: MAX_ENTRY_TTL,
        minTemporaryTtl: 16,
        minPersistentTtl: 120_960,
        persistentRentRateDenominator: 1n,
        tempRentRateDenominator: 1n,
        maxEntriesToArchive: 1_000,
        liveSorobanStateSizeWindowSampleSize: 30,
        liveSorobanStateSizeWindowSamplePeriod: 64,
        evictionScanSize: 100_000,
        startingEvictionScanLevel: 7,
      }),
    ),
  )
  return [
    { configSettingId: xdr.ConfigSettingId.configSettingScpTiming, entry: scpTiming },
    { configSettingId: xdr.ConfigSettingId.configSettingStateArchival, entry: stateArchival },
  ].map(({ configSettingId, entry }) => ({
    key: xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId })).toXDR('base64'),
    xdr: entry.toXDR('base64'),
    lastModifiedLedgerSeq: 1,
  }))
}

const LATEST_LEDGER_ANSWER = { id: 'ab'.repeat(32), sequence: LATEST_LEDGER, protocolVersion: 23, closeTime: String(LATEST_CLOSE_TIME) }

function stubCloseChain(simulation: Record<string, unknown>, { reportsSettings = true } = {}) {
  return stubJsonRpc(({ method }) => {
    if (method === 'getNetwork') return { passphrase: Networks.TESTNET, protocolVersion: 23 }
    if (method === 'getLatestLedger') return LATEST_LEDGER_ANSWER
    if (method === 'getLedgerEntries') return { entries: reportsSettings ? ledgerSettings() : [], latestLedger: LATEST_LEDGER }
    return simulation
  })
}

describe('close', () => {
  it('returns the one entry the treasury signs to close the sale, with its hash and expiration ledger', async () => {
    stubCloseChain(simulated([closeEntry()]))

    const closing = await theSale().close({ treasury: TREASURY, validUntil: VALID_UNTIL })

    if (!closing.success) throw new Error(closing.message)
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(closing.data.entry, 'base64')
    const expectedHash = hash(buildAuthorizationEntryPreimage(entry, EXPIRATION_LEDGER, Networks.TESTNET).toXDR())
    expect(closing.data).toMatchObject({
      chainId: CHAIN_ID.STELLAR_TESTNET,
      treasury: TREASURY,
      expirationLedger: EXPIRATION_LEDGER,
      entryHash: toHex(expectedHash),
    })
  })

  it.each([
    ['closes for another caller', closeEntry({ caller: Keypair.random().publicKey() })],
    ['another address would sign', closeEntry({ signer: Keypair.random().publicKey() })],
    ['covers a purchase', purchaseEntry({ signer: TREASURY })],
  ])('refuses an entry that %s', async (_, entry) => {
    stubCloseChain(simulated([entry]))

    expect(await theSale().close({ treasury: TREASURY, validUntil: VALID_UNTIL })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION },
    })
  })

  it('refuses a treasury that is not an account address, without asking the chain', async () => {
    const requests = stubCloseChain(simulated([closeEntry()]))

    expect(await theSale().close({ treasury: SALE, validUntil: VALID_UNTIL })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.INVALID_TREASURY },
    })
    expect(requests).toEqual([])
  })

  it.each([
    [6228, SALE_REFUSAL.BELOW_MINIMUM],
    [6201, SALE_REFUSAL.SALE_NOT_ACTIVE],
  ])('names contract error %i as %s', async (contractError, code) => {
    stubCloseChain({ latestLedger: LATEST_LEDGER, error: `HostError: Error(Contract, #${contractError})`, events: [] })

    expect(await theSale().close({ treasury: TREASURY, validUntil: VALID_UNTIL })).toMatchObject({ success: false, error: { code } })
  })

  it.each([
    ['a moment between two ledgers, rounded up to the next ledger', VALID_UNTIL - 1, EXPIRATION_LEDGER],
    ['the latest moment the network allows', (LATEST_CLOSE_TIME + (MAX_ENTRY_TTL - 1) * 5) * 1_000, LATEST_LEDGER + MAX_ENTRY_TTL - 1],
  ])('keeps the entry valid until %s', async (_, validUntil, expirationLedger) => {
    stubCloseChain(simulated([closeEntry()]))

    expect(await theSale().close({ treasury: TREASURY, validUntil })).toMatchObject({ success: true, data: { expirationLedger } })
  })

  it.each([
    ['already past', LATEST_CLOSE_TIME * 1_000, SALE_REFUSAL.VALID_UNTIL_PASSED],
    ['beyond what the network allows', (LATEST_CLOSE_TIME + MAX_ENTRY_TTL * 5) * 1_000, SALE_REFUSAL.VALID_UNTIL_TOO_LATE],
  ])('refuses a moment %s', async (_, validUntil, code) => {
    stubCloseChain(simulated([closeEntry()]))

    expect(await theSale().close({ treasury: TREASURY, validUntil })).toMatchObject({ success: false, error: { code } })
  })

  it('refuses a moment the chain reached while the close was being prepared', async () => {
    stubCloseChain(simulated([closeEntry()], EXPIRATION_LEDGER))

    expect(await theSale().close({ treasury: TREASURY, validUntil: VALID_UNTIL })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.VALID_UNTIL_PASSED },
    })
  })

  it('says the response was unexpected when the network does not report its ledger time and entry lifetime', async () => {
    stubCloseChain(simulated([closeEntry()]), { reportsSettings: false })

    expect(await theSale().close({ treasury: TREASURY, validUntil: VALID_UNTIL })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_RESPONSE },
    })
  })
})

const officer = (seed: number) => Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed))
const FIRST = officer(3)
const SECOND = officer(9)
const THIRD = officer(1)
const OFFICERS = [FIRST, SECOND, THIRD]

function stubTreasury(simulation: Record<string, unknown> = simulated([])) {
  return stubChain({
    accounts: [
      accountEntry(TREASURY, 1n, { thresholds: [0, 2, 2, 2], signers: OFFICERS.map((signer) => [signer.publicKey(), 1]) }),
    ],
    simulated: simulation,
  })
}

function signedBy(entryHash: string, officers: Array<Keypair>) {
  return officers.map((officer) => ({ address: officer.publicKey(), signature: signatureOver(officer, entryHash) }))
}

describe('authorizeClose', () => {
  async function preparedClose() {
    stubCloseChain(simulated([closeEntry()]))
    const closing = await theSale().close({ treasury: TREASURY, validUntil: VALID_UNTIL })
    if (!closing.success) throw new Error(closing.message)
    return closing.data
  }

  it('refuses fewer officers than the treasury’s threshold, without simulating', async () => {
    const closing = await preparedClose()
    const requests = stubTreasury()

    expect(await theSale().authorizeClose({ prepared: closing, signatures: signedBy(closing.entryHash, [FIRST]) })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.BELOW_THRESHOLD },
    })
    expect(requests.map(({ method }) => method)).not.toContain('simulateTransaction')
  })

  it('refuses signatures over a close whose expiration was changed after it was prepared, without asking the chain', async () => {
    const closing = await preparedClose()
    const requests = stubTreasury()

    expect(
      await theSale().authorizeClose({
        prepared: { ...closing, expirationLedger: closing.expirationLedger + 1 },
        signatures: signedBy(closing.entryHash, [FIRST, SECOND]),
      }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.SIGNATURE_MISMATCH } })
    expect(requests).toEqual([])
  })

  it.each([
    ['another call', () => purchaseEntry({ signer: TREASURY }).toXDR('base64')],
    ['another address', () => closeEntry({ signer: Keypair.random().publicKey() }).toXDR('base64')],
    ['no entry at all', () => 'bm90IHhkcg=='],
  ])('refuses a prepared close whose entry was swapped for %s, without asking the chain', async (_, entry) => {
    const closing = await preparedClose()
    const requests = stubTreasury()

    expect(
      await theSale().authorizeClose({ prepared: { ...closing, entry: entry() }, signatures: signedBy(closing.entryHash, [FIRST, SECOND]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION } })
    expect(requests).toEqual([])
  })

  it('counts an officer who signed twice once', async () => {
    const closing = await preparedClose()
    stubTreasury()

    expect(
      await theSale().authorizeClose({ prepared: closing, signatures: signedBy(closing.entryHash, [FIRST, FIRST]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.BELOW_THRESHOLD } })
  })

  it.each([
    ['made over another hash', () => signedBy('ab'.repeat(32), [FIRST, SECOND])],
    ['made by someone who is not an officer', (entryHash: string) => signedBy(entryHash, [FIRST, SECOND, Keypair.random()])],
  ])('refuses a signature %s', async (_, signatures) => {
    const closing = await preparedClose()
    stubTreasury()

    expect(await theSale().authorizeClose({ prepared: closing, signatures: signatures(closing.entryHash) })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.SIGNATURE_MISMATCH },
    })
  })

  it('signs the entry with the officers’ signatures in raw public key order and simulates it again', async () => {
    const closing = await preparedClose()
    const requests = stubTreasury()

    const authorized = await theSale().authorizeClose({ prepared: closing, signatures: signedBy(closing.entryHash, OFFICERS) })

    if (!authorized.success) throw new Error(authorized.message)
    const [entry] = simulatedEntries(requests.find(({ method }) => method === 'simulateTransaction')?.params)
    if (entry?.credentials.type !== 'sorobanCredentialsAddressV2') throw new Error('No address entry simulated')
    const { signature, signatureExpirationLedger } = entry.credentials.addressV2
    const signers: Array<{ public_key: Uint8Array }> = scValToNative(signature)
    expect(signers.map(({ public_key }) => toHex(public_key))).toEqual([THIRD, FIRST, SECOND].map((key) => toHex(key.rawPublicKey())))
    expect(signatureExpirationLedger).toBe(closing.expirationLedger)
    const relayed = xdr.Operation.fromXDR(authorized.data.invocation, 'base64').body
    if (relayed.type !== 'invokeHostFunction') throw new Error('No contract call relayed')
    expect(relayed.invokeHostFunctionOp.auth.map((signed) => signed.toXDR('base64'))).toEqual([entry.toXDR('base64')])
  })

  it('refuses an entry whose expiration ledger has been reached', async () => {
    const closing = await preparedClose()
    stubTreasury(simulated([], EXPIRATION_LEDGER))

    expect(
      await theSale().authorizeClose({ prepared: closing, signatures: signedBy(closing.entryHash, [FIRST, SECOND]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.ENTRY_EXPIRED } })
  })

  it('names the contract’s refusal of the signed close', async () => {
    const closing = await preparedClose()
    stubTreasury({ latestLedger: LATEST_LEDGER, error: 'HostError: Error(Contract, #6228)', events: [] })

    expect(
      await theSale().authorizeClose({ prepared: closing, signatures: signedBy(closing.entryHash, [FIRST, SECOND]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.BELOW_MINIMUM } })
  })
})

describe('purchaseReceipt', () => {
  const transaction = { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta: RECEIPT }

  it('reads the quotas and the amount paid from the purchase event', () => {
    expect(theSale().purchaseReceipt({ buyer: RECEIPT_BUYER, transaction })).toMatchObject({
      success: true,
      data: { quotas: 3n, paid: 300_000_000n },
    })
  })

  it('reads a treasury’s purchase with the treasury as the buyer', () => {
    const purchased = saleEvent(SALE, 'purchased', TREASURY, scv.struct({ tokens: scv.i128(3n), paid: scv.i128(AMOUNT) }))

    expect(theSale().purchaseReceipt({ buyer: TREASURY, transaction: settledWith([purchased]) })).toMatchObject({
      success: true,
      data: { quotas: 3n, paid: AMOUNT },
    })
  })

  it('finds no purchase by another buyer', () => {
    expect(theSale().purchaseReceipt({ buyer: BUYER.publicKey(), transaction })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.PURCHASE_NOT_FOUND },
    })
  })

  it('ignores a purchase event another contract emitted', () => {
    expect(theSale(USDC).purchaseReceipt({ buyer: RECEIPT_BUYER, transaction })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.PURCHASE_NOT_FOUND },
    })
  })

  it('says so when the transaction cannot be read, rather than reporting no purchase', () => {
    expect(
      theSale().purchaseReceipt({ buyer: RECEIPT_BUYER, transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta: 'bm90IHhkcg==' } }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNREADABLE_TRANSACTION } })
  })
})

describe('read', () => {
  function answerFor(params: unknown, state: string, finalizableAt: bigint): xdr.ScVal {
    if (typeof params !== 'object' || params === null || !('transaction' in params) || typeof params.transaction !== 'string') {
      throw new Error('No transaction simulated')
    }
    const [operation] = new Transaction(params.transaction, Networks.TESTNET).operations
    if (operation?.type !== 'invokeHostFunction' || operation.func.type !== 'hostFunctionTypeInvokeContract') {
      throw new Error('No contract call simulated')
    }
    const method = operation.func.invokeContract.functionName.toString()
    if (method === 'state') return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(state)])
    if (method === 'finalizable_at') return scv.u64(finalizableAt)
    if (method === 'config') return scv.struct({ price: scv.i128(100_000_000n) })
    if (method === 'accounting') {
      return scv.struct({
        supply: scv.i128(1_000n),
        sold_tokens: scv.i128(3n),
        raised: scv.i128(300_000_000n),
        released_tokens: scv.i128(2n),
        withdrawn: scv.i128(100_000_000n),
      })
    }
    return scv.struct({ payment_asset: nativeToScVal(USDC, { type: 'address' }) })
  }

  function stubSale(state = 'Active', finalizableAt = 1_793_086_401n) {
    stubJsonRpc(({ method, params }) =>
      method === 'getNetwork'
        ? { passphrase: Networks.TESTNET, protocolVersion: 23 }
        : {
            latestLedger: LATEST_LEDGER,
            minResourceFee: '100',
            transactionData: new SorobanDataBuilder().build().toXDR('base64'),
            results: [{ xdr: answerFor(params, state, finalizableAt).toXDR('base64'), auth: [] }],
            events: [],
          },
    )
  }

  it('reports the state, price and accounting of the sale in chain-neutral terms', async () => {
    stubSale()

    expect(await theSale().read()).toMatchObject({
      success: true,
      data: {
        state: SALE_STATE.ACTIVE,
        pricePerQuota: 100_000_000n,
        supply: 1_000n,
        soldQuotas: 3n,
        raised: 300_000_000n,
        paymentAsset: USDC,
      },
    })
  })

  it.each([
    ['Active', SALE_STATE.ACTIVE],
    ['Closing', SALE_STATE.CLOSING],
    ['Successful', SALE_STATE.SUCCESSFUL],
    ['Failed', SALE_STATE.FAILED],
  ])('reports the finalization time while the sale is %s, once it has a purchase', async (state, saleState) => {
    stubSale(state)

    expect(await theSale().read()).toMatchObject({
      success: true,
      data: { state: saleState, finalizableAt: 1_793_086_401_000 },
    })
  })

  it('reports the quotas delivered and what the sale can still pay out', async () => {
    stubSale('Successful')

    expect(await theSale().read()).toMatchObject({ success: true, data: { releasedQuotas: 2n, withdrawable: 200_000_000n } })
  })

  it('reports nothing to pay out before the sale is finished', async () => {
    stubSale('Closing')

    expect(await theSale().read()).toMatchObject({ success: true, data: { withdrawable: 0n } })
  })

  it('reports no finalization time before the first purchase', async () => {
    stubSale('Active', 0n)

    const sale = await theSale().read()

    if (!sale.success) throw new Error(sale.message)
    expect(sale.data).not.toHaveProperty('finalizableAt')
  })

  it('says the response was unexpected when the address does not answer like a sale', async () => {
    stubSimulation(simulated([]))

    expect(await theSale().read()).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNEXPECTED_RESPONSE } })
  })

  it('names the contract’s refusal of the read', async () => {
    stubSimulation({ latestLedger: LATEST_LEDGER, error: 'HostError: Error(Contract, #6201)', events: [] })

    expect(await theSale().read()).toMatchObject({ success: false, error: { code: SALE_REFUSAL.SALE_NOT_ACTIVE } })
  })
})

function simulatedMethod(params: unknown): { method: string; args: Array<xdr.ScVal> } {
  if (typeof params !== 'object' || params === null || !('transaction' in params) || typeof params.transaction !== 'string') {
    throw new Error('No transaction simulated')
  }
  const [operation] = new Transaction(params.transaction, Networks.TESTNET).operations
  if (operation?.type !== 'invokeHostFunction' || operation.func.type !== 'hostFunctionTypeInvokeContract') {
    throw new Error('No contract call simulated')
  }
  const { functionName, args } = operation.func.invokeContract
  return { method: functionName.toString(), args }
}

function stubViews(answers: Record<string, xdr.ScVal>) {
  return stubJsonRpc(({ method, params }) =>
    method === 'getNetwork'
      ? { passphrase: Networks.TESTNET, protocolVersion: 23 }
      : {
          latestLedger: LATEST_LEDGER,
          minResourceFee: '100',
          transactionData: new SorobanDataBuilder().build().toXDR('base64'),
          results: [{ xdr: answers[simulatedMethod(params).method]?.toXDR('base64'), auth: [] }],
          events: [],
        },
  )
}

const FIVE_DAYS = 432_000n
const COOLING_OFF_CONFIG = scv.struct({
  price: scv.i128(100_000_000n),
  cooling_off_secs: scv.u64(FIVE_DAYS),
  min_success_percent: scv.u32(75),
})

function purchaseAt(tokens: bigint, at: bigint) {
  return scv.struct({ tokens: scv.i128(tokens), paid: scv.i128(tokens * 100_000_000n), at: scv.u64(at) })
}

function reservationOf(purchases: Array<[number, xdr.ScVal]>) {
  return scv.struct({
    schema: scv.u32(1),
    tokens: scv.i128(5n),
    paid: scv.i128(500_000_000n),
    purchases: xdr.ScVal.scvMap(purchases.map(([receipt, purchase]) => new xdr.ScMapEntry({ key: scv.u32(receipt), val: purchase }))),
  })
}

describe('investments', () => {
  it('lists each live purchase with its receipt, quotas, amount paid, time and the end of its cooling-off window', async () => {
    const requests = stubViews({
      reservation: reservationOf([
        [3, purchaseAt(2n, 1_793_000_000n)],
        [7, purchaseAt(3n, 1_793_400_000n)],
      ]),
      config: COOLING_OFF_CONFIG,
    })

    const investments = await theSale().investments({ buyer: BUYER.publicKey() })

    expect(investments).toEqual({
      success: true,
      data: [
        { receipt: 3, quotas: 2n, paid: 200_000_000n, purchasedAt: 1_793_000_000_000, refundableUntil: 1_793_432_000_000 },
        { receipt: 7, quotas: 3n, paid: 300_000_000n, purchasedAt: 1_793_400_000_000, refundableUntil: 1_793_832_000_000 },
      ],
      message: expect.any(String),
    })
    const reservationCall = requests
      .filter(({ method }) => method === 'simulateTransaction')
      .map(({ params }) => simulatedMethod(params))
      .find(({ method }) => method === 'reservation')
    expect(reservationCall?.args.map((arg) => Address.fromScVal(arg).toString())).toEqual([BUYER.publicKey()])
  })

  it('lists nothing for a buyer with nothing reserved', async () => {
    stubViews({ reservation: xdr.ScVal.scvVoid(), config: COOLING_OFF_CONFIG })

    expect(await theSale().investments({ buyer: BUYER.publicKey() })).toMatchObject({ success: true, data: [] })
  })

  it('refuses a buyer that is not an account address, without asking the chain', async () => {
    const requests = stubViews({ reservation: xdr.ScVal.scvVoid(), config: COOLING_OFF_CONFIG })

    expect(await theSale().investments({ buyer: 'GNOTANADDRESS' })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.INVALID_BUYER },
    })
    expect(requests).toEqual([])
  })

  it('says the response was unexpected when a purchase does not read like one', async () => {
    stubViews({
      reservation: reservationOf([[3, scv.struct({ tokens: scv.i128(2n) })]]),
      config: COOLING_OFF_CONFIG,
    })

    expect(await theSale().investments({ buyer: BUYER.publicKey() })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_RESPONSE },
    })
  })

  it('says the response was unexpected when the address does not answer like a sale', async () => {
    stubSimulation(simulated([]))

    expect(await theSale().investments({ buyer: BUYER.publicKey() })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_RESPONSE },
    })
  })
})

function refundEntry({
  buyer = BUYER.publicKey(),
  signer = BUYER.publicKey(),
  method = 'cooling_off_refund',
  subInvocations = [],
}: { buyer?: string; signer?: string; method?: string; subInvocations?: Array<xdr.SorobanAuthorizedFunction> } = {}) {
  return entryFor(contractCall(SALE, method, [scv.address(buyer)]), subInvocations, signer)
}

async function preparedRefund(): Promise<PreparedRefund> {
  stubSimulation(simulated([refundEntry()]))
  const refund = await theSale().coolingOffRefund({ buyer: BUYER.publicKey() })
  if (!refund.success) throw new Error(refund.message)
  return refund.data
}

describe('coolingOffRefund', () => {
  it('returns the one entry covering the refund, with its hash and expiration ledger', async () => {
    const refund = await preparedRefund()
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(refund.entry, 'base64')
    const expectedHash = hash(buildAuthorizationEntryPreimage(entry, EXPIRATION_LEDGER, Networks.TESTNET).toXDR())

    expect(refund).toEqual({
      chainId: CHAIN_ID.STELLAR_TESTNET,
      buyer: BUYER.publicKey(),
      entry: refundEntry().toXDR('base64'),
      entryHash: toHex(expectedHash),
      expirationLedger: EXPIRATION_LEDGER,
    })
  })

  it.each([
    ['asks for another call', refundEntry({ method: 'refund' })],
    ['refunds another investor', refundEntry({ buyer: Keypair.random().publicKey() })],
    ['another address would sign', refundEntry({ signer: Keypair.random().publicKey() })],
    [
      'also authorizes a payment',
      refundEntry({
        subInvocations: [contractCall(USDC, 'transfer', [scv.address(BUYER.publicKey()), scv.address(SALE), scv.i128(AMOUNT)])],
      }),
    ],
  ])('refuses an entry that %s', async (_, entry) => {
    stubSimulation(simulated([entry]))

    expect(await theSale().coolingOffRefund({ buyer: BUYER.publicKey() })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION },
    })
  })

  it('refuses a simulation asking for more than one entry', async () => {
    stubSimulation(simulated([refundEntry(), refundEntry()]))

    expect(await theSale().coolingOffRefund({ buyer: BUYER.publicKey() })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION },
    })
  })

  it('refuses a buyer that is not an account address, without asking the chain', async () => {
    const requests = stubSimulation(simulated([refundEntry()]))

    expect(await theSale().coolingOffRefund({ buyer: 'GNOTANADDRESS' })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.INVALID_BUYER },
    })
    expect(requests).toEqual([])
  })

  it.each([
    [6212, SALE_REFUSAL.COOLING_OFF_CLOSED],
    [6213, SALE_REFUSAL.NOTHING_RESERVED],
    [6225, SALE_REFUSAL.SALE_DECIDED],
    [11, SALE_REFUSAL.BALANCE_FROZEN],
    [13, SALE_REFUSAL.TRUSTLINE_MISSING],
    [6229, SALE_REFUSAL.CONTRACT_REFUSED],
  ])('names contract error %i as %s', async (contractError, code) => {
    stubSimulation({ latestLedger: LATEST_LEDGER, error: `HostError: Error(Contract, #${contractError})`, events: [] })

    expect(await theSale().coolingOffRefund({ buyer: BUYER.publicKey() })).toMatchObject({
      success: false,
      error: { code },
    })
  })

  it('says the chain is unavailable when no endpoint answers', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('offline'))))

    expect(await theSale().coolingOffRefund({ buyer: BUYER.publicKey() })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.CHAIN_UNAVAILABLE },
    })
  })
})

describe('authorizeRefund', () => {
  it('refuses a signature made by another key', async () => {
    const refund = await preparedRefund()

    expect(
      await theSale().authorizeRefund({ prepared: refund, signature: signatureOver(Keypair.random(), refund.entryHash) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.SIGNATURE_MISMATCH } })
  })

  it('simulates the signed refund again and returns its invocation for the relay', async () => {
    const refund = await preparedRefund()
    const requests = stubSimulation(simulated([]))

    const authorized = await theSale().authorizeRefund({ prepared: refund, signature: signatureOver(BUYER, refund.entryHash) })

    if (!authorized.success) throw new Error(authorized.message)
    const simulation = requests.find(({ method }) => method === 'simulateTransaction')
    const [entry] = simulatedEntries(simulation?.params)
    const invocation = xdr.Operation.fromXDR(authorized.data.invocation, 'base64')
    const call = invocation.body.type === 'invokeHostFunction' ? invocation.body.value.hostFunction.value : undefined
    expect(entry?.credentials.type).toBe('sorobanCredentialsAddressV2')
    expect(call instanceof xdr.InvokeContractArgs ? call.functionName.toString() : undefined).toBe('cooling_off_refund')
    expect(authorized.data.chainId).toBe(CHAIN_ID.STELLAR_TESTNET)
  })

  it('refuses an entry whose expiration ledger has been reached', async () => {
    const refund = await preparedRefund()
    stubSimulation(simulated([], EXPIRATION_LEDGER))

    expect(
      await theSale().authorizeRefund({ prepared: refund, signature: signatureOver(BUYER, refund.entryHash) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.ENTRY_EXPIRED } })
  })

  it('names the contract’s refusal of the signed refund once every window has closed', async () => {
    const refund = await preparedRefund()
    stubSimulation({ latestLedger: LATEST_LEDGER, error: 'HostError: Error(Contract, #6212)', events: [] })

    expect(
      await theSale().authorizeRefund({ prepared: refund, signature: signatureOver(BUYER, refund.entryHash) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.COOLING_OFF_CLOSED } })
  })
})

describe('authorizeRefund, with a prepared refund changed after coolingOffRefund returned it', () => {
  const OTHER_BUYER = Keypair.random()

  it.each([
    ['another buyer', { buyer: OTHER_BUYER.publicKey() }, OTHER_BUYER],
    ['the entry of another call', { entry: refundEntry({ method: 'refund' }).toXDR('base64') }, BUYER],
  ] as const)('refuses %s, whose entry does not cover the refund, without simulating it', async (_, tampering, signer) => {
    const refund = { ...(await preparedRefund()), ...tampering }
    const requests = stubSimulation(simulated([]))

    const authorized = await theSale().authorizeRefund({
      prepared: refund,
      signature: signatureOverEntry(signer, refund.entry, refund.expirationLedger),
    })

    expect(authorized).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION } })
    expect(requests.filter(({ method }) => method === 'simulateTransaction')).toEqual([])
  })
})

const treasuryRefundEntry = (overrides: Parameters<typeof refundEntry>[0] = {}) =>
  refundEntry({ buyer: TREASURY, signer: TREASURY, ...overrides })

async function preparedTreasuryRefund() {
  stubCloseChain(simulated([treasuryRefundEntry()]))
  const refund = await theSale().coolingOffRefund({ treasury: TREASURY, validUntil: VALID_UNTIL })
  if (!refund.success) throw new Error(refund.message)
  return refund.data
}

describe('coolingOffRefund by a treasury', () => {
  it('returns the one entry the treasury’s officers sign, valid until the moment the caller names', async () => {
    const refund = await preparedTreasuryRefund()

    const entry = xdr.SorobanAuthorizationEntry.fromXDR(refund.entry, 'base64')
    const expectedHash = hash(buildAuthorizationEntryPreimage(entry, EXPIRATION_LEDGER, Networks.TESTNET).toXDR())
    expect(refund).toEqual({
      chainId: CHAIN_ID.STELLAR_TESTNET,
      treasury: TREASURY,
      entry: treasuryRefundEntry().toXDR('base64'),
      entryHash: toHex(expectedHash),
      expirationLedger: EXPIRATION_LEDGER,
    })
  })

  it.each([
    ['refunds another account', treasuryRefundEntry({ buyer: Keypair.random().publicKey() })],
    ['another address would sign', treasuryRefundEntry({ signer: Keypair.random().publicKey() })],
    ['closes the sale', closeEntry()],
  ])('refuses an entry that %s', async (_, entry) => {
    stubCloseChain(simulated([entry]))

    expect(await theSale().coolingOffRefund({ treasury: TREASURY, validUntil: VALID_UNTIL })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION },
    })
  })

  it('refuses a treasury that is not an account address, without asking the chain', async () => {
    const requests = stubCloseChain(simulated([treasuryRefundEntry()]))

    expect(await theSale().coolingOffRefund({ treasury: SALE, validUntil: VALID_UNTIL })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.INVALID_TREASURY },
    })
    expect(requests).toEqual([])
  })

  it.each([
    [6212, SALE_REFUSAL.COOLING_OFF_CLOSED],
    [6213, SALE_REFUSAL.NOTHING_RESERVED],
    [6225, SALE_REFUSAL.SALE_DECIDED],
  ])('names contract error %i as %s', async (contractError, code) => {
    stubCloseChain({ latestLedger: LATEST_LEDGER, error: `HostError: Error(Contract, #${contractError})`, events: [] })

    expect(await theSale().coolingOffRefund({ treasury: TREASURY, validUntil: VALID_UNTIL })).toMatchObject({
      success: false,
      error: { code },
    })
  })

  it('refuses a moment the chain has already passed', async () => {
    stubCloseChain(simulated([treasuryRefundEntry()]))

    expect(
      await theSale().coolingOffRefund({ treasury: TREASURY, validUntil: LATEST_CLOSE_TIME * 1_000 }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.VALID_UNTIL_PASSED } })
  })
})

describe('authorizeRefund by a treasury’s officers', () => {
  it('signs the refund with the officers’ signatures in raw public key order and simulates it again', async () => {
    const refund = await preparedTreasuryRefund()
    const requests = stubTreasury()

    const authorized = await theSale().authorizeRefund({ prepared: refund, signatures: signedBy(refund.entryHash, OFFICERS) })

    if (!authorized.success) throw new Error(authorized.message)
    const [entry] = simulatedEntries(requests.find(({ method }) => method === 'simulateTransaction')?.params)
    if (entry?.credentials.type !== 'sorobanCredentialsAddressV2') throw new Error('No address entry simulated')
    const signers: Array<{ public_key: Uint8Array }> = scValToNative(entry.credentials.addressV2.signature)
    expect(signers.map(({ public_key }) => toHex(public_key))).toEqual([THIRD, FIRST, SECOND].map((key) => toHex(key.rawPublicKey())))
    const relayed = xdr.Operation.fromXDR(authorized.data.invocation, 'base64').body
    if (relayed.type !== 'invokeHostFunction') throw new Error('No contract call relayed')
    const call = relayed.invokeHostFunctionOp.hostFunction
    expect(call.type === 'hostFunctionTypeInvokeContract' ? call.invokeContract.functionName.toString() : undefined).toBe(
      'cooling_off_refund',
    )
  })

  it('refuses fewer officers than the treasury’s threshold, without simulating', async () => {
    const refund = await preparedTreasuryRefund()
    const requests = stubTreasury()

    expect(
      await theSale().authorizeRefund({ prepared: refund, signatures: signedBy(refund.entryHash, [FIRST]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.BELOW_THRESHOLD } })
    expect(requests.map(({ method }) => method)).not.toContain('simulateTransaction')
  })

  it('refuses a prepared refund whose entry was swapped for the treasury’s close, without asking the chain', async () => {
    const refund = await preparedTreasuryRefund()
    const requests = stubTreasury()

    expect(
      await theSale().authorizeRefund({
        prepared: { ...refund, entry: closeEntry().toXDR('base64') },
        signatures: signedBy(refund.entryHash, [FIRST, SECOND]),
      }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION } })
    expect(requests).toEqual([])
  })

  it('refuses a signature by someone who is not an officer', async () => {
    const refund = await preparedTreasuryRefund()
    stubTreasury()

    expect(
      await theSale().authorizeRefund({
        prepared: refund,
        signatures: signedBy(refund.entryHash, [FIRST, SECOND, Keypair.random()]),
      }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.SIGNATURE_MISMATCH } })
  })

  it('names the contract’s refusal of the signed refund once every window has closed', async () => {
    const refund = await preparedTreasuryRefund()
    stubTreasury({ latestLedger: LATEST_LEDGER, error: 'HostError: Error(Contract, #6212)', events: [] })

    expect(
      await theSale().authorizeRefund({ prepared: refund, signatures: signedBy(refund.entryHash, [FIRST, SECOND]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.COOLING_OFF_CLOSED } })
  })
})

function saleEvent(contract: string, name: string, investor: string, data: xdr.ScVal) {
  return new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(),
    contractId: xdr.ContractId.fromXdrObject(StrKey.decodeContract(contract)),
    type: xdr.ContractEventType.contract,
    body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics: [scv.symbol(name), scv.address(investor)], data })),
  })
}

function refunded({
  contract = SALE,
  investor = BUYER.publicKey(),
  reason = 'cooling_off',
  receipts,
}: { contract?: string; investor?: string; reason?: string; receipts?: Array<number> } = {}) {
  return saleEvent(
    contract,
    'refunded',
    investor,
    scv.struct({
      paid: scv.i128(500_000_000n),
      tokens: scv.i128(5n),
      reason: scv.symbol(reason),
      ...(receipts === undefined ? {} : { receipts: scv.vec(receipts.map(scv.u32)) }),
      raised: scv.i128(0n),
      sold_tokens: scv.i128(0n),
    }),
  )
}

function settledWith(events: Array<xdr.ContractEvent>) {
  const meta = xdr.TransactionMeta.fromXDR(RECEIPT, 'base64')
  if (meta.type !== 'v4') throw new Error('The fixture is not a v4 meta')
  const [operation] = meta.v4.operations
  return {
    chainId: CHAIN_ID.STELLAR_TESTNET,
    resultMeta: xdr.TransactionMeta.v4(
      new xdr.TransactionMetaV4({ ...meta.v4, operations: [new xdr.OperationMetaV2({ ...operation, events })] }),
    ).toXDR('base64'),
  }
}

describe('refundReceipt', () => {
  it('reads the quotas and the amount returned from the cooling-off refund event', () => {
    expect(theSale().refundReceipt({ buyer: BUYER.publicKey(), transaction: settledWith([refunded()]) })).toMatchObject({
      success: true,
      data: { quotas: 5n, paid: 500_000_000n, chargedReceipts: [] },
    })
  })

  it('names the receipts the refund undid, and none for a sale whose event carries no list', () => {
    const read = (event: xdr.ContractEvent) => theSale().refundReceipt({ buyer: BUYER.publicKey(), transaction: settledWith([event]) })

    expect(read(refunded({ receipts: [4, 9] }))).toMatchObject({ success: true, data: { receipts: [4, 9] } })
    expect(read(refunded())).toMatchObject({ success: true, data: { receipts: [] } })
  })

  it('names the receipts left charged when the allowlist refused the restore', () => {
    const skipped = saleEvent(
      SALE,
      'restore_skipped',
      BUYER.publicKey(),
      scv.struct({ receipts: scv.vec([scv.u32(3), scv.u32(7)]) }),
    )

    expect(theSale().refundReceipt({ buyer: BUYER.publicKey(), transaction: settledWith([skipped, refunded()]) })).toMatchObject({
      success: true,
      data: { quotas: 5n, paid: 500_000_000n, chargedReceipts: [3, 7] },
    })
  })

  it.each([
    ['a failed-sale refund', refunded({ reason: 'failed' })],
    ['a tokenizer refund', refunded({ reason: 'owner', receipts: [4] })],
    ['a refund to another investor', refunded({ investor: Keypair.random().publicKey() })],
    ['a refund another contract emitted', refunded({ contract: USDC })],
  ])('finds no cooling-off refund in %s', (_, event) => {
    expect(theSale().refundReceipt({ buyer: BUYER.publicKey(), transaction: settledWith([event]) })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.REFUND_NOT_FOUND },
    })
  })

  it('finds no refund in a purchase', () => {
    expect(
      theSale().refundReceipt({ buyer: RECEIPT_BUYER, transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta: RECEIPT } }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.REFUND_NOT_FOUND } })
  })

  it('says so when the transaction cannot be read, rather than reporting no refund', () => {
    expect(
      theSale().refundReceipt({
        buyer: BUYER.publicKey(),
        transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta: 'bm90IHhkcg==' },
      }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNREADABLE_TRANSACTION } })
  })
})

const REFUNDED_RECEIPTS = [4, 9, 2]

function tokenizerRefundEntry({
  buyer = BUYER.publicKey(),
  receipts = REFUNDED_RECEIPTS,
  caller = TREASURY,
  signer = TREASURY,
  subInvocations = [],
}: {
  buyer?: string
  receipts?: Array<number>
  caller?: string
  signer?: string
  subInvocations?: Array<xdr.SorobanAuthorizedFunction>
} = {}) {
  return entryFor(
    contractCall(SALE, 'refund_purchases', [scv.address(buyer), scv.vec(receipts.map(scv.u32)), scv.address(caller)]),
    subInvocations,
    signer,
  )
}

const TOKENIZER_REFUND = { treasury: TREASURY, buyer: BUYER.publicKey(), receipts: REFUNDED_RECEIPTS, validUntil: VALID_UNTIL }

async function preparedTokenizerRefund() {
  stubCloseChain(simulated([tokenizerRefundEntry()]))
  const refund = await theSale().tokenizerRefund(TOKENIZER_REFUND)
  if (!refund.success) throw new Error(refund.message)
  return refund.data
}

function relayedCall(invocation: string) {
  const relayed = xdr.Operation.fromXDR(invocation, 'base64').body
  if (relayed.type !== 'invokeHostFunction') throw new Error('No contract call relayed')
  const call = relayed.invokeHostFunctionOp.hostFunction
  if (call.type !== 'hostFunctionTypeInvokeContract') throw new Error('No contract call relayed')
  return { method: call.invokeContract.functionName.toString(), args: call.invokeContract.args.map((arg) => scValToNative(arg)) }
}

describe('tokenizerRefund', () => {
  it('returns the one entry the treasury’s officers sign, naming the buyer and the receipts in the order given', async () => {
    const refund = await preparedTokenizerRefund()

    const entry = xdr.SorobanAuthorizationEntry.fromXDR(refund.entry, 'base64')
    const expectedHash = hash(buildAuthorizationEntryPreimage(entry, EXPIRATION_LEDGER, Networks.TESTNET).toXDR())
    expect(refund).toEqual({
      chainId: CHAIN_ID.STELLAR_TESTNET,
      treasury: TREASURY,
      buyer: BUYER.publicKey(),
      receipts: REFUNDED_RECEIPTS,
      entry: tokenizerRefundEntry().toXDR('base64'),
      entryHash: toHex(expectedHash),
      expirationLedger: EXPIRATION_LEDGER,
    })
  })

  it('simulates refund_purchases with the buyer, the receipts and the treasury as caller', async () => {
    const requests = stubCloseChain(simulated([tokenizerRefundEntry()]))

    await theSale().tokenizerRefund(TOKENIZER_REFUND)

    const { method, args } = simulatedMethod(requests.find(({ method }) => method === 'simulateTransaction')?.params)
    expect(method).toBe('refund_purchases')
    expect(args.map((arg) => scValToNative(arg))).toEqual([BUYER.publicKey(), REFUNDED_RECEIPTS, TREASURY])
  })

  it.each([
    ['refunds another investor', tokenizerRefundEntry({ buyer: Keypair.random().publicKey() })],
    ['names another receipt', tokenizerRefundEntry({ receipts: [4, 9, 3] })],
    ['names one receipt more', tokenizerRefundEntry({ receipts: [...REFUNDED_RECEIPTS, 7] })],
    ['names the receipts in another order', tokenizerRefundEntry({ receipts: [2, 4, 9] })],
    ['refunds for another caller', tokenizerRefundEntry({ caller: Keypair.random().publicKey() })],
    ['another address would sign', tokenizerRefundEntry({ signer: Keypair.random().publicKey() })],
    [
      'also authorizes a payment',
      tokenizerRefundEntry({
        subInvocations: [contractCall(USDC, 'transfer', [scv.address(TREASURY), scv.address(SALE), scv.i128(AMOUNT)])],
      }),
    ],
    ['is the treasury’s own cooling-off refund', treasuryRefundEntry()],
    ['closes the sale', closeEntry()],
    [
      'carries a fourth argument',
      entryFor(
        contractCall(SALE, 'refund_purchases', [
          scv.address(BUYER.publicKey()),
          scv.vec(REFUNDED_RECEIPTS.map(scv.u32)),
          scv.address(TREASURY),
          scv.u32(1),
        ]),
        [],
        TREASURY,
      ),
    ],
    [
      'refunds on another contract',
      entryFor(
        contractCall(USDC, 'refund_purchases', [
          scv.address(BUYER.publicKey()),
          scv.vec(REFUNDED_RECEIPTS.map(scv.u32)),
          scv.address(TREASURY),
        ]),
        [],
        TREASURY,
      ),
    ],
  ])('refuses an entry that %s', async (_, entry) => {
    stubCloseChain(simulated([entry]))

    expect(await theSale().tokenizerRefund(TOKENIZER_REFUND)).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION },
    })
  })

  it.each([
    ['a treasury that is not an account address', { treasury: SALE }, SALE_REFUSAL.INVALID_TREASURY],
    ['a buyer that is not an account address', { buyer: 'GNOTANADDRESS' }, SALE_REFUSAL.INVALID_BUYER],
    ['no receipt', { receipts: [] }, SALE_REFUSAL.INVALID_RECEIPTS],
    ['more receipts than an investor can hold', { receipts: Array.from({ length: 21 }, (_, number) => number) }, SALE_REFUSAL.INVALID_RECEIPTS],
    ['a receipt named twice', { receipts: [4, 9, 4] }, SALE_REFUSAL.INVALID_RECEIPTS],
    ['a receipt that is not a whole number', { receipts: [4.5] }, SALE_REFUSAL.INVALID_RECEIPTS],
    ['a negative receipt', { receipts: [-1] }, SALE_REFUSAL.INVALID_RECEIPTS],
    ['a receipt past the largest number the contract counts', { receipts: [4_294_967_296] }, SALE_REFUSAL.INVALID_RECEIPTS],
  ])('refuses %s, without asking the chain', async (_, change, code) => {
    const requests = stubCloseChain(simulated([tokenizerRefundEntry()]))

    expect(await theSale().tokenizerRefund({ ...TOKENIZER_REFUND, ...change })).toMatchObject({ success: false, error: { code } })
    expect(requests).toEqual([])
  })

  it.each([
    ['the most receipts an investor can hold', Array.from({ length: 20 }, (_, number) => number)],
    ['one receipt', [4]],
    ['the largest number the contract counts', [4_294_967_295]],
  ])('prepares a refund of %s', async (_, receipts) => {
    stubCloseChain(simulated([tokenizerRefundEntry({ receipts })]))

    expect(await theSale().tokenizerRefund({ ...TOKENIZER_REFUND, receipts })).toMatchObject({ success: true, data: { receipts } })
  })

  it.each([
    ['a list with a gap', [4, , 9]],
    ['something that is not a list', 'abc'],
    ['no list at all', undefined],
  ])('refuses %s from a caller that skips the types, without asking the chain', async (_, receipts) => {
    const requests = stubCloseChain(simulated([tokenizerRefundEntry()]))

    // @ts-expect-error a JavaScript caller can pass what the types forbid
    expect(await theSale().tokenizerRefund({ ...TOKENIZER_REFUND, receipts })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.INVALID_RECEIPTS },
    })
    expect(requests).toEqual([])
  })

  it('refuses a simulation asking for more than one entry', async () => {
    stubCloseChain(simulated([tokenizerRefundEntry(), tokenizerRefundEntry()]))

    expect(await theSale().tokenizerRefund(TOKENIZER_REFUND)).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION },
    })
  })

  it('keeps the receipts as they were asked, whatever the caller does to its list afterwards', async () => {
    const receipts = [...REFUNDED_RECEIPTS]
    stubCloseChain(simulated([tokenizerRefundEntry()]))

    const refund = await theSale().tokenizerRefund({ ...TOKENIZER_REFUND, receipts })
    receipts.push(7)

    expect(refund).toMatchObject({ success: true, data: { receipts: REFUNDED_RECEIPTS } })
  })

  it.each([
    [6230, SALE_REFUSAL.UNKNOWN_RECEIPT],
    [6213, SALE_REFUSAL.NOTHING_RESERVED],
    [6225, SALE_REFUSAL.SALE_DECIDED],
    [6222, SALE_REFUSAL.CONTRACT_REFUSED],
  ])('names contract error %i as %s', async (contractError, code) => {
    stubCloseChain({ latestLedger: LATEST_LEDGER, error: `HostError: Error(Contract, #${contractError})`, events: [] })

    expect(await theSale().tokenizerRefund(TOKENIZER_REFUND)).toMatchObject({ success: false, error: { code } })
  })

  it('refuses a moment the chain has already passed', async () => {
    stubCloseChain(simulated([tokenizerRefundEntry()]))

    expect(await theSale().tokenizerRefund({ ...TOKENIZER_REFUND, validUntil: LATEST_CLOSE_TIME * 1_000 })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.VALID_UNTIL_PASSED },
    })
  })
})

describe('authorizeTokenizerRefund', () => {
  it('signs the refund with the officers’ signatures in raw public key order and relays the call as prepared', async () => {
    const refund = await preparedTokenizerRefund()
    const requests = stubTreasury()

    const authorized = await theSale().authorizeTokenizerRefund({ prepared: refund, signatures: signedBy(refund.entryHash, OFFICERS) })

    if (!authorized.success) throw new Error(authorized.message)
    const [entry] = simulatedEntries(requests.find(({ method }) => method === 'simulateTransaction')?.params)
    if (entry?.credentials.type !== 'sorobanCredentialsAddressV2') throw new Error('No address entry simulated')
    const signers: Array<{ public_key: Uint8Array }> = scValToNative(entry.credentials.addressV2.signature)
    expect(signers.map(({ public_key }) => toHex(public_key))).toEqual([THIRD, FIRST, SECOND].map((key) => toHex(key.rawPublicKey())))
    expect(entry.credentials.addressV2.signatureExpirationLedger).toBe(refund.expirationLedger)
    expect(relayedCall(authorized.data.invocation)).toEqual({
      method: 'refund_purchases',
      args: [BUYER.publicKey(), REFUNDED_RECEIPTS, TREASURY],
    })
  })

  it('refuses fewer officers than the treasury’s threshold, without simulating', async () => {
    const refund = await preparedTokenizerRefund()
    const requests = stubTreasury()

    expect(
      await theSale().authorizeTokenizerRefund({ prepared: refund, signatures: signedBy(refund.entryHash, [FIRST]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.BELOW_THRESHOLD } })
    expect(requests.map(({ method }) => method)).not.toContain('simulateTransaction')
  })

  it.each([
    ['another buyer', () => ({ buyer: Keypair.random().publicKey() })],
    ['one receipt fewer', () => ({ receipts: REFUNDED_RECEIPTS.slice(1) })],
    ['the receipts in another order', () => ({ receipts: [2, 4, 9] })],
    ['the entry of a refund of other receipts', () => ({ entry: tokenizerRefundEntry({ receipts: [1] }).toXDR('base64') })],
    ['the entry of the treasury’s close', () => ({ entry: closeEntry().toXDR('base64') })],
    ['no entry at all', () => ({ entry: 'bm90IHhkcg==' })],
  ])('refuses a prepared refund changed to %s, without asking the chain', async (_, tampering) => {
    const refund = await preparedTokenizerRefund()
    const requests = stubTreasury()

    expect(
      await theSale().authorizeTokenizerRefund({
        prepared: { ...refund, ...tampering() },
        signatures: signedBy(refund.entryHash, [FIRST, SECOND]),
      }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION } })
    expect(requests).toEqual([])
  })

  it('refuses a prepared refund that lost its receipts, without asking the chain', async () => {
    const { receipts: _, ...refund } = await preparedTokenizerRefund()
    const requests = stubTreasury()

    expect(
      // @ts-expect-error a stored prepared refund can come back without a field
      await theSale().authorizeTokenizerRefund({ prepared: refund, signatures: signedBy(refund.entryHash, [FIRST, SECOND]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION } })
    expect(requests).toEqual([])
  })

  it('refuses signatures over a refund whose expiration was changed after it was prepared, without asking the chain', async () => {
    const refund = await preparedTokenizerRefund()
    const requests = stubTreasury()

    expect(
      await theSale().authorizeTokenizerRefund({
        prepared: { ...refund, expirationLedger: refund.expirationLedger + 1 },
        signatures: signedBy(refund.entryHash, [FIRST, SECOND]),
      }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.SIGNATURE_MISMATCH } })
    expect(requests).toEqual([])
  })

  it('counts an officer who signed twice once', async () => {
    const refund = await preparedTokenizerRefund()
    stubTreasury()

    expect(
      await theSale().authorizeTokenizerRefund({ prepared: refund, signatures: signedBy(refund.entryHash, [FIRST, FIRST]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.BELOW_THRESHOLD } })
  })

  it('is not taken for a close or for the treasury’s own cooling-off refund', async () => {
    const refund = await preparedTokenizerRefund()
    const requests = stubTreasury()
    const signatures = signedBy(refund.entryHash, [FIRST, SECOND])
    const refusal = { success: false, error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION } }

    expect(await theSale().authorizeClose({ prepared: refund, signatures })).toMatchObject(refusal)
    expect(await theSale().authorizeRefund({ prepared: refund, signatures })).toMatchObject(refusal)
    expect(requests).toEqual([])
  })

  it.each([
    ['made over another hash', () => signedBy('ab'.repeat(32), [FIRST, SECOND])],
    ['made by someone who is not an officer', (entryHash: string) => signedBy(entryHash, [FIRST, SECOND, Keypair.random()])],
  ])('refuses a signature %s', async (_, signatures) => {
    const refund = await preparedTokenizerRefund()
    stubTreasury()

    expect(await theSale().authorizeTokenizerRefund({ prepared: refund, signatures: signatures(refund.entryHash) })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.SIGNATURE_MISMATCH },
    })
  })

  it('refuses an entry whose expiration ledger has been reached', async () => {
    const refund = await preparedTokenizerRefund()
    stubTreasury(simulated([], EXPIRATION_LEDGER))

    expect(
      await theSale().authorizeTokenizerRefund({ prepared: refund, signatures: signedBy(refund.entryHash, [FIRST, SECOND]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.ENTRY_EXPIRED } })
  })

  it('names the contract’s refusal when a receipt left the reservation before the signed refund landed', async () => {
    const refund = await preparedTokenizerRefund()
    stubTreasury({ latestLedger: LATEST_LEDGER, error: 'HostError: Error(Contract, #6230)', events: [] })

    expect(
      await theSale().authorizeTokenizerRefund({ prepared: refund, signatures: signedBy(refund.entryHash, [FIRST, SECOND]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNKNOWN_RECEIPT } })
  })
})

describe('tokenizerRefundReceipt', () => {
  const tokenizerRefunded = (overrides: Parameters<typeof refunded>[0] = {}) =>
    refunded({ reason: 'owner', receipts: REFUNDED_RECEIPTS, ...overrides })

  it('reads the quotas, the amount returned and the receipts undone from the tokenizer refund event', () => {
    expect(
      theSale().tokenizerRefundReceipt({ buyer: BUYER.publicKey(), transaction: settledWith([tokenizerRefunded()]) }),
    ).toMatchObject({
      success: true,
      data: { quotas: 5n, paid: 500_000_000n, receipts: REFUNDED_RECEIPTS, chargedReceipts: [] },
    })
  })

  it('names the receipts left charged when the allowlist refused the restore', () => {
    const skipped = saleEvent(SALE, 'restore_skipped', BUYER.publicKey(), scv.struct({ receipts: scv.vec([scv.u32(4), scv.u32(9)]) }))

    expect(
      theSale().tokenizerRefundReceipt({ buyer: BUYER.publicKey(), transaction: settledWith([skipped, tokenizerRefunded()]) }),
    ).toMatchObject({ success: true, data: { receipts: REFUNDED_RECEIPTS, chargedReceipts: [4, 9] } })
  })

  it.each([
    ['a cooling-off refund', refunded({ receipts: REFUNDED_RECEIPTS })],
    ['a failed-sale refund', refunded({ reason: 'failed', receipts: REFUNDED_RECEIPTS })],
    ['a refund to another investor', tokenizerRefunded({ investor: Keypair.random().publicKey() })],
    ['a refund another contract emitted', tokenizerRefunded({ contract: USDC })],
  ])('finds no tokenizer refund in %s', (_, event) => {
    expect(theSale().tokenizerRefundReceipt({ buyer: BUYER.publicKey(), transaction: settledWith([event]) })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.REFUND_NOT_FOUND },
    })
  })

  it('says so when the transaction cannot be read, rather than reporting no refund', () => {
    expect(
      theSale().tokenizerRefundReceipt({
        buyer: BUYER.publicKey(),
        transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta: 'bm90IHhkcg==' },
      }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNREADABLE_TRANSACTION } })
  })
})

const treasuryPurchaseEntry = (overrides: Parameters<typeof purchaseEntry>[0] = {}) =>
  purchaseEntry({ buyer: TREASURY, signer: TREASURY, ...overrides })

const SECOND_PAYMENT = contractCall(USDC, 'transfer', [scv.address(TREASURY), scv.address(BUYER.publicKey()), scv.i128(AMOUNT)])
const TREASURY_PURCHASE = { treasury: TREASURY, amount: AMOUNT, validUntil: VALID_UNTIL }

async function preparedTreasuryPurchase() {
  stubCloseChain(simulated([treasuryPurchaseEntry()]))
  const purchase = await theSale().buy(TREASURY_PURCHASE)
  if (!purchase.success) throw new Error(purchase.message)
  return purchase.data
}

describe('buy by a treasury', () => {
  it('returns the one entry the treasury’s officers sign, valid until the moment the caller names', async () => {
    const purchase = await preparedTreasuryPurchase()

    const entry = xdr.SorobanAuthorizationEntry.fromXDR(purchase.entry, 'base64')
    const expectedHash = hash(buildAuthorizationEntryPreimage(entry, EXPIRATION_LEDGER, Networks.TESTNET).toXDR())
    expect(purchase).toEqual({
      chainId: CHAIN_ID.STELLAR_TESTNET,
      treasury: TREASURY,
      amount: AMOUNT,
      entry: treasuryPurchaseEntry().toXDR('base64'),
      entryHash: toHex(expectedHash),
      expirationLedger: EXPIRATION_LEDGER,
    })
  })

  it('simulates the sale’s buy with the treasury as the buyer and the amount', async () => {
    const requests = stubCloseChain(simulated([treasuryPurchaseEntry()]))

    await theSale().buy(TREASURY_PURCHASE)

    const { method, args } = simulatedMethod(requests.find(({ method }) => method === 'simulateTransaction')?.params)
    expect(method).toBe('buy')
    expect(args.map((arg) => scValToNative(arg))).toEqual([TREASURY, AMOUNT])
  })

  it.each([
    ['buys for another account', treasuryPurchaseEntry({ buyer: Keypair.random().publicKey() })],
    ['buys another amount', treasuryPurchaseEntry({ amount: AMOUNT * 2n })],
    ['buys on another contract', treasuryPurchaseEntry({ sale: USDC })],
    ['pays someone other than the sale', treasuryPurchaseEntry({ recipient: USDC })],
    ['pays more than the purchase', treasuryPurchaseEntry({ paid: AMOUNT * 2n })],
    ['another address would sign', treasuryPurchaseEntry({ signer: Keypair.random().publicKey() })],
    ['also authorizes a second payment', treasuryPurchaseEntry({ alsoAuthorized: [SECOND_PAYMENT] })],
    ['closes the sale', closeEntry()],
  ])('refuses an entry that %s', async (_, entry) => {
    stubCloseChain(simulated([entry]))

    expect(await theSale().buy(TREASURY_PURCHASE)).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION },
    })
  })

  it('refuses a treasury that is not an account address, without asking the chain', async () => {
    const requests = stubCloseChain(simulated([treasuryPurchaseEntry()]))

    expect(await theSale().buy({ ...TREASURY_PURCHASE, treasury: SALE })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.INVALID_TREASURY },
    })
    expect(requests).toEqual([])
  })

  it.each(PURCHASE_REFUSALS)('names contract error %i as %s', async (contractError, code) => {
    stubCloseChain({ latestLedger: LATEST_LEDGER, error: `HostError: Error(Contract, #${contractError})`, events: [] })

    expect(await theSale().buy(TREASURY_PURCHASE)).toMatchObject({ success: false, error: { code } })
  })

  it.each([
    ['already past', LATEST_CLOSE_TIME * 1_000, SALE_REFUSAL.VALID_UNTIL_PASSED],
    ['beyond what the network allows', (LATEST_CLOSE_TIME + MAX_ENTRY_TTL * 5) * 1_000, SALE_REFUSAL.VALID_UNTIL_TOO_LATE],
  ])('refuses a moment %s', async (_, validUntil, code) => {
    stubCloseChain(simulated([treasuryPurchaseEntry()]))

    expect(await theSale().buy({ ...TREASURY_PURCHASE, validUntil })).toMatchObject({ success: false, error: { code } })
  })
})

describe('authorize by a treasury’s officers', () => {
  it('signs the purchase with the officers’ signatures in raw public key order and relays the call as prepared', async () => {
    const purchase = await preparedTreasuryPurchase()
    const requests = stubTreasury()

    const authorized = await theSale().authorize({ prepared: purchase, signatures: signedBy(purchase.entryHash, OFFICERS) })

    if (!authorized.success) throw new Error(authorized.message)
    const [entry] = simulatedEntries(requests.find(({ method }) => method === 'simulateTransaction')?.params)
    if (entry?.credentials.type !== 'sorobanCredentialsAddressV2') throw new Error('No address entry simulated')
    const signers: Array<{ public_key: Uint8Array }> = scValToNative(entry.credentials.addressV2.signature)
    expect(signers.map(({ public_key }) => toHex(public_key))).toEqual([THIRD, FIRST, SECOND].map((key) => toHex(key.rawPublicKey())))
    expect(entry.credentials.addressV2.signatureExpirationLedger).toBe(purchase.expirationLedger)
    expect(relayedCall(authorized.data.invocation)).toEqual({ method: 'buy', args: [TREASURY, AMOUNT] })
  })

  it('relays the same call whatever the order of the signatures', async () => {
    const purchase = await preparedTreasuryPurchase()
    const signatures = signedBy(purchase.entryHash, OFFICERS)
    stubTreasury()

    const inOrder = await theSale().authorize({ prepared: purchase, signatures })
    const reversed = await theSale().authorize({ prepared: purchase, signatures: [...signatures].reverse() })

    expect(inOrder.success).toBe(true)
    expect(reversed).toEqual(inOrder)
  })

  it('refuses fewer officers than the treasury’s threshold, without simulating', async () => {
    const purchase = await preparedTreasuryPurchase()
    const requests = stubTreasury()

    expect(
      await theSale().authorize({ prepared: purchase, signatures: signedBy(purchase.entryHash, [FIRST]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.BELOW_THRESHOLD } })
    expect(requests.map(({ method }) => method)).not.toContain('simulateTransaction')
  })

  it('counts an officer who signed twice once', async () => {
    const purchase = await preparedTreasuryPurchase()
    stubTreasury()

    expect(
      await theSale().authorize({ prepared: purchase, signatures: signedBy(purchase.entryHash, [FIRST, FIRST]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.BELOW_THRESHOLD } })
  })

  it.each([
    ['made over another hash', () => signedBy('ab'.repeat(32), [FIRST, SECOND])],
    ['made by someone who is not an officer', (entryHash: string) => signedBy(entryHash, [FIRST, SECOND, Keypair.random()])],
  ])('refuses a signature %s', async (_, signatures) => {
    const purchase = await preparedTreasuryPurchase()
    stubTreasury()

    expect(
      await theSale().authorize({ prepared: purchase, signatures: signatures(purchase.entryHash) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.SIGNATURE_MISMATCH } })
  })

  it.each([
    ['another amount', () => ({ amount: AMOUNT * 2n })],
    ['another treasury', () => ({ treasury: Keypair.random().publicKey() })],
    ['the entry of a purchase of another amount', () => ({ entry: treasuryPurchaseEntry({ amount: AMOUNT * 2n }).toXDR('base64') })],
    ['the entry of a purchase on another contract', () => ({ entry: treasuryPurchaseEntry({ sale: USDC }).toXDR('base64') })],
    ['an entry that pays someone other than the sale', () => ({ entry: treasuryPurchaseEntry({ recipient: USDC }).toXDR('base64') })],
    ['an entry that also authorizes a second payment', () => ({ entry: treasuryPurchaseEntry({ alsoAuthorized: [SECOND_PAYMENT] }).toXDR('base64') })],
    ['no entry at all', () => ({ entry: 'bm90IHhkcg==' })],
  ])('refuses a prepared purchase changed to %s, without asking the chain', async (_, tampering) => {
    const purchase = { ...(await preparedTreasuryPurchase()), ...tampering() }
    const requests = stubTreasury()

    expect(
      await theSale().authorize({ prepared: purchase, signatures: signedBy(purchase.entryHash, [FIRST, SECOND]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION } })
    expect(requests).toEqual([])
  })

  it('refuses a prepared purchase whose amount came back as text, without asking the chain', async () => {
    const purchase = await preparedTreasuryPurchase()
    const requests = stubTreasury()

    expect(
      await theSale().authorize({
        // @ts-expect-error a stored prepared purchase can come back with its amount as text
        prepared: { ...purchase, amount: String(purchase.amount) },
        signatures: signedBy(purchase.entryHash, [FIRST, SECOND]),
      }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION } })
    expect(requests).toEqual([])
  })

  it('refuses signatures over a purchase whose expiration was changed after it was prepared, without asking the chain', async () => {
    const purchase = await preparedTreasuryPurchase()
    const requests = stubTreasury()

    expect(
      await theSale().authorize({
        prepared: { ...purchase, expirationLedger: purchase.expirationLedger + 1 },
        signatures: signedBy(purchase.entryHash, [FIRST, SECOND]),
      }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.SIGNATURE_MISMATCH } })
    expect(requests).toEqual([])
  })

  it('takes no close or refund for a purchase, nor a purchase for a close or refund', async () => {
    const purchase = await preparedTreasuryPurchase()
    const ownRefund = await preparedTreasuryRefund()
    const tokenizerRefund = await preparedTokenizerRefund()
    stubCloseChain(simulated([closeEntry()]))
    const closing = await theSale().close({ treasury: TREASURY, validUntil: VALID_UNTIL })
    if (!closing.success) throw new Error(closing.message)
    const requests = stubTreasury()
    const signatures = signedBy(purchase.entryHash, [FIRST, SECOND])
    const refusal = { success: false, error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION } }

    for (const other of [closing.data, ownRefund, tokenizerRefund]) {
      expect(
        await theSale().authorize({
          prepared: { ...other, amount: AMOUNT },
          signatures: signedBy(other.entryHash, [FIRST, SECOND]),
        }),
      ).toMatchObject(refusal)
    }
    expect(await theSale().authorizeClose({ prepared: purchase, signatures })).toMatchObject(refusal)
    expect(await theSale().authorizeRefund({ prepared: purchase, signatures })).toMatchObject(refusal)
    expect(
      await theSale().authorizeTokenizerRefund({ prepared: { ...tokenizerRefund, ...purchase }, signatures }),
    ).toMatchObject(refusal)
    expect(requests).toEqual([])
  })

  it('refuses an entry whose expiration ledger has been reached', async () => {
    const purchase = await preparedTreasuryPurchase()
    stubTreasury(simulated([], EXPIRATION_LEDGER))

    expect(
      await theSale().authorize({ prepared: purchase, signatures: signedBy(purchase.entryHash, [FIRST, SECOND]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.ENTRY_EXPIRED } })
  })

  it('names the contract’s refusal when the quotas sold out while the officers signed', async () => {
    const purchase = await preparedTreasuryPurchase()
    stubTreasury({ latestLedger: LATEST_LEDGER, error: 'HostError: Error(Contract, #6207)', events: [] })

    expect(
      await theSale().authorize({ prepared: purchase, signatures: signedBy(purchase.entryHash, [FIRST, SECOND]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.EXCEEDS_SUPPLY } })
  })
})

function cancelEntry({ caller = TREASURY, signer = TREASURY }: { caller?: string; signer?: string } = {}) {
  return entryFor(contractCall(SALE, 'cancel', [scv.address(caller)]), [], signer)
}

async function preparedCancel() {
  stubCloseChain(simulated([cancelEntry()]))
  const cancelling = await theSale().cancel({ treasury: TREASURY, validUntil: VALID_UNTIL })
  if (!cancelling.success) throw new Error(cancelling.message)
  return cancelling.data
}

describe('cancel', () => {
  it('returns the one entry the treasury’s officers sign to fail the sale, valid until the moment the caller names', async () => {
    const cancelling = await preparedCancel()

    const entry = xdr.SorobanAuthorizationEntry.fromXDR(cancelling.entry, 'base64')
    const expectedHash = hash(buildAuthorizationEntryPreimage(entry, EXPIRATION_LEDGER, Networks.TESTNET).toXDR())
    expect(cancelling).toEqual({
      chainId: CHAIN_ID.STELLAR_TESTNET,
      treasury: TREASURY,
      entry: cancelEntry().toXDR('base64'),
      entryHash: toHex(expectedHash),
      expirationLedger: EXPIRATION_LEDGER,
    })
  })

  it.each([
    ['fails the sale for another caller', cancelEntry({ caller: Keypair.random().publicKey() })],
    ['another address would sign', cancelEntry({ signer: Keypair.random().publicKey() })],
    ['closes the sale', closeEntry()],
  ])('refuses an entry that %s', async (_, entry) => {
    stubCloseChain(simulated([entry]))

    expect(await theSale().cancel({ treasury: TREASURY, validUntil: VALID_UNTIL })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION },
    })
  })

  it('refuses a treasury that is not an account address, without asking the chain', async () => {
    const requests = stubCloseChain(simulated([cancelEntry()]))

    expect(await theSale().cancel({ treasury: SALE, validUntil: VALID_UNTIL })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.INVALID_TREASURY },
    })
    expect(requests).toEqual([])
  })

  it.each([
    [6225, SALE_REFUSAL.SALE_DECIDED],
    [6222, SALE_REFUSAL.CONTRACT_REFUSED],
  ])('names contract error %i as %s', async (contractError, code) => {
    stubCloseChain({ latestLedger: LATEST_LEDGER, error: `HostError: Error(Contract, #${contractError})`, events: [] })

    expect(await theSale().cancel({ treasury: TREASURY, validUntil: VALID_UNTIL })).toMatchObject({ success: false, error: { code } })
  })

  it('refuses a moment the chain has already passed', async () => {
    stubCloseChain(simulated([cancelEntry()]))

    expect(await theSale().cancel({ treasury: TREASURY, validUntil: LATEST_CLOSE_TIME * 1_000 })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.VALID_UNTIL_PASSED },
    })
  })
})

describe('authorizeCancel', () => {
  it('signs the entry with the officers’ signatures in raw public key order and relays the call as prepared', async () => {
    const cancelling = await preparedCancel()
    const requests = stubTreasury()

    const authorized = await theSale().authorizeCancel({ prepared: cancelling, signatures: signedBy(cancelling.entryHash, OFFICERS) })

    if (!authorized.success) throw new Error(authorized.message)
    const [entry] = simulatedEntries(requests.find(({ method }) => method === 'simulateTransaction')?.params)
    if (entry?.credentials.type !== 'sorobanCredentialsAddressV2') throw new Error('No address entry simulated')
    const signers: Array<{ public_key: Uint8Array }> = scValToNative(entry.credentials.addressV2.signature)
    expect(signers.map(({ public_key }) => toHex(public_key))).toEqual([THIRD, FIRST, SECOND].map((key) => toHex(key.rawPublicKey())))
    expect(relayedCall(authorized.data.invocation)).toEqual({ method: 'cancel', args: [TREASURY] })
  })

  it('refuses fewer officers than the treasury’s threshold, without simulating', async () => {
    const cancelling = await preparedCancel()
    const requests = stubTreasury()

    expect(
      await theSale().authorizeCancel({ prepared: cancelling, signatures: signedBy(cancelling.entryHash, [FIRST]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.BELOW_THRESHOLD } })
    expect(requests.map(({ method }) => method)).not.toContain('simulateTransaction')
  })

  it('refuses a signature by someone who is not an officer', async () => {
    const cancelling = await preparedCancel()
    stubTreasury()

    expect(
      await theSale().authorizeCancel({
        prepared: cancelling,
        signatures: signedBy(cancelling.entryHash, [FIRST, SECOND, Keypair.random()]),
      }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.SIGNATURE_MISMATCH } })
  })

  it('takes no close for a cancellation, nor a cancellation for a close, a refund or a purchase', async () => {
    const cancelling = await preparedCancel()
    const requests = stubTreasury()
    const signatures = signedBy(cancelling.entryHash, [FIRST, SECOND])
    const refusal = { success: false, error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION } }

    expect(
      await theSale().authorizeCancel({ prepared: { ...cancelling, entry: closeEntry().toXDR('base64') }, signatures }),
    ).toMatchObject(refusal)
    expect(await theSale().authorizeClose({ prepared: cancelling, signatures })).toMatchObject(refusal)
    expect(await theSale().authorizeRefund({ prepared: cancelling, signatures })).toMatchObject(refusal)
    expect(await theSale().authorize({ prepared: { ...cancelling, amount: AMOUNT }, signatures })).toMatchObject(refusal)
    expect(requests).toEqual([])
  })

  it('names the contract’s refusal when the sale was decided while the officers signed', async () => {
    const cancelling = await preparedCancel()
    stubTreasury({ latestLedger: LATEST_LEDGER, error: 'HostError: Error(Contract, #6225)', events: [] })

    expect(
      await theSale().authorizeCancel({ prepared: cancelling, signatures: signedBy(cancelling.entryHash, [FIRST, SECOND]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.SALE_DECIDED } })
  })
})

const PAYMENT = usdcOf(NETWORK.TESTNET)
const PAYMENT_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'
const TRUSTLINE_LIMIT = 1_000_000_000n
const AUTHORIZED = 1
const FROZEN = 0
const FROZEN_KEEPING_OFFERS = 2

type HeldTrustline = { flags?: number; balance?: bigint; limit?: bigint; buying?: bigint }

function trustlineEntry(
  buyer: string,
  { flags = AUTHORIZED, balance = 0n, limit = TRUSTLINE_LIMIT, buying }: HeldTrustline,
  asset: Asset = PAYMENT.asset,
) {
  const accountId = Keypair.fromPublicKey(buyer).xdrPublicKey()
  const trustline = asset.toTrustLineXDRObject()
  return {
    key: xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId, asset: trustline })).toXDR('base64'),
    xdr: xdr.LedgerEntryData.trustline(
      new xdr.TrustLineEntry({
        accountId,
        asset: trustline,
        balance,
        limit,
        flags,
        ext:
          buying === undefined
            ? xdr.TrustLineEntryExt.v0()
            : xdr.TrustLineEntryExt.v1(
                new xdr.TrustLineEntryV1({
                  liabilities: new xdr.Liabilities({ buying, selling: 0n }),
                  ext: xdr.TrustLineEntryV1Ext.v0(),
                }),
              ),
      }),
    ).toXDR('base64'),
    lastModifiedLedgerSeq: 1,
  }
}

type Holding = { purchases: number; trustline?: HeldTrustline | null }

const PAID = 500_000_000n

function refusedWith(contractError: number) {
  return { latestLedger: LATEST_LEDGER, error: `HostError: Error(Contract, #${contractError})`, events: [] }
}

function stubHoldings(
  holdings: Record<string, Holding>,
  {
    paymentAsset = PAYMENT.contract,
    name = scv.string(`USDC:${PAYMENT_ISSUER}`),
    batch = () => simulated([]),
  }: { paymentAsset?: string; name?: xdr.ScVal; batch?: (buyers: Array<string>) => Record<string, unknown> } = {},
) {
  const answers: Record<string, (args: Array<xdr.ScVal>) => xdr.ScVal> = {
    contracts: () => scv.struct({ payment_asset: scv.address(paymentAsset) }),
    name: () => name,
    reservation: ([investor]) => {
      const holding = holdings[String(scValToNative(investor))]
      return holding === undefined
        ? xdr.ScVal.scvVoid()
        : reservationOf(Array.from({ length: holding.purchases }, (_, receipt) => [receipt, purchaseAt(1n, 1_793_000_000n)]))
    },
  }
  return stubJsonRpc(({ method, params }) => {
    if (method === 'getNetwork') return { passphrase: Networks.TESTNET, protocolVersion: 23 }
    if (method === 'getLedgerEntries') {
      const keys = typeof params === 'object' && params !== null && 'keys' in params && Array.isArray(params.keys) ? params.keys : []
      if (keys.length > 200) return rpcError(-32602, `key count (${keys.length}) exceeds maximum supported (200)`)
      const entries = Object.entries(holdings)
        .flatMap(([buyer, { trustline = {} }]) => (trustline === null ? [] : [trustlineEntry(buyer, trustline)]))
        .filter(({ key }) => keys.includes(key))
      return { entries: entries.reverse(), latestLedger: LATEST_LEDGER }
    }
    const { method: called, args } = simulatedMethod(params)
    if (called === 'refund' || called === 'release') return batch(scValToNative(args[0]))
    return simulatedWith(answers[called]?.(args) ?? xdr.ScVal.scvVoid())
  })
}

const holders = (count: number) => Array.from({ length: count }, () => Keypair.random().publicKey())

async function refunding(buyers: Array<string>) {
  const refund = await theSale().failedSaleRefund({ buyers })
  if (!refund.success) throw new Error(refund.message)
  return { ...refund.data, paid: refund.data.batches.map((batch) => batch.buyers) }
}

describe('failedSaleRefund', () => {
  it('returns the refund of the buyers who still hold investments, each once, for anyone to relay', async () => {
    const [first, second, refundedAlready] = holders(3)
    stubHoldings({ [first]: { purchases: 1 }, [second]: { purchases: 3 } })

    const { batches, unpayable } = await refunding([second, refundedAlready, first, second])

    expect(batches).toEqual([
      { chainId: CHAIN_ID.STELLAR_TESTNET, buyers: [second, first], invocation: expect.any(String) },
    ])
    expect(batches.map(({ invocation }) => relayedCall(invocation))).toEqual([{ method: 'refund', args: [[second, first]] }])
    expect(unpayable).toEqual([])
  })

  it.each([
    ['16 buyers with one investment each', Array(16).fill(1), [16]],
    ['a 17th buyer in the next batch', Array(17).fill(1), [16, 1]],
    ['two buyers at 20 investments and one at 2, the heaviest batch the contract takes', [20, 20, 2], [3]],
    ['a buyer who would pass 48 event units in the next batch', [20, 20, 3], [2, 1]],
    ['three buyers at 20 investments, two to a batch', [20, 20, 20], [2, 1]],
  ])('puts %s', async (_, investments, sizes) => {
    const buyers = holders(investments.length)
    stubHoldings(Object.fromEntries(buyers.map((buyer, position) => [buyer, { purchases: investments[position] }])))

    const { paid } = await refunding(buyers)

    expect(paid.map((batch) => batch.length)).toEqual(sizes)
    expect(paid.flat()).toEqual(buyers)
  })

  it('refuses a sale that has not failed, even when nobody is left to refund', async () => {
    stubHoldings({}, { batch: () => refusedWith(6203) })

    expect(await theSale().failedSaleRefund({ buyers: holders(1) })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.SALE_NOT_FAILED },
    })
  })

  it('refuses when a batch would fail, with the contract’s reason', async () => {
    const [buyer] = holders(1)
    stubHoldings({ [buyer]: { purchases: 1 } }, { batch: (buyers) => (buyers.length === 0 ? simulated([]) : refusedWith(11)) })

    expect(await theSale().failedSaleRefund({ buyers: [buyer] })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.BALANCE_FROZEN },
    })
  })

  it.each([
    ['has no trustline', null, UNPAYABLE_REASON.TRUSTLINE_MISSING],
    ['is frozen', { flags: FROZEN }, UNPAYABLE_REASON.BALANCE_FROZEN],
    ['is frozen but keeps its open offers', { flags: FROZEN_KEEPING_OFFERS }, UNPAYABLE_REASON.BALANCE_FROZEN],
    ['has no room under its limit', { balance: TRUSTLINE_LIMIT - PAID + 1n }, UNPAYABLE_REASON.TRUSTLINE_LIMIT_EXCEEDED],
    ['has its room taken by open offers', { balance: TRUSTLINE_LIMIT - PAID, buying: 1n }, UNPAYABLE_REASON.TRUSTLINE_LIMIT_EXCEEDED],
  ])('sets aside a buyer whose account %s, and still pays the others', async (_, trustline, reason) => {
    const [paidFirst, blocked, paidNext] = holders(3)
    stubHoldings({ [paidFirst]: { purchases: 1 }, [blocked]: { purchases: 1, trustline }, [paidNext]: { purchases: 1 } })

    expect(await refunding([paidFirst, blocked, paidNext])).toMatchObject({
      paid: [[paidFirst, paidNext]],
      unpayable: [{ buyer: blocked, reason }],
    })
  })

  it('pays the asset’s own issuer, who needs no trustline', async () => {
    stubHoldings({ [PAYMENT_ISSUER]: { purchases: 1, trustline: null } })

    expect(await refunding([PAYMENT_ISSUER])).toMatchObject({ paid: [[PAYMENT_ISSUER]], unpayable: [] })
  })

  it('pays a buyer whose refund fills their trustline exactly', async () => {
    const [buyer] = holders(1)
    stubHoldings({ [buyer]: { purchases: 1, trustline: { balance: TRUSTLINE_LIMIT - PAID } } })

    expect(await refunding([buyer])).toMatchObject({ paid: [[buyer]], unpayable: [] })
  })

  it('leaves out who was refunded, and pays who was blocked, when asked again', async () => {
    const [refundedFirst, blocked] = holders(2)
    stubHoldings({ [refundedFirst]: { purchases: 2 }, [blocked]: { purchases: 1, trustline: null } })
    const first = await refunding([refundedFirst, blocked])
    stubHoldings({ [blocked]: { purchases: 1 } })

    expect(first.paid).toEqual([[refundedFirst]])
    expect(await refunding([refundedFirst, blocked])).toMatchObject({ paid: [[blocked]], unpayable: [] })
  })

  it('has nothing to relay when nobody holds an investment any more', async () => {
    stubHoldings({})

    expect(await refunding(holders(2))).toMatchObject({ batches: [], unpayable: [] })
  })

  it('refunds more buyers than one read of the ledger takes', async () => {
    const buyers = holders(201)
    stubHoldings(Object.fromEntries(buyers.map((buyer) => [buyer, { purchases: 1 }])))

    const { paid, unpayable } = await refunding(buyers)

    expect(paid.flat()).toEqual(buyers)
    expect(unpayable).toEqual([])
  })

  it('refuses a buyer that is not an account address, without asking the chain', async () => {
    const requests = stubHoldings({})

    expect(await theSale().failedSaleRefund({ buyers: [BUYER.publicKey(), SALE] })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.INVALID_BUYER },
    })
    expect(requests).toEqual([])
  })

  it.each([
    ['a token that is not an issued asset', { name: scv.string('Demo token') }],
    ['a token that takes the name of an issued asset', { paymentAsset: USDC }],
    ['a token whose name only looks like an issued asset', { name: scv.string('USDC:nobody') }],
  ])('refuses a sale paid in %s, since who can receive it cannot be read', async (_, payment) => {
    const [buyer] = holders(1)
    stubHoldings({ [buyer]: { purchases: 1 } }, payment)

    expect(await theSale().failedSaleRefund({ buyers: [buyer] })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_RESPONSE },
    })
  })

  it('says the response was unexpected when a buyer’s investments do not read like a sale’s', async () => {
    stubViews({ refund: xdr.ScVal.scvVoid(), reservation: scv.struct({ schema: scv.u32(1) }) })

    expect(await theSale().failedSaleRefund({ buyers: holders(1) })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_RESPONSE },
    })
  })

  it('says the chain is unavailable, not that trustlines are missing, when they cannot be read', async () => {
    const [buyer] = holders(1)
    stubHoldings({ [buyer]: { purchases: 1 } })
    const answer = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) =>
      String(init.body).includes('getLedgerEntries') ? Promise.reject(new Error('offline')) : answer(url, init),
    )

    expect(await theSale().failedSaleRefund({ buyers: [buyer] })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.CHAIN_UNAVAILABLE },
    })
  })
})

describe('refundReceipt for the buyers of a failed sale', () => {
  const failedRefund = (investor: string, receipts?: Array<number>) => refunded({ reason: 'failed', investor, receipts })
  const skippedRestore = (investor: string, receipts: Array<number>) =>
    saleEvent(SALE, 'restore_skipped', investor, scv.struct({ receipts: scv.vec(receipts.map(scv.u32)) }))

  it('reads one row for each buyer the batch refunded, with the receipts whose allocation was not restored', () => {
    const [first, second] = holders(2)
    const transaction = settledWith([failedRefund(first, [4, 9]), skippedRestore(second, [2]), failedRefund(second, [2])])

    expect(theSale().refundReceipt({ buyers: [first, second], transaction })).toMatchObject({
      success: true,
      data: [
        { buyer: first, quotas: 5n, paid: 500_000_000n, receipts: [4, 9], chargedReceipts: [] },
        { buyer: second, quotas: 5n, paid: 500_000_000n, receipts: [2], chargedReceipts: [2] },
      ],
    })
  })

  it('answers a list, as its type says, when a settled refund names both a buyer and the buyers', () => {
    const [buyer] = holders(1)
    const settled = { buyer, buyers: [buyer], transaction: settledWith([failedRefund(buyer, [4])]) }

    const receipts = theSale().refundReceipt(settled)

    if (!receipts.success) throw new Error(receipts.message)
    expect(receipts.data.map((row) => row.buyer)).toEqual([buyer])
  })

  it('names no receipts for a sale whose event carries no list', () => {
    const [buyer] = holders(1)

    expect(theSale().refundReceipt({ buyers: [buyer], transaction: settledWith([failedRefund(buyer)]) })).toMatchObject({
      success: true,
      data: [{ buyer, paid: 500_000_000n, receipts: [] }],
    })
  })

  it('reads a buyer named twice once, and leaves out a buyer the batch did not refund', () => {
    const [paid, unpaid] = holders(2)

    expect(
      theSale().refundReceipt({ buyers: [paid, unpaid, paid], transaction: settledWith([failedRefund(paid, [4])]) }),
    ).toMatchObject({ success: true, data: [{ buyer: paid }] })
  })

  it.each([
    ['a cooling-off refund', refunded({ receipts: [4] })],
    ['a tokenizer refund', refunded({ reason: 'owner', receipts: [4] })],
    ['a refund another contract emitted', refunded({ reason: 'failed', contract: USDC })],
  ])('reads no rows from %s', (_, event) => {
    expect(theSale().refundReceipt({ buyers: [BUYER.publicKey()], transaction: settledWith([event]) })).toMatchObject({
      success: true,
      data: [],
    })
  })

  it('says so when the transaction cannot be read, rather than reporting no refunds', () => {
    expect(
      theSale().refundReceipt({
        buyers: [BUYER.publicKey()],
        transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta: 'bm90IHhkcg==' },
      }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNREADABLE_TRANSACTION } })
  })
})

function stubCalls(answers: Record<string, Record<string, unknown>>) {
  return stubJsonRpc(({ method, params }) =>
    method === 'getNetwork'
      ? { passphrase: Networks.TESTNET, protocolVersion: 23 }
      : (answers[simulatedMethod(params).method] ?? simulated([])),
  )
}

describe('finalize', () => {
  it('returns the call that finishes the sale, simulated, for anyone to relay', async () => {
    const requests = stubSimulation(simulated([]))

    const finishing = await theSale().finalize()

    if (!finishing.success) throw new Error(finishing.message)
    expect(finishing.data.chainId).toBe(CHAIN_ID.STELLAR_TESTNET)
    expect(relayedCall(finishing.data.invocation)).toEqual({ method: 'finalize', args: [] })
    expect(requests.map(({ method }) => method)).toContain('simulateTransaction')
  })

  it('refuses while a cooling-off window is open, naming when the sale can be finished', async () => {
    stubCalls({ finalize: refusedWith(6214), finalizable_at: simulatedWith(scv.u64(1_795_000_601n)) })

    const finishing = await theSale().finalize()

    expect(finishing).toMatchObject({ success: false, error: { code: SALE_REFUSAL.COOLING_OFF_OPEN } })
    expect(finishing.message).toContain(new Date(1_795_000_601_000).toISOString())
  })

  it.each([
    [6221, SALE_REFUSAL.SALE_NOT_CLOSING],
    [6217, SALE_REFUSAL.QUOTAS_MISSING],
    [1000, SALE_REFUSAL.PAUSED],
    [6228, SALE_REFUSAL.BELOW_MINIMUM],
  ])('names contract error %i as %s', async (contractError, code) => {
    stubSimulation(refusedWith(contractError))

    expect(await theSale().finalize()).toMatchObject({ success: false, error: { code } })
  })
})

function finalizedBy(contract: string, burned: bigint) {
  return new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(),
    contractId: xdr.ContractId.fromXdrObject(StrKey.decodeContract(contract)),
    type: xdr.ContractEventType.contract,
    body: xdr.ContractEventBody.v0(
      new xdr.ContractEventV0({
        topics: [scv.symbol('finalized')],
        data: scv.struct({ raised: scv.i128(300_000_000n), sold_tokens: scv.i128(3n), burned: scv.i128(burned) }),
      }),
    ),
  })
}

describe('finalizeReceipt', () => {
  it('reads the quotas the finish burned', () => {
    expect(theSale().finalizeReceipt({ transaction: settledWith([finalizedBy(SALE, 997n)]) })).toMatchObject({
      success: true,
      data: { burned: 997n },
    })
  })

  it.each([
    ['a transaction that did not finish the sale', [refunded()]],
    ['a finish another contract emitted', [finalizedBy(USDC, 997n)]],
  ])('finds no finish in %s', (_, events) => {
    expect(theSale().finalizeReceipt({ transaction: settledWith(events) })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.FINALIZE_NOT_FOUND },
    })
  })

  it('says so when the transaction cannot be read, rather than reporting no finish', () => {
    expect(
      theSale().finalizeReceipt({ transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta: 'bm90IHhkcg==' } }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNREADABLE_TRANSACTION } })
  })
})

async function releasing(buyers: Array<string>) {
  const release = await theSale().release({ buyers })
  if (!release.success) throw new Error(release.message)
  return release.data.map((batch) => batch.buyers)
}

describe('release', () => {
  it('returns the delivery of the buyers who still hold quotas, each once, for anyone to relay', async () => {
    const [first, second, deliveredAlready] = holders(3)
    stubHoldings({ [first]: { purchases: 1 }, [second]: { purchases: 3 } })

    const release = await theSale().release({ buyers: [second, deliveredAlready, first, second] })

    if (!release.success) throw new Error(release.message)
    expect(release.data).toEqual([{ chainId: CHAIN_ID.STELLAR_TESTNET, buyers: [second, first], invocation: expect.any(String) }])
    expect(release.data.map(({ invocation }) => relayedCall(invocation))).toEqual([{ method: 'release', args: [[second, first]] }])
  })

  it.each([
    [30, [30]],
    [31, [30, 1]],
    [61, [30, 30, 1]],
  ])('delivers %i buyers in batches of %j', async (count, sizes) => {
    const buyers = holders(count)
    stubHoldings(Object.fromEntries(buyers.map((buyer) => [buyer, { purchases: 20 }])))

    const delivered = await releasing(buyers)

    expect(delivered.map((batch) => batch.length)).toEqual(sizes)
    expect(delivered.flat()).toEqual(buyers)
  })

  it('refuses a sale that has not been finished, even when nobody is left to deliver to', async () => {
    stubHoldings({}, { batch: () => refusedWith(6202) })

    expect(await theSale().release({ buyers: holders(1) })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.SALE_NOT_SUCCESSFUL },
    })
  })

  it.each([
    [1000, SALE_REFUSAL.PAUSED],
    [6000, SALE_REFUSAL.SALE_NOT_WHITELISTED],
    [100, SALE_REFUSAL.QUOTAS_MISSING],
  ])('refuses the whole release when a batch would fail with contract error %i, as %s', async (contractError, code) => {
    const [buyer] = holders(1)
    stubHoldings({ [buyer]: { purchases: 1 } }, { batch: (buyers) => (buyers.length === 0 ? simulated([]) : refusedWith(contractError)) })

    expect(await theSale().release({ buyers: [buyer] })).toMatchObject({ success: false, error: { code } })
  })

  it('leaves out who received their quotas when asked again', async () => {
    const [deliveredFirst, deliveredNext] = holders(2)
    stubHoldings({ [deliveredNext]: { purchases: 1 } })

    expect(await releasing([deliveredFirst, deliveredNext])).toEqual([[deliveredNext]])
  })

  it('has nothing to relay when nobody holds quotas any more', async () => {
    stubHoldings({})

    expect(await releasing(holders(2))).toEqual([])
  })

  it('refuses a buyer that is not an account address, without asking the chain', async () => {
    const requests = stubHoldings({})

    expect(await theSale().release({ buyers: [BUYER.publicKey(), SALE] })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.INVALID_BUYER },
    })
    expect(requests).toEqual([])
  })

  it('says the response was unexpected when a buyer’s reservation does not read like a sale’s', async () => {
    stubViews({ release: xdr.ScVal.scvVoid(), reservation: scv.struct({ schema: scv.u32(1) }) })

    expect(await theSale().release({ buyers: holders(1) })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNEXPECTED_RESPONSE },
    })
  })
})

function released(contract: string, investor: string, tokens: bigint) {
  return saleEvent(contract, 'released', investor, scv.struct({ paid: scv.i128(tokens * 100_000_000n), tokens: scv.i128(tokens) }))
}

describe('releaseReceipt', () => {
  it('reads each buyer the release delivered to, with their quotas and what they paid for them', () => {
    const [first, second] = holders(2)

    expect(theSale().releaseReceipt({ transaction: settledWith([released(SALE, first, 2n), released(SALE, second, 5n)]) })).toEqual({
      success: true,
      data: [
        { buyer: first, quotas: 2n, paid: 200_000_000n },
        { buyer: second, quotas: 5n, paid: 500_000_000n },
      ],
      message: expect.any(String),
    })
  })

  it('reads no rows from a refund, nor from a release another contract emitted', () => {
    const transaction = settledWith([refunded({ reason: 'failed' }), released(USDC, BUYER.publicKey(), 2n)])

    expect(theSale().releaseReceipt({ transaction })).toMatchObject({ success: true, data: [] })
  })

  it('says so when the transaction cannot be read, rather than reporting no release', () => {
    expect(
      theSale().releaseReceipt({ transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta: 'bm90IHhkcg==' } }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNREADABLE_TRANSACTION } })
  })
})

type SaleOnChain = {
  state?: string
  finalizableAt?: bigint
  raised?: bigint
  withdrawn?: bigint
  owner?: string
  payees?: Record<string, HeldTrustline | null>
  simulation?: Record<string, unknown>
}

function stubPayoutChain({
  state = 'Successful',
  finalizableAt = BigInt(LATEST_CLOSE_TIME),
  raised = 300_000_000n,
  withdrawn = 100_000_000n,
  owner = TREASURY,
  payees = {},
  simulation,
}: SaleOnChain = {}) {
  const views: Record<string, xdr.ScVal> = {
    state: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(state)]),
    finalizable_at: scv.u64(finalizableAt),
    config: scv.struct({ price: scv.i128(100_000_000n) }),
    accounting: scv.struct({
      supply: scv.i128(1_000n),
      sold_tokens: scv.i128(3n),
      released_tokens: scv.i128(0n),
      raised: scv.i128(raised),
      withdrawn: scv.i128(withdrawn),
    }),
    powers: scv.struct({ owner: scv.address(owner) }),
    contracts: scv.struct({ payment_asset: scv.address(PAYMENT.contract) }),
    name: scv.string(`USDC:${PAYMENT_ISSUER}`),
  }
  const trustlines = Object.entries(payees).flatMap(([payee, trustline]) => (trustline === null ? [] : [trustlineEntry(payee, trustline)]))
  return stubJsonRpc(({ method, params }) => {
    if (method === 'getNetwork') return { passphrase: Networks.TESTNET, protocolVersion: 23 }
    if (method === 'getLatestLedger') return LATEST_LEDGER_ANSWER
    if (method === 'getLedgerEntries') {
      const keys = typeof params === 'object' && params !== null && 'keys' in params && Array.isArray(params.keys) ? params.keys : []
      return { entries: [...ledgerSettings(), ...trustlines].filter(({ key }) => keys.includes(key)), latestLedger: LATEST_LEDGER }
    }
    const called = simulatedMethod(params).method
    const view = views[called]
    if (view !== undefined) return simulatedWith(view)
    return simulation ?? refusedWith(6202)
  })
}

function payoutCall(legs: Array<{ payee: string; amount: bigint }>, treasury = TREASURY) {
  return contractCall(SALE, 'withdraw_payment', [
    scv.vec(legs.map(({ payee, amount }) => scv.struct({ recipient: scv.address(payee), amount: scv.i128(amount) }))),
    scv.address(treasury),
  ])
}

const PAYEES = holders(3)
const LEGS = [
  { payee: PAYEES[0], amount: 120_000_000n },
  { payee: PAYEES[1], amount: 50_000_000n },
  { payee: PAYEES[2], amount: 30_000_000n },
]
const RECEIVING = Object.fromEntries(PAYEES.map((payee) => [payee, {}]))

async function preparedPayout(legs = LEGS) {
  stubPayoutChain({ payees: RECEIVING })
  const payout = await theSale().payout({ treasury: TREASURY, legs, validUntil: VALID_UNTIL })
  if (!payout.success) throw new Error(payout.message)
  return payout.data
}

describe('payout', () => {
  it('returns the one entry the treasury’s officers sign, paying each payee in the order given, valid until the moment the caller names', async () => {
    const payout = await preparedPayout()

    const entry = xdr.SorobanAuthorizationEntry.fromXDR(payout.entry, 'base64')
    expect(payout).toEqual({
      chainId: CHAIN_ID.STELLAR_TESTNET,
      treasury: TREASURY,
      legs: LEGS,
      entry: payout.entry,
      entryHash: toHex(hash(buildAuthorizationEntryPreimage(entry, EXPIRATION_LEDGER, Networks.TESTNET).toXDR())),
      expirationLedger: EXPIRATION_LEDGER,
    })
  })

  it.each([
    ['one leg', LEGS.slice(0, 1)],
    ['several legs', LEGS],
  ])('builds, for %s, the entry a simulation of the payout asks the treasury for, without simulating it', async (_, legs) => {
    const simulatedEntry = entryFor(payoutCall(legs), [], TREASURY)
    const requests = stubPayoutChain({ payees: RECEIVING, simulation: simulated([simulatedEntry]) })

    const payout = await theSale().payout({ treasury: TREASURY, legs, validUntil: VALID_UNTIL })

    if (!payout.success) throw new Error(payout.message)
    const built = xdr.SorobanAuthorizationEntry.fromXDR(payout.data.entry, 'base64')
    expect(built.credentials.type).toBe(simulatedEntry.credentials.type)
    expect(inspectAuthEntry(built).address).toBe(TREASURY)
    expect(built.rootInvocation.toXDR('base64')).toBe(simulatedEntry.rootInvocation.toXDR('base64'))
    expect(requests.map(({ params }) => (params !== null && typeof params === 'object' && 'transaction' in params ? simulatedMethod(params).method : undefined))).not.toContain('withdraw_payment')
  })

  it('builds the very call testnet accepted for a payout in two legs', async () => {
    const envelope = xdr.TransactionEnvelope.fromXDR(readFileSync(join(import.meta.dirname, 'fixtures/payout-envelope.xdr'), 'utf8').trim(), 'base64')
    if (envelope.type !== 'envelopeTypeTx') throw new Error('The fixture is not a transaction envelope')
    const [operation] = envelope.v1.tx.operations
    if (operation?.body.type !== 'invokeHostFunction') throw new Error('The fixture invokes no contract')
    const [accepted] = operation.body.invokeHostFunctionOp.auth
    const owner = 'GCHHQESGCGARAAX3BIHUEHEKHSAFAHBZ3TI5O3L72ONJVTX2UAWJQ62G'
    const legs = [
      { payee: owner, amount: 70_000_000_000n },
      { payee: 'GDNZNRTBQFYIJWIM55KNY6WEGSFLOIZ6CCQ7DP4OJBDWCVMWDTTXAETC', amount: 10_000_000_000n },
    ]
    stubPayoutChain({ owner, raised: 80_000_000_000n, withdrawn: 0n, payees: Object.fromEntries(legs.map(({ payee }) => [payee, { limit: 100_000_000_000n }])) })

    const payout = await theSale('CAYQ6SOR3AL4XOTFMBEUATJ56X2KLSTUUJVXKXXYYHJWCKJIEJNDQJUT').payout({ treasury: owner, legs, validUntil: VALID_UNTIL })

    if (!payout.success) throw new Error(payout.message)
    const built = xdr.SorobanAuthorizationEntry.fromXDR(payout.data.entry, 'base64')
    expect(built.rootInvocation.toXDR('base64')).toBe(accepted?.rootInvocation.toXDR('base64'))
  })

  it('prepares the payout of a closed sale once its last cooling-off window is over', async () => {
    stubPayoutChain({ state: 'Closing', payees: RECEIVING })

    expect(await theSale().payout({ treasury: TREASURY, legs: LEGS, validUntil: VALID_UNTIL })).toMatchObject({ success: true })
  })

  it('refuses a closed sale while a cooling-off window is open, naming when it closes', async () => {
    stubPayoutChain({ state: 'Closing', finalizableAt: BigInt(LATEST_CLOSE_TIME + 1), payees: RECEIVING })

    const payout = await theSale().payout({ treasury: TREASURY, legs: LEGS, validUntil: VALID_UNTIL })

    expect(payout).toMatchObject({ success: false, error: { code: SALE_REFUSAL.COOLING_OFF_OPEN } })
    expect(payout.message).toContain(new Date((LATEST_CLOSE_TIME + 1) * 1_000).toISOString())
  })

  it.each(['Preparing', 'Active', 'Failed'])('refuses a sale that is %s', async (state) => {
    stubPayoutChain({ state, payees: RECEIVING })

    expect(await theSale().payout({ treasury: TREASURY, legs: LEGS, validUntil: VALID_UNTIL })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.SALE_NOT_SUCCESSFUL },
    })
  })

  it.each([
    ['no leg', [], SALE_REFUSAL.INVALID_PAYOUTS],
    ['more than 30 legs', holders(31).map((payee) => ({ payee, amount: 1n })), SALE_REFUSAL.TOO_MANY_PAYEES],
    ['a payee that is the sale', [{ payee: SALE, amount: 1n }], SALE_REFUSAL.INVALID_PAYOUTS],
    ['a payee that is not an address', [{ payee: 'nobody', amount: 1n }], SALE_REFUSAL.INVALID_PAYOUTS],
    ['an amount of zero', [{ payee: PAYEES[0], amount: 0n }], SALE_REFUSAL.INVALID_PAYOUTS],
    ['a negative amount', [{ payee: PAYEES[0], amount: -1n }], SALE_REFUSAL.INVALID_PAYOUTS],
  ])('refuses %s, without asking the chain', async (_, legs, code) => {
    const requests = stubPayoutChain({ payees: RECEIVING })

    expect(await theSale().payout({ treasury: TREASURY, legs, validUntil: VALID_UNTIL })).toMatchObject({ success: false, error: { code } })
    expect(requests).toEqual([])
  })

  it('pays 30 payees in one payout', async () => {
    const payees = holders(30)
    stubPayoutChain({ payees: Object.fromEntries(payees.map((payee) => [payee, {}])) })

    const legs = payees.map((payee) => ({ payee, amount: 1n }))
    expect(await theSale().payout({ treasury: TREASURY, legs, validUntil: VALID_UNTIL })).toMatchObject({ success: true })
  })

  it('refuses a treasury that is not an account address, without asking the chain', async () => {
    const requests = stubPayoutChain({ payees: RECEIVING })

    expect(await theSale().payout({ treasury: SALE, legs: LEGS, validUntil: VALID_UNTIL })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.INVALID_TREASURY },
    })
    expect(requests).toEqual([])
  })

  it('refuses a treasury that does not own the sale', async () => {
    stubPayoutChain({ owner: Keypair.random().publicKey(), payees: RECEIVING })

    expect(await theSale().payout({ treasury: TREASURY, legs: LEGS, validUntil: VALID_UNTIL })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.INVALID_TREASURY },
    })
  })

  it.each([
    ['pays out what was raised and not yet paid out', 'Successful', 100_000_000n, 200_000_000n, true],
    ['pays out more than was raised and not yet paid out', 'Successful', 100_000_000n, 200_000_001n, false],
    ['pays out, while closed, all that was raised', 'Closing', 0n, 300_000_000n, true],
    ['pays out, while closed, more than was raised', 'Closing', 0n, 300_000_001n, false],
  ])('%s', async (_, state, withdrawn, total, success) => {
    const [payee] = PAYEES
    stubPayoutChain({ state, withdrawn, payees: { [payee]: { limit: 1_000_000_000n } } })

    const payout = await theSale().payout({ treasury: TREASURY, legs: [{ payee, amount: total }], validUntil: VALID_UNTIL })

    expect(payout).toMatchObject(success ? { success } : { success, error: { code: SALE_REFUSAL.EXCEEDS_WITHDRAWABLE } })
  })

  it('names every payee that cannot receive the payment asset, with the reason, before anything is signed', async () => {
    const [receiving, missing, frozen] = PAYEES
    stubPayoutChain({ payees: { [receiving]: {}, [missing]: null, [frozen]: { flags: FROZEN } } })

    expect(await theSale().payout({ treasury: TREASURY, legs: LEGS, validUntil: VALID_UNTIL })).toMatchObject({
      success: false,
      error: {
        code: SALE_REFUSAL.UNPAYABLE_PAYEES,
        unpayable: [
          { payee: missing, reason: UNPAYABLE_REASON.TRUSTLINE_MISSING },
          { payee: frozen, reason: UNPAYABLE_REASON.BALANCE_FROZEN },
        ],
      },
    })
  })

  it('adds up the legs of a payee paid twice before checking the room under their trustline', async () => {
    const [payee] = PAYEES
    stubPayoutChain({ payees: { [payee]: { balance: TRUSTLINE_LIMIT - 150n } } })

    const legs = [
      { payee, amount: 100n },
      { payee, amount: 100n },
    ]
    expect(await theSale().payout({ treasury: TREASURY, legs, validUntil: VALID_UNTIL })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.UNPAYABLE_PAYEES, unpayable: [{ payee, reason: UNPAYABLE_REASON.TRUSTLINE_LIMIT_EXCEEDED }] },
    })
  })

  it('pays the asset’s own issuer, who needs no trustline', async () => {
    stubPayoutChain()

    expect(
      await theSale().payout({ treasury: TREASURY, legs: [{ payee: PAYMENT_ISSUER, amount: 1n }], validUntil: VALID_UNTIL }),
    ).toMatchObject({ success: true })
  })

  it('refuses a moment the chain has already passed', async () => {
    stubPayoutChain({ payees: RECEIVING })

    expect(await theSale().payout({ treasury: TREASURY, legs: LEGS, validUntil: LATEST_CLOSE_TIME * 1_000 })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.VALID_UNTIL_PASSED },
    })
  })
})

describe('authorizePayout', () => {
  it('signs the payout with the officers’ signatures in raw public key order and relays the call as prepared', async () => {
    const payout = await preparedPayout()
    const requests = stubTreasury()

    const authorized = await theSale().authorizePayout({ prepared: payout, signatures: signedBy(payout.entryHash, OFFICERS) })

    if (!authorized.success) throw new Error(authorized.message)
    const [entry] = simulatedEntries(requests.find(({ method }) => method === 'simulateTransaction')?.params)
    if (entry?.credentials.type !== 'sorobanCredentialsAddressV2') throw new Error('No address entry simulated')
    const signers: Array<{ public_key: Uint8Array }> = scValToNative(entry.credentials.addressV2.signature)
    expect(signers.map(({ public_key }) => toHex(public_key))).toEqual([THIRD, FIRST, SECOND].map((key) => toHex(key.rawPublicKey())))
    expect(relayedCall(authorized.data.invocation)).toEqual({
      method: 'withdraw_payment',
      args: [LEGS.map(({ payee, amount }) => ({ recipient: payee, amount })), TREASURY],
    })
  })

  it('refuses as not finished while the sale is closed, and authorizes the same signatures once it is finished', async () => {
    const payout = await preparedPayout()
    const signatures = signedBy(payout.entryHash, [FIRST, SECOND])
    stubTreasury(refusedWith(6202))

    expect(await theSale().authorizePayout({ prepared: payout, signatures })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.SALE_NOT_SUCCESSFUL },
    })
    stubTreasury()
    expect(await theSale().authorizePayout({ prepared: payout, signatures })).toMatchObject({ success: true })
  })

  it('refuses fewer officers than the treasury’s threshold, without simulating', async () => {
    const payout = await preparedPayout()
    const requests = stubTreasury()

    expect(await theSale().authorizePayout({ prepared: payout, signatures: signedBy(payout.entryHash, [FIRST]) })).toMatchObject({
      success: false,
      error: { code: SALE_REFUSAL.BELOW_THRESHOLD },
    })
    expect(requests.map(({ method }) => method)).not.toContain('simulateTransaction')
  })

  it('refuses a signature by someone who is not an officer', async () => {
    const payout = await preparedPayout()
    stubTreasury()

    expect(
      await theSale().authorizePayout({ prepared: payout, signatures: signedBy(payout.entryHash, [FIRST, Keypair.random()]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.SIGNATURE_MISMATCH } })
  })

  it.each([
    ['an amount changed', (legs: typeof LEGS) => [{ ...legs[0], amount: legs[0].amount + 1n }, ...legs.slice(1)]],
    ['two payees swapped', (legs: typeof LEGS) => [legs[1], legs[0], legs[2]]],
    ['a leg dropped', (legs: typeof LEGS) => legs.slice(1)],
    ['a leg added', (legs: typeof LEGS) => [...legs, legs[0]]],
  ])('refuses a prepared payout with %s after it was prepared, without asking the chain', async (_, change) => {
    const payout = await preparedPayout()
    const requests = stubTreasury()

    expect(
      await theSale().authorizePayout({
        prepared: { ...payout, legs: change(payout.legs) },
        signatures: signedBy(payout.entryHash, [FIRST, SECOND]),
      }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION } })
    expect(requests).toEqual([])
  })

  it('refuses a prepared payout whose amounts came back as text, without asking the chain', async () => {
    const payout = await preparedPayout()
    const requests = stubTreasury()
    const stored = JSON.parse(JSON.stringify(payout, (_, value) => (typeof value === 'bigint' ? String(value) : value)))

    expect(
      await theSale().authorizePayout({ prepared: stored, signatures: signedBy(payout.entryHash, [FIRST, SECOND]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION } })
    expect(requests).toEqual([])
  })

  it('takes no close for a payout, nor a payout for a close', async () => {
    const payout = await preparedPayout()
    const requests = stubTreasury()
    const signatures = signedBy(payout.entryHash, [FIRST, SECOND])
    const refusal = { success: false, error: { code: SALE_REFUSAL.UNEXPECTED_AUTHORIZATION } }

    expect(await theSale().authorizePayout({ prepared: { ...payout, entry: closeEntry().toXDR('base64') }, signatures })).toMatchObject(refusal)
    expect(await theSale().authorizeClose({ prepared: payout, signatures })).toMatchObject(refusal)
    expect(requests).toEqual([])
  })

  it.each([
    [6218, SALE_REFUSAL.EXCEEDS_WITHDRAWABLE],
    [13, SALE_REFUSAL.TRUSTLINE_MISSING],
    [1000, SALE_REFUSAL.PAUSED],
  ])('names contract error %i as %s when the signed payout is simulated', async (contractError, code) => {
    const payout = await preparedPayout()
    stubTreasury(refusedWith(contractError))

    expect(
      await theSale().authorizePayout({ prepared: payout, signatures: signedBy(payout.entryHash, [FIRST, SECOND]) }),
    ).toMatchObject({ success: false, error: { code } })
  })

  it('refuses an entry whose expiration ledger has been reached', async () => {
    const payout = await preparedPayout()
    stubTreasury(simulated([], EXPIRATION_LEDGER))

    expect(
      await theSale().authorizePayout({ prepared: payout, signatures: signedBy(payout.entryHash, [FIRST, SECOND]) }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.ENTRY_EXPIRED } })
  })
})

function paidOut(contract: string, payee: string, amount: bigint) {
  return saleEvent(contract, 'payment_withdrawn', payee, scv.struct({ amount: scv.i128(amount) }))
}

describe('payoutReceipt', () => {
  it('reads each leg the payout paid, in order, a payee paid twice included', () => {
    const [first, second] = PAYEES
    const transaction = settledWith([paidOut(SALE, first, 5n), paidOut(SALE, second, 7n), paidOut(SALE, first, 9n)])

    expect(theSale().payoutReceipt({ transaction })).toMatchObject({
      success: true,
      data: [
        { payee: first, amount: 5n },
        { payee: second, amount: 7n },
        { payee: first, amount: 9n },
      ],
    })
  })

  it('finds no payout in a release, nor in a payout another contract emitted', () => {
    const transaction = settledWith([released(SALE, BUYER.publicKey(), 2n), paidOut(USDC, PAYEES[0], 5n)])

    expect(theSale().payoutReceipt({ transaction })).toMatchObject({ success: false, error: { code: SALE_REFUSAL.PAYOUT_NOT_FOUND } })
  })

  it('says so when the transaction cannot be read, rather than reporting no payout', () => {
    expect(
      theSale().payoutReceipt({ transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta: 'bm90IHhkcg==' } }),
    ).toMatchObject({ success: false, error: { code: SALE_REFUSAL.UNREADABLE_TRANSACTION } })
  })
})
