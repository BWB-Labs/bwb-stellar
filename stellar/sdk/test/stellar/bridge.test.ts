import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  Address,
  buildAuthorizationEntryPreimage,
  hash,
  inspectAuthEntry,
  Keypair,
  Networks,
  scValToNative,
  SorobanDataBuilder,
  xdr,
} from '@stellar/stellar-sdk/base'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  BRIDGE_REFUSAL,
  CHAIN_ID,
  createBwbSdk,
  reconcile,
  type Bridge,
  type PreparedSend,
} from '../../src/index.js'
import { connect, NETWORK } from '../../src/stellar/network.js'
import { fromHex, toHex } from '../../src/stellar/signing.js'
import { RPC_URL, stubJsonRpc } from './support/chain.js'

const TOKEN_MESSENGER_MINTER = 'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP'
const FORWARDER = 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ'
const USDC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const HOLDER = Keypair.random()
const RECIPIENT = '0x3fEE754cfb03DAB3fe0f568aB0B75Ca0CdcA60B8'
const AMOUNT = 51_234_560n
const LATEST_LEDGER = 5_000
const EXPIRATION_LEDGER = 5_360
const LATEST_CLOSE_TIME = 1_795_000_000
const LEDGER_MS = 5_000
const BURN_HASH = '7703cb466fae3978503253350fa8e2753a4d207facbb0df60acefa1b0458236a'
const MINT_HASH = '56fd53212cd71a18bdf725846ec385f834086b8461dfe4d29dc6575603865d70'
const BURN_META = readFixture('bridge-burn-meta.xdr')
const MINT_META = readFixture('bridge-mint-meta.xdr')
const MESSAGE =
  '0x00000001000000060000001bf6f22fa9ad1c1c9d41eaf8296322093c31016b0439137b31ed1a501602a2c4880000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daada6f9ee0786c812344d82817ef19b648b4af120f8bd10bf658e6b99eacff24b83de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e000003e8000003e8'
const ATTESTATION =
  '0x1a4f9b6e2195b8e4c1b7ff3090b32264d9b1d5bbeb92dd3c710612d73ebdf9f331482bda23ef098d1fdf0b6fe6da1ef12e426159185fb52dbfe174802bffd69f1c'

function readFixture(name: string): string {
  return readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8').trim()
}

function simulationSucceeded(latestLedger = LATEST_LEDGER) {
  return {
    latestLedger,
    minResourceFee: '500',
    transactionData: new SorobanDataBuilder().setResourceFee('500').build().toXDR('base64'),
    results: [{ xdr: xdr.ScVal.scvVoid().toXDR('base64'), auth: [] }],
    events: [],
  }
}

function simulationRefused(contractError: number, latestLedger = LATEST_LEDGER) {
  return { latestLedger, error: `HostError: Error(Contract, #${contractError})`, events: [] }
}

const SCP_TIMING = xdr.LedgerEntryData.configSetting(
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

function stubChain({
  simulated = [simulationSucceeded()],
  transaction = { status: 'SUCCESS', resultMetaXdr: BURN_META },
}: { simulated?: Array<Record<string, unknown>>; transaction?: Record<string, unknown> } = {}) {
  const simulations = [...simulated]
  return stubJsonRpc(({ method }) => {
    if (method === 'getNetwork') return { passphrase: Networks.TESTNET, protocolVersion: 30 }
    if (method === 'getLatestLedger') {
      return { id: 'ab'.repeat(32), sequence: LATEST_LEDGER, protocolVersion: 30, closeTime: String(LATEST_CLOSE_TIME) }
    }
    if (method === 'getLedgerEntries') {
      return {
        entries: [
          {
            key: xdr.LedgerKey.configSetting(
              new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId.configSettingScpTiming }),
            ).toXDR('base64'),
            xdr: SCP_TIMING.toXDR('base64'),
            lastModifiedLedgerSeq: 1,
          },
        ],
        latestLedger: LATEST_LEDGER,
      }
    }
    if (method === 'simulateTransaction') return simulations.length > 1 ? simulations.shift() : simulations[0]
    return {
      latestLedger: LATEST_LEDGER,
      latestLedgerCloseTime: String(LATEST_CLOSE_TIME),
      oldestLedger: 1,
      oldestLedgerCloseTime: '0',
      ledger: 4_900,
      createdAt: String(LATEST_CLOSE_TIME),
      applicationOrder: 1,
      feeBump: false,
      envelopeXdr: '',
      resultXdr: '',
      ...transaction,
    }
  })
}

function theBridge(): Bridge {
  const client = createBwbSdk({
    chains: { [CHAIN_ID.STELLAR_TESTNET]: { rpc: connect({ network: NETWORK.TESTNET, rpcUrls: [RPC_URL] }) } },
  }).select(CHAIN_ID.STELLAR_TESTNET)
  if (!client.success) throw new Error(client.message)
  return client.data.bridge()
}

function sending(overrides: Partial<Parameters<Bridge['send']>[0]> = {}) {
  return {
    holder: HOLDER.publicKey(),
    recipient: RECIPIENT,
    destinationChainId: CHAIN_ID.BASE_TESTNET,
    amount: AMOUNT,
    maxFee: 0n,
    ...overrides,
  }
}

async function prepared(): Promise<PreparedSend> {
  stubChain()
  const send = await theBridge().send(sending())
  if (!send.success) throw new Error(send.message)
  return send.data
}

function signaturesOver({ toSign }: PreparedSend, key = HOLDER): Array<string> {
  return toSign.map(({ hash: entryHash }) => `0x${toHex(key.sign(fromHex(entryHash)))}`)
}

function callOf(payload: string) {
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(payload, 'base64')
  const authorized = entry.rootInvocation.function
  if (authorized.type !== 'sorobanAuthorizedFunctionTypeContractFn') throw new Error('No contract call to sign')
  const { contractAddress, functionName, args } = authorized.contractFn
  return {
    entry,
    contract: Address.fromScAddress(contractAddress).toString(),
    method: functionName.toString(),
    args: args.map((arg) => scValToNative(arg)),
    subInvocations: entry.rootInvocation.subInvocations.length,
  }
}

function invoked(submission: string) {
  const { body } = xdr.Operation.fromXDR(submission, 'base64')
  if (body.type !== 'invokeHostFunction' || body.invokeHostFunctionOp.hostFunction.type !== 'hostFunctionTypeInvokeContract') {
    throw new Error('No contract call')
  }
  const { contractAddress, functionName, args } = body.invokeHostFunctionOp.hostFunction.invokeContract
  return {
    contract: Address.fromScAddress(contractAddress).toString(),
    method: functionName.toString(),
    args,
    auth: body.invokeHostFunctionOp.auth.map((entry) => inspectAuthEntry(entry)),
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('send', () => {
  it('returns the allowance and then the burn for the holder to sign, each with its hash, and when they expire', async () => {
    const send = await prepared()

    const [allowance, burn] = send.toSign
    expect(send).toMatchObject({
      chainId: CHAIN_ID.STELLAR_TESTNET,
      expiresAt: (LATEST_CLOSE_TIME + 360 * 5) * 1_000,
    })
    expect(send.toSign.map(({ payload, hash: entryHash }) => ({ payload, hash: entryHash }))).toEqual(
      [allowance, burn].map(({ payload }) => ({
        payload,
        hash: toHex(
          hash(
            buildAuthorizationEntryPreimage(
              xdr.SorobanAuthorizationEntry.fromXDR(payload, 'base64'),
              EXPIRATION_LEDGER,
              Networks.TESTNET,
            ).toXDR(),
          ),
        ),
      })),
    )
  })

  it('approves exactly the amount for the token messenger, live until the entries expire', async () => {
    const [allowance] = (await prepared()).toSign

    expect(callOf(allowance.payload)).toMatchObject({
      contract: USDC,
      method: 'approve',
      args: [HOLDER.publicKey(), TOKEN_MESSENGER_MINTER, AMOUNT, EXPIRATION_LEDGER],
      subInvocations: 0,
    })
  })

  it('burns into Base for the recipient at standard finality, leaving the destination caller open', async () => {
    const [, burn] = (await prepared()).toSign

    const { contract, method, args, entry } = callOf(burn.payload)
    expect({ contract, method }).toEqual({ contract: TOKEN_MESSENGER_MINTER, method: 'deposit_for_burn' })
    expect(args.map((arg: unknown) => (arg instanceof Uint8Array ? toHex(arg) : arg))).toEqual([
      HOLDER.publicKey(),
      AMOUNT,
      6,
      `000000000000000000000000${RECIPIENT.slice(2).toLowerCase()}`,
      USDC,
      '0'.repeat(64),
      0n,
      2000,
    ])
    expect(inspectAuthEntry(entry)).toMatchObject({ address: HOLDER.publicKey(), signatureExpirationLedger: EXPIRATION_LEDGER })
  })

  it.each([
    ['an amount with a seventh decimal', { amount: 51_234_567n }, BRIDGE_REFUSAL.LOSES_PRECISION],
    ['a recipient that is not a Base address', { recipient: HOLDER.publicKey() }, BRIDGE_REFUSAL.INVALID_RECIPIENT],
    ['a holder that is not an account', { holder: USDC }, BRIDGE_REFUSAL.INVALID_HOLDER],
    ['Base on the other chain environment', { destinationChainId: CHAIN_ID.BASE_MAINNET }, BRIDGE_REFUSAL.DESTINATION_NOT_SUPPORTED],
    ['Stellar itself', { destinationChainId: CHAIN_ID.STELLAR_TESTNET }, BRIDGE_REFUSAL.DESTINATION_NOT_SUPPORTED],
  ])('refuses %s before asking the chain', async (_, overrides, code) => {
    const requests = stubChain()

    const send = await theBridge().send(sending(overrides))

    expect(send).toMatchObject({ success: false, error: { code } })
    expect(requests).toEqual([])
  })
})

describe('authorizeSend', () => {
  it('returns the signed allowance and then the signed burn, both signed before either is submitted', async () => {
    const send = await prepared()
    const requests = stubChain()

    const authorized = await theBridge().authorizeSend({ prepared: send, signatures: signaturesOver(send) })

    if (!authorized.success) throw new Error(authorized.message)
    const signedBy = expect.objectContaining({ address: HOLDER.publicKey(), signed: true, signatureExpirationLedger: EXPIRATION_LEDGER })
    expect(authorized.data.submissions.map((submission) => invoked(submission))).toEqual([
      expect.objectContaining({ contract: USDC, method: 'approve', auth: [signedBy] }),
      expect.objectContaining({ contract: TOKEN_MESSENGER_MINTER, method: 'deposit_for_burn', auth: [signedBy] }),
    ])
    expect(requests.map(({ method }) => method)).not.toContain('sendTransaction')
  })

  it.each([
    ['only one signature', (send: PreparedSend) => signaturesOver(send).slice(0, 1)],
    ['the signatures in the wrong order', (send: PreparedSend) => signaturesOver(send).reverse()],
    ['signatures by someone else', (send: PreparedSend) => signaturesOver(send, Keypair.random())],
  ])('refuses %s', async (_, signatures) => {
    const send = await prepared()
    stubChain()

    const authorized = await theBridge().authorizeSend({ prepared: send, signatures: signatures(send) })

    expect(authorized).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.SIGNATURE_MISMATCH } })
  })

  it('refuses signatures over the hashes it prepared when the entries were changed since', async () => {
    const send = await prepared()
    const [allowance, burn] = send.toSign
    const other = xdr.SorobanAuthorizationEntry.fromXDR(burn.payload, 'base64')
    const authorized = other.rootInvocation.function
    if (authorized.type !== 'sorobanAuthorizedFunctionTypeContractFn') throw new Error('No contract call to sign')
    authorized.contractFn.args[3] = xdr.ScVal.scvBytes(new Uint8Array(32).fill(1))
    const changed = { ...send, toSign: [allowance, { ...burn, payload: other.toXDR('base64') }] }
    stubChain()

    const refusal = await theBridge().authorizeSend({ prepared: changed, signatures: signaturesOver(send) })

    expect(refusal).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.SIGNATURE_MISMATCH } })
  })

  it('refuses entries that are not the allowance and the burn it prepared', async () => {
    const send = await prepared()
    const swapped = { ...send, toSign: [...send.toSign].reverse() }
    stubChain()

    const authorized = await theBridge().authorizeSend({ prepared: swapped, signatures: signaturesOver(swapped) })

    expect(authorized).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.UNEXPECTED_AUTHORIZATION } })
  })

  it('refuses entries the chain has outlived', async () => {
    const send = await prepared()
    stubChain({ simulated: [simulationSucceeded(EXPIRATION_LEDGER)] })

    const authorized = await theBridge().authorizeSend({ prepared: send, signatures: signaturesOver(send) })

    expect(authorized).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.ENTRY_EXPIRED } })
  })

  it('reports a refusal of the signed allowance by the contract', async () => {
    const send = await prepared()
    stubChain({ simulated: [simulationRefused(6900)] })

    const authorized = await theBridge().authorizeSend({ prepared: send, signatures: signaturesOver(send) })

    expect(authorized).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.CONTRACT_REFUSED } })
  })
})

describe('requestAttestationAgain', () => {
  it('refuses a burn from Stellar as not expired, since it has standard finality', async () => {
    const asked: Array<string> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        asked.push(url)
        return new Response(readFixture('iris-stellar-burn.json'))
      }),
    )

    const requested = await theBridge().requestAttestationAgain({ chainId: CHAIN_ID.STELLAR_TESTNET, transactionHash: BURN_HASH })

    expect(requested).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.ATTESTATION_NOT_EXPIRED } })
    expect(asked).toEqual([`https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=${BURN_HASH}`])
  })
})

describe('receive', () => {
  it("prepares the forwarder's mint with Circle's message and attestation", async () => {
    stubChain()

    const delivery = await theBridge().receive({ message: MESSAGE, attestation: ATTESTATION })

    if (!delivery.success) throw new Error(delivery.message)
    const { contract, method, args, auth } = invoked(delivery.data.payload)
    expect({
      chainId: delivery.data.chainId,
      contract,
      method,
      args: args.map((arg) => `0x${toHex(scValToNative(arg))}`),
      auth,
    }).toEqual({
      chainId: CHAIN_ID.STELLAR_TESTNET,
      contract: FORWARDER,
      method: 'mint_and_forward',
      args: [MESSAGE, ATTESTATION],
      auth: [],
    })
  })

  it('refuses a message past its expiration ledger as expired', async () => {
    stubChain({ simulated: [simulationRefused(7117)] })

    const delivery = await theBridge().receive({ message: MESSAGE, attestation: ATTESTATION })

    expect(delivery).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.ATTESTATION_EXPIRED } })
  })

  it('refuses a recipient with no USDC trustline, and prepares the same message once the trustline exists', async () => {
    stubChain({ simulated: [simulationRefused(13), simulationSucceeded()] })
    const bridge = theBridge()

    const missing = await bridge.receive({ message: MESSAGE, attestation: ATTESTATION })
    const retried = await bridge.receive({ message: MESSAGE, attestation: ATTESTATION })

    expect(missing).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.TRUSTLINE_MISSING } })
    expect(retried).toMatchObject({ success: true })
  })

  it('reports a message already minted as already delivered', async () => {
    stubChain({ simulated: [simulationRefused(6908)] })

    const delivery = await theBridge().receive({ message: MESSAGE, attestation: ATTESTATION })

    expect(delivery).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.ALREADY_DELIVERED } })
  })

  it('reports any other refusal as refused by the contract', async () => {
    stubChain({ simulated: [simulationRefused(6900)] })

    const delivery = await theBridge().receive({ message: MESSAGE, attestation: ATTESTATION })

    expect(delivery).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.CONTRACT_REFUSED } })
  })
})

describe('sentReceipt', () => {
  it('reads what left the holder for the token messenger in a burn on testnet', async () => {
    stubChain({ transaction: { status: 'SUCCESS', resultMetaXdr: BURN_META } })

    const receipt = await theBridge().sentReceipt({ chainId: CHAIN_ID.STELLAR_TESTNET, transactionHash: BURN_HASH })

    expect(receipt).toMatchObject({ success: true, data: { sent: { units: 10_000_000n, decimals: 7 } } })
  })

  it('refuses a transaction that moved nothing into the token messenger', async () => {
    stubChain({ transaction: { status: 'SUCCESS', resultMetaXdr: MINT_META } })

    const receipt = await theBridge().sentReceipt({ chainId: CHAIN_ID.STELLAR_TESTNET, transactionHash: MINT_HASH })

    expect(receipt).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.TRANSFER_NOT_FOUND } })
  })

  it.each([
    ['NOT_FOUND', BRIDGE_REFUSAL.TRANSACTION_NOT_FOUND],
    ['FAILED', BRIDGE_REFUSAL.TRANSACTION_FAILED],
  ])('refuses a transaction the chain reports as %s', async (status, code) => {
    stubChain({ transaction: { status, resultMetaXdr: undefined } })

    const receipt = await theBridge().sentReceipt({ chainId: CHAIN_ID.STELLAR_TESTNET, transactionHash: BURN_HASH })

    expect(receipt).toMatchObject({ success: false, error: { code } })
  })

  it('refuses a transaction on another chain', async () => {
    const receipt = await theBridge().sentReceipt({ chainId: CHAIN_ID.BASE_TESTNET, transactionHash: BURN_HASH })

    expect(receipt).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.CHAIN_MISMATCH } })
  })
})

describe('receivedReceipt', () => {
  it('reads what reached the recipient and the fee Circle kept in a fast delivery on testnet, which reconciles with the message', async () => {
    stubChain({ transaction: { status: 'SUCCESS', resultMetaXdr: MINT_META } })

    const receipt = await theBridge().receivedReceipt({ chainId: CHAIN_ID.STELLAR_TESTNET, transactionHash: MINT_HASH })

    if (!receipt.success) throw new Error(receipt.message)
    expect(receipt.data).toEqual({ received: { units: 250_000_010n, decimals: 7 }, fee: { units: 32_500n, decimals: 7 } })
    expect(reconcile({ sent: { units: 25_003_251n, decimals: 6 }, ...receipt.data })).toMatchObject({ success: true })
  })

  it('refuses a transaction the forwarder paid nothing from', async () => {
    stubChain({ transaction: { status: 'SUCCESS', resultMetaXdr: BURN_META } })

    const receipt = await theBridge().receivedReceipt({ chainId: CHAIN_ID.STELLAR_TESTNET, transactionHash: BURN_HASH })

    expect(receipt).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.TRANSFER_NOT_FOUND } })
  })
})
