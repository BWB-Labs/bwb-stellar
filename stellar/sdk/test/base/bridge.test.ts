import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  concat,
  createPublicClient,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  http,
  isHex,
  numberToHex,
  parseAbi,
  sliceHex,
  type Hex,
} from 'viem'
import { baseSepolia } from 'viem/chains'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  ATTESTATION_STATUS,
  baseBridge,
  BRIDGE_REFUSAL,
  BRIDGE_SPEED,
  CHAIN_ID,
  checkSendIntoStellar,
  reconcile,
} from '../../src/index.js'

const RPC_URL = 'https://base-rpc.example'
const FIXTURES = join(import.meta.dirname, 'fixtures')
const RECIPIENT = 'GCIPXWHBUPVJJ3WP5JANJATSZQ74VHUQ7QAX5NZ3S6PMQP4L5GIQRZGD'
const HOLDER = '0x3fEE754cfb03DAB3fe0f568aB0B75Ca0CdcA60B8'
const TOKEN_MESSENGER = '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA'
const FORWARDER = '0x3de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e'
const FAST_BURN = '0x4e4c899d26857cfb04d47372c8639b84f3eac0191a77f5f227d537051917663c'
const STANDARD_BURN = '0x284105a0c30051e64a3eaded176c4b3533bb12b4be8444cc607e9b26d24af2b5'
const DELIVERY = '0xf24a80f71f4ef38927fe3a28eca50d094398e4310fc38adcf0f09ff53e51e845'
const ABI = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)',
  'function receiveMessage(bytes message, bytes attestation) returns (bool)',
])
const EXECUTIONS = [
  {
    type: 'tuple[]',
    components: [
      { name: 'target', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'callData', type: 'bytes' },
    ],
  },
] as const

function hex(value: string): Hex {
  if (!isHex(value)) throw new Error(`${value} is not hex`)
  return value
}

function fixture(name: string) {
  return JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'))
}

const RECEIPTS: Record<string, unknown> = {
  [FAST_BURN]: fixture('fast-burn-receipt.json'),
  [STANDARD_BURN]: fixture('standard-burn-receipt.json'),
  [DELIVERY]: fixture('delivery-receipt.json'),
}
const FAST_MESSAGES = fixture('fast-burn-messages.json')
const STELLAR_MESSAGE = fixture('stellar-burn-messages.json').messages[0]
const EXPIRATION_BLOCK = 6_150_603n

const FEES = fixture('fees.json')
const FAST_ALLOWANCE = fixture('fast-allowance.json')

type Circle = { allowance?: number; fees?: unknown; messages?: { status: number; body?: unknown }; reattest?: number }

function stubChains({
  circle = {},
  usedNonce = 0n,
  blockNumber = 0n,
}: { circle?: Circle; usedNonce?: bigint; blockNumber?: bigint } = {}): Array<string> {
  const { allowance = FAST_ALLOWANCE.allowance, fees = FEES, messages = { status: 200, body: FAST_MESSAGES }, reattest = 200 } = circle
  const asked: Array<string> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.origin === RPC_URL) {
        const requests = JSON.parse(String(init?.body))
        const answer = ({ id, method, params }: { id: number; method: string; params: Array<unknown> }) => {
          asked.push(method)
          const result =
            method === 'eth_getTransactionReceipt'
              ? (RECEIPTS[String(params[0])] ?? null)
              : method === 'eth_blockNumber'
                ? numberToHex(blockNumber)
                : encodeAbiParameters([{ type: 'uint256' }], [usedNonce])
          return { jsonrpc: '2.0', id, result }
        }
        return Response.json(Array.isArray(requests) ? requests.map(answer) : answer(requests))
      }
      asked.push(url.pathname)
      if (url.pathname === '/v2/fastBurn/USDC/allowance') {
        return Response.json({ ...FAST_ALLOWANCE, allowance })
      }
      if (url.pathname === '/v2/burn/USDC/fees/6/27') {
        return Response.json(fees)
      }
      if (url.pathname.startsWith('/v2/reattest/')) {
        return new Response(null, { status: reattest })
      }
      return messages.body === undefined ? new Response(null, { status: messages.status }) : Response.json(messages.body, { status: messages.status })
    }),
  )
  return asked
}

const EXPIRING_MESSAGE = concat([sliceHex(hex(STELLAR_MESSAGE.message), 0, 344), numberToHex(EXPIRATION_BLOCK, { size: 32 })])

function bridge() {
  return baseBridge({ chainId: CHAIN_ID.BASE_TESTNET, client: createPublicClient({ chain: baseSepolia, transport: http(RPC_URL) }) })
}

function burnIn(payload: string) {
  const [calls] = decodeAbiParameters(EXECUTIONS, hex(payload))
  const burn = calls.find(({ target }) => target === TOKEN_MESSENGER)
  if (burn === undefined) throw new Error('No burn in the batch')
  return { calls, burn: decodeFunctionData({ abi: ABI, data: burn.callData }) }
}

const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'

function batchWithBurn(args: {
  mintRecipient?: Hex
  destinationCaller?: Hex
  recipient?: string
  header?: string
  extra?: Array<{ target: Hex; value: bigint; callData: Hex }>
}): Hex {
  const { mintRecipient = FORWARDER, destinationCaller = FORWARDER, recipient = RECIPIENT, header = '00'.repeat(28), extra = [] } = args
  const strkey = Array.from(new TextEncoder().encode(recipient), (byte) => byte.toString(16).padStart(2, '0')).join('')
  const hookData = hex(`0x${header}${recipient.length.toString(16).padStart(8, '0')}${strkey}`)
  const callData = encodeFunctionData({
    abi: ABI,
    functionName: 'depositForBurnWithHook',
    args: [2_000_000n, 27, mintRecipient, USDC, destinationCaller, 500n, 1000, hookData],
  })
  const approval = encodeFunctionData({ abi: ABI, functionName: 'approve', args: [TOKEN_MESSENGER, 2_000_000n] })
  return encodeAbiParameters(EXECUTIONS, [
    [{ target: USDC, value: 0n, callData: approval }, { target: TOKEN_MESSENGER, value: 0n, callData }, ...extra],
  ])
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('quote', () => {
  it('quotes Fast with the fee cap Circle charges, rounded up to the next unit', async () => {
    stubChains()

    expect(await bridge().quote({ destinationChainId: CHAIN_ID.STELLAR_TESTNET, amount: 1_000_001n })).toMatchObject({
      success: true,
      data: { speed: BRIDGE_SPEED.FAST, maxFee: 131n, expectedSeconds: 10 },
    })
  })

  it('reads a fee Circle writes in exponent notation', async () => {
    stubChains({ circle: { fees: [{ finalityThreshold: 1000, minimumFee: 5e-7 }] } })

    expect(await bridge().quote({ destinationChainId: CHAIN_ID.STELLAR_TESTNET, amount: 2_000_000n })).toMatchObject({
      success: true,
      data: { speed: BRIDGE_SPEED.FAST, maxFee: 1n },
    })
  })

  it('quotes Standard at about 26 minutes and no fee when Fast allowance is short of the amount', async () => {
    stubChains({ circle: { allowance: 1.999999 } })

    expect(await bridge().quote({ destinationChainId: CHAIN_ID.STELLAR_TESTNET, amount: 2_000_000n })).toMatchObject({
      success: true,
      data: { speed: BRIDGE_SPEED.STANDARD, maxFee: 0n, expectedSeconds: 26 * 60 },
    })
  })

  it('refuses a destination other than the Stellar chain of the same environment', async () => {
    stubChains()

    expect(await bridge().quote({ destinationChainId: CHAIN_ID.STELLAR_MAINNET, amount: 1n })).toMatchObject({
      success: false,
      error: { code: BRIDGE_REFUSAL.DESTINATION_NOT_SUPPORTED },
    })
  })

  it('refuses when Circle does not answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })))

    expect(await bridge().quote({ destinationChainId: CHAIN_ID.STELLAR_TESTNET, amount: 1n })).toMatchObject({
      success: false,
      error: { code: BRIDGE_REFUSAL.PROVIDER_UNAVAILABLE },
    })
  })
})

describe('send', () => {
  it('batches the allowance and a Fast burn identical to the one that reached Stellar on testnet', async () => {
    stubChains()

    const sent = await bridge().send({ holder: HOLDER, recipient: RECIPIENT, destinationChainId: CHAIN_ID.STELLAR_TESTNET, amount: 2_000_000n, maxFee: 500n })

    if (!sent.success) throw new Error(sent.message)
    const [toSign] = sent.data.toSign
    const { calls } = burnIn(toSign?.payload ?? '0x')
    expect(sent.data.toSign).toHaveLength(1)
    expect(calls.map(({ target }) => target)).toEqual(['0x036CbD53842c5426634e7929541eC2318f3dCF7e', TOKEN_MESSENGER])
    expect(calls[1]?.callData).toBe(readFileSync(join(FIXTURES, 'fast-burn-input.hex'), 'utf8').trim())
  })

  it('burns at Standard finality when Fast allowance is short', async () => {
    stubChains({ circle: { allowance: 1 } })

    const sent = await bridge().send({ holder: HOLDER, recipient: RECIPIENT, destinationChainId: CHAIN_ID.STELLAR_TESTNET, amount: 2_000_000n, maxFee: 500n })

    if (!sent.success) throw new Error(sent.message)
    expect(burnIn(sent.data.toSign[0]?.payload ?? '0x').burn.args[6]).toBe(2000)
  })

  it('burns at Standard finality when the fee cap is below what Fast costs', async () => {
    stubChains()

    const sent = await bridge().send({ holder: HOLDER, recipient: RECIPIENT, destinationChainId: CHAIN_ID.STELLAR_TESTNET, amount: 2_000_000n, maxFee: 259n })

    if (!sent.success) throw new Error(sent.message)
    expect(burnIn(sent.data.toSign[0]?.payload ?? '0x').burn.args[6]).toBe(2000)
  })

  it.each([
    ['a fee cap equal to the amount', 1n, 1n],
    ['no amount', 0n, 0n],
  ])('refuses %s, which the token messenger would revert', async (_, amount, maxFee) => {
    stubChains()

    expect(
      await bridge().send({ holder: HOLDER, recipient: RECIPIENT, destinationChainId: CHAIN_ID.STELLAR_TESTNET, amount, maxFee }),
    ).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.CONTRACT_REFUSED } })
  })

  it('refuses a holder that is not a Base address', async () => {
    stubChains()

    expect(
      await bridge().send({ holder: RECIPIENT, recipient: RECIPIENT, destinationChainId: CHAIN_ID.STELLAR_TESTNET, amount: 2_000_000n, maxFee: 500n }),
    ).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.INVALID_HOLDER } })
  })

  it('refuses a recipient that is not a Stellar address', async () => {
    stubChains()

    expect(
      await bridge().send({ holder: HOLDER, recipient: HOLDER, destinationChainId: CHAIN_ID.STELLAR_TESTNET, amount: 2_000_000n, maxFee: 500n }),
    ).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.INVALID_RECIPIENT } })
  })

  it('refuses a destination other than the Stellar chain of the same environment', async () => {
    stubChains()

    expect(
      await bridge().send({ holder: HOLDER, recipient: RECIPIENT, destinationChainId: CHAIN_ID.BASE_TESTNET, amount: 2_000_000n, maxFee: 500n }),
    ).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.DESTINATION_NOT_SUPPORTED } })
  })
})

describe('authorizeSend', () => {
  const SIGNATURE = `0x${'11'.repeat(65)}`

  async function prepared() {
    stubChains()
    const sent = await bridge().send({ holder: HOLDER, recipient: RECIPIENT, destinationChainId: CHAIN_ID.STELLAR_TESTNET, amount: 2_000_000n, maxFee: 500n })
    if (!sent.success) throw new Error(sent.message)
    return sent.data
  }

  it('returns the batch and its one signature as the one submission', async () => {
    const send = await prepared()

    const authorized = await bridge().authorizeSend({ prepared: send, signatures: [SIGNATURE] })

    if (!authorized.success) throw new Error(authorized.message)
    const [submission] = authorized.data.submissions
    expect(authorized.data.submissions).toHaveLength(1)
    expect(decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], hex(submission ?? '0x'))).toEqual([send.toSign[0]?.payload, SIGNATURE])
  })

  it.each([
    ['no signature', []],
    ['two signatures', [SIGNATURE, SIGNATURE]],
    ['a signature that is not hex', ['signed']],
  ])('refuses %s', async (_, signatures) => {
    expect(await bridge().authorizeSend({ prepared: await prepared(), signatures })).toMatchObject({
      success: false,
      error: { code: BRIDGE_REFUSAL.SIGNATURE_MISMATCH },
    })
  })

  it('refuses a send past its expiry', async () => {
    const send = await prepared()

    expect(await bridge().authorizeSend({ prepared: { ...send, expiresAt: Date.now() - 1 }, signatures: [SIGNATURE] })).toMatchObject({
      success: false,
      error: { code: BRIDGE_REFUSAL.ENTRY_EXPIRED },
    })
  })

  it('refuses a burn that does not go to CctpForwarder', async () => {
    const send = await prepared()
    const payload = batchWithBurn({ mintRecipient: hex(`0x${'00'.repeat(12)}${HOLDER.slice(2)}`) })

    expect(
      await bridge().authorizeSend({ prepared: { ...send, toSign: [{ payload, hash: '0x' }] }, signatures: [SIGNATURE] }),
    ).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.INVALID_RECIPIENT } })
  })

  it('refuses a batch this strategy did not prepare', async () => {
    const send = await prepared()

    expect(
      await bridge().authorizeSend({ prepared: { ...send, toSign: [{ payload: '0x1234', hash: '0x' }] }, signatures: [SIGNATURE] }),
    ).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.UNEXPECTED_AUTHORIZATION } })
  })
})

describe('checkSendIntoStellar', () => {
  it('accepts a burn whose recipient and destination caller are CctpForwarder, forwarding to the holder', () => {
    expect(checkSendIntoStellar({ chainId: CHAIN_ID.BASE_TESTNET, payload: batchWithBurn({}), recipient: RECIPIENT })).toMatchObject({ success: true })
  })

  it.each([
    ['the holder as recipient', { mintRecipient: hex(`0x${'00'.repeat(12)}${HOLDER.slice(2)}`) }],
    ['an open destination caller', { destinationCaller: hex(`0x${'00'.repeat(32)}`) }],
    ['another forwarded account', { recipient: 'GC7CI4BAER3PTFCAG6WRJ7WZI4DOWBN27RZQXDBFHBRRCCXQBSY4ZUHZ' }],
    ['a hook data version the forwarder does not read', { header: `${'00'.repeat(24)}00000001` }],
  ])('refuses a burn with %s', (_, burn) => {
    expect(checkSendIntoStellar({ chainId: CHAIN_ID.BASE_TESTNET, payload: batchWithBurn(burn), recipient: RECIPIENT })).toMatchObject({
      success: false,
      error: { code: BRIDGE_REFUSAL.INVALID_RECIPIENT },
    })
  })

  it('refuses a batch that moves the holder\'s USDC anywhere besides the burn', () => {
    const transfer = encodeFunctionData({ abi: ABI, functionName: 'transfer', args: [HOLDER, 1n] })

    expect(
      checkSendIntoStellar({ chainId: CHAIN_ID.BASE_TESTNET, payload: batchWithBurn({ extra: [{ target: USDC, value: 0n, callData: transfer }] }), recipient: RECIPIENT }),
    ).toMatchObject({ success: false, error: { code: BRIDGE_REFUSAL.UNEXPECTED_AUTHORIZATION } })
  })

  it('refuses a payload that is not a batch of calls', () => {
    expect(checkSendIntoStellar({ chainId: CHAIN_ID.BASE_TESTNET, payload: '0x1234', recipient: RECIPIENT })).toMatchObject({
      success: false,
      error: { code: BRIDGE_REFUSAL.UNEXPECTED_AUTHORIZATION },
    })
  })
})

describe('attestation', () => {
  it('reads the message and attestation Circle issued for a Fast burn', async () => {
    stubChains()

    expect(await bridge().attestation({ chainId: CHAIN_ID.BASE_TESTNET, transactionHash: FAST_BURN })).toEqual({
      success: true,
      data: { status: ATTESTATION_STATUS.READY, message: FAST_MESSAGES.messages[0].message, attestation: FAST_MESSAGES.messages[0].attestation },
      message: expect.any(String),
    })
  })

  it('waits while Circle has not seen the burn', async () => {
    stubChains({ circle: { messages: { status: 404 } } })

    expect(await bridge().attestation({ chainId: CHAIN_ID.BASE_TESTNET, transactionHash: FAST_BURN })).toMatchObject({
      success: true,
      data: { status: ATTESTATION_STATUS.PENDING },
    })
  })

  it('waits while the burn is still gathering confirmations', async () => {
    const [message] = FAST_MESSAGES.messages
    stubChains({ circle: { messages: { status: 200, body: { messages: [{ ...message, status: 'pending_confirmations', message: '0x', attestation: 'PENDING' }] } } } })

    expect(await bridge().attestation({ chainId: CHAIN_ID.BASE_TESTNET, transactionHash: STANDARD_BURN })).toMatchObject({
      success: true,
      data: { status: ATTESTATION_STATUS.PENDING },
    })
  })

  it('refuses when Circle fails', async () => {
    stubChains({ circle: { messages: { status: 500 } } })

    expect(await bridge().attestation({ chainId: CHAIN_ID.BASE_TESTNET, transactionHash: FAST_BURN })).toMatchObject({
      success: false,
      error: { code: BRIDGE_REFUSAL.PROVIDER_UNAVAILABLE },
    })
  })
})

describe('requestAttestationAgain', () => {
  it('asks Circle to attest a Fast burn again', async () => {
    const asked = stubChains()

    expect(await bridge().requestAttestationAgain({ chainId: CHAIN_ID.BASE_TESTNET, transactionHash: FAST_BURN })).toMatchObject({ success: true })
    expect(asked).toEqual(['/v2/messages/6', `/v2/reattest/${FAST_MESSAGES.messages[0].eventNonce}`])
  })

  it('refuses when Circle refuses the request', async () => {
    stubChains({ circle: { reattest: 400 } })

    expect(await bridge().requestAttestationAgain({ chainId: CHAIN_ID.BASE_TESTNET, transactionHash: FAST_BURN })).toMatchObject({
      success: false,
      error: { code: BRIDGE_REFUSAL.PROVIDER_REFUSED },
    })
  })

  it('refuses a burn made on another chain, and asks Circle nothing', async () => {
    const asked = stubChains()

    expect(await bridge().requestAttestationAgain({ chainId: CHAIN_ID.STELLAR_TESTNET, transactionHash: FAST_BURN })).toMatchObject({
      success: false,
      error: { code: BRIDGE_REFUSAL.CHAIN_MISMATCH },
    })
    expect(asked).toEqual([])
  })
})

describe('receive', () => {
  it('prepares receiveMessage on the message transmitter for a burn from Stellar, which never expires, without reading the height', async () => {
    const asked = stubChains()

    const delivery = await bridge().receive({ message: STELLAR_MESSAGE.message, attestation: STELLAR_MESSAGE.attestation })

    if (!delivery.success) throw new Error(delivery.message)
    const [[call]] = decodeAbiParameters(EXECUTIONS, hex(delivery.data.payload))
    expect(call?.target).toBe('0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275')
    expect(decodeFunctionData({ abi: ABI, data: call?.callData ?? '0x' }).args).toEqual([STELLAR_MESSAGE.message, STELLAR_MESSAGE.attestation])
    expect(asked).toEqual(['eth_call'])
  })

  it.each([
    ['the block it expires at', EXPIRATION_BLOCK],
    ['a later block', EXPIRATION_BLOCK + 1n],
  ])('refuses a message as expired once Base has reached %s', async (_, blockNumber) => {
    stubChains({ blockNumber })

    expect(await bridge().receive({ message: EXPIRING_MESSAGE, attestation: STELLAR_MESSAGE.attestation })).toMatchObject({
      success: false,
      error: { code: BRIDGE_REFUSAL.ATTESTATION_EXPIRED },
    })
  })

  it('prepares a message that expires at a later block than Base has reached', async () => {
    stubChains({ blockNumber: EXPIRATION_BLOCK - 1n })

    expect(await bridge().receive({ message: EXPIRING_MESSAGE, attestation: STELLAR_MESSAGE.attestation })).toMatchObject({ success: true })
  })

  it('reports an expired message whose nonce Base already used as already delivered', async () => {
    stubChains({ usedNonce: 1n, blockNumber: EXPIRATION_BLOCK + 1n })

    expect(await bridge().receive({ message: EXPIRING_MESSAGE, attestation: STELLAR_MESSAGE.attestation })).toMatchObject({
      success: false,
      error: { code: BRIDGE_REFUSAL.ALREADY_DELIVERED },
    })
  })

  it('reports a message whose nonce Base already used as already delivered', async () => {
    stubChains({ usedNonce: 1n })

    expect(await bridge().receive({ message: STELLAR_MESSAGE.message, attestation: STELLAR_MESSAGE.attestation })).toMatchObject({
      success: false,
      error: { code: BRIDGE_REFUSAL.ALREADY_DELIVERED },
    })
  })

  it('refuses a message bound for Stellar', async () => {
    stubChains()
    const [message] = FAST_MESSAGES.messages

    expect(await bridge().receive({ message: message.message, attestation: message.attestation })).toMatchObject({
      success: false,
      error: { code: BRIDGE_REFUSAL.CHAIN_MISMATCH },
    })
  })
})

describe('receipts', () => {
  it('reads what a Fast burn sent, which reconciles with what reached Stellar and the fee Circle kept', async () => {
    stubChains()

    const sent = await bridge().sentReceipt({ chainId: CHAIN_ID.BASE_TESTNET, transactionHash: FAST_BURN })

    if (!sent.success) throw new Error(sent.message)
    expect(sent.data.sent).toEqual({ units: 2_000_000n, decimals: 6 })
    expect(reconcile({ sent: sent.data.sent, received: { units: 19_997_400n, decimals: 7 }, fee: { units: 260n, decimals: 6 } })).toMatchObject({ success: true })
  })

  it('reads what a Standard burn sent', async () => {
    stubChains()

    expect(await bridge().sentReceipt({ chainId: CHAIN_ID.BASE_TESTNET, transactionHash: STANDARD_BURN })).toMatchObject({
      success: true,
      data: { sent: { units: 3_123_456n, decimals: 6 } },
    })
  })

  it('reads what a delivery from Stellar minted, which reconciles with what left Stellar', async () => {
    stubChains()

    const received = await bridge().receivedReceipt({ chainId: CHAIN_ID.BASE_TESTNET, transactionHash: DELIVERY })

    if (!received.success) throw new Error(received.message)
    expect(received.data).toEqual({ received: { units: 5_123_456n, decimals: 6 }, fee: { units: 0n, decimals: 6 } })
    expect(reconcile({ sent: { units: 51_234_560n, decimals: 7 }, ...received.data })).toMatchObject({ success: true })
  })

  it('refuses a transaction that holds no delivery', async () => {
    stubChains()

    expect(await bridge().receivedReceipt({ chainId: CHAIN_ID.BASE_TESTNET, transactionHash: FAST_BURN })).toMatchObject({
      success: false,
      error: { code: BRIDGE_REFUSAL.TRANSFER_NOT_FOUND },
    })
  })

  it('refuses a transaction Base does not hold yet', async () => {
    stubChains()

    expect(await bridge().sentReceipt({ chainId: CHAIN_ID.BASE_TESTNET, transactionHash: `0x${'ab'.repeat(32)}` })).toMatchObject({
      success: false,
      error: { code: BRIDGE_REFUSAL.TRANSACTION_NOT_FOUND },
    })
  })
})
