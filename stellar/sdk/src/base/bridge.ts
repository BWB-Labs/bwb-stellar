import { StrKey } from '@stellar/stellar-sdk/base'
import {
  bytesToHex,
  concat,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  isAddress,
  isAddressEqual,
  isHex,
  keccak256,
  numberToHex,
  pad,
  parseAbi,
  parseEventLogs,
  size,
  sliceHex,
  stringToHex,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'

import {
  ATTESTATION_STATUS,
  BRIDGE_REFUSAL,
  type Attestation,
  type Bridge,
  type BridgeRefusal,
  type BridgeRefusalCode,
  type PreparedDelivery,
  type AuthorizedSend,
  type PreparedSend,
  type SettledSide,
  type TokenAmount,
} from '../bridge.js'
import { CHAIN_ID, type ChainId } from '../chains.js'
import { refuse, succeed, type Result, type ResultError } from '../result.js'

export const BRIDGE_SPEED = {
  FAST: 'fast',
  STANDARD: 'standard',
} as const

export type BridgeSpeed = (typeof BRIDGE_SPEED)[keyof typeof BRIDGE_SPEED]

const EXPECTED_SECONDS = {
  [BRIDGE_SPEED.FAST]: 10,
  [BRIDGE_SPEED.STANDARD]: 26 * 60,
} as const satisfies Record<BridgeSpeed, number>

const FINALITY_THRESHOLD = {
  [BRIDGE_SPEED.FAST]: 1000,
  [BRIDGE_SPEED.STANDARD]: 2000,
} as const satisfies Record<BridgeSpeed, number>

const BASE_DOMAIN = 6
const STELLAR_DOMAIN = 27
const USDC_DECIMALS = 6
const BASIS_POINTS = 10_000n
const SEND_LIFETIME_MS = 30 * 60_000
const SIGNATURE = /^0x[0-9a-fA-F]{130}$/

const CCTP = {
  [CHAIN_ID.BASE_TESTNET]: {
    usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    tokenMessenger: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA',
    messageTransmitter: '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275',
    circle: 'https://iris-api-sandbox.circle.com',
    stellar: { chainId: CHAIN_ID.STELLAR_TESTNET, forwarder: 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ' },
  },
  [CHAIN_ID.BASE_MAINNET]: {
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    tokenMessenger: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
    messageTransmitter: '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64',
    circle: 'https://iris-api.circle.com',
    stellar: { chainId: CHAIN_ID.STELLAR_MAINNET, forwarder: 'CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T' },
  },
} as const satisfies Record<
  number,
  {
    usdc: Address
    tokenMessenger: Address
    messageTransmitter: Address
    circle: string
    stellar: { chainId: ChainId; forwarder: string }
  }
>

export type BaseChainId = keyof typeof CCTP

const CCTP_ABI = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)',
  'function receiveMessage(bytes message, bytes attestation) returns (bool)',
  'function usedNonces(bytes32 nonce) view returns (uint256)',
  'event DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee, uint32 indexed minFinalityThreshold, bytes hookData)',
  'event MintAndWithdraw(address indexed mintRecipient, uint256 amount, address indexed mintToken, uint256 feeCollected)',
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

export type BridgeQuote = { speed: BridgeSpeed; maxFee: bigint; expectedSeconds: number }

export type BaseBridge = Bridge & {
  quote(quoting: { destinationChainId: ChainId; amount: bigint }): Promise<Result<BridgeQuote, BridgeRefusal>>
}

function refused(code: BridgeRefusalCode, message: string): ResultError<BridgeRefusal> {
  return refuse({ code }, message)
}

function isStellarAddress(address: string): boolean {
  return StrKey.isValidEd25519PublicKey(address) || StrKey.isValidMed25519PublicKey(address) || StrKey.isValidContract(address)
}

function forwarderOf(chainId: BaseChainId): Hex {
  return bytesToHex(StrKey.decodeContract(CCTP[chainId].stellar.forwarder))
}

function forwardingHookData(recipient: string): Hex {
  const strkey = stringToHex(recipient)
  return concat([pad('0x', { size: 24 }), numberToHex(0, { size: 4 }), numberToHex(size(strkey), { size: 4 }), strkey])
}

function decimalOf(value: unknown): TokenAmount | undefined {
  if (typeof value !== 'number') return undefined
  const [, whole, fraction = ''] = String(value).match(/^(\d+)(?:\.(\d+))?$/) ?? []
  return whole === undefined ? undefined : { units: BigInt(whole + fraction), decimals: fraction.length }
}

function feeAt(amount: bigint, basisPoints: TokenAmount): bigint {
  const divisor = BASIS_POINTS * 10n ** BigInt(basisPoints.decimals)
  return (amount * basisPoints.units + divisor - 1n) / divisor
}

function covers(allowance: TokenAmount, amount: bigint): boolean {
  return allowance.units * 10n ** BigInt(USDC_DECIMALS) >= amount * 10n ** BigInt(allowance.decimals)
}

async function readCircle(url: string): Promise<{ status: number; body: unknown } | undefined> {
  try {
    const response = await fetch(url)
    return { status: response.status, body: response.ok ? await response.json() : undefined }
  } catch {
    return undefined
  }
}

async function fastTerms(chainId: BaseChainId): Promise<Result<{ allowance: TokenAmount; basisPoints: TokenAmount }, BridgeRefusal>> {
  const { circle } = CCTP[chainId]
  const [allowanceRead, feesRead] = await Promise.all([
    readCircle(`${circle}/v2/fastBurn/USDC/allowance`),
    readCircle(`${circle}/v2/burn/USDC/fees/${BASE_DOMAIN}/${STELLAR_DOMAIN}`),
  ])
  const allowanceBody = allowanceRead?.body
  const allowance =
    typeof allowanceBody === 'object' && allowanceBody !== null && 'allowance' in allowanceBody
      ? decimalOf(allowanceBody.allowance)
      : undefined
  const fees = feesRead?.body
  const fast = Array.isArray(fees)
    ? fees.find((fee) => typeof fee === 'object' && fee !== null && fee.finalityThreshold === FINALITY_THRESHOLD.fast)
    : undefined
  const basisPoints = typeof fast === 'object' && fast !== null && 'minimumFee' in fast ? decimalOf(fast.minimumFee) : undefined
  if (allowance === undefined || basisPoints === undefined) {
    return refused(BRIDGE_REFUSAL.PROVIDER_UNAVAILABLE, `Circle did not answer the Fast allowance and fee for ${chainId}`)
  }
  return succeed({ allowance, basisPoints }, `Circle answered the Fast allowance and fee for ${chainId}`)
}

async function quoteOf(chainId: BaseChainId, destinationChainId: ChainId, amount: bigint): Promise<Result<BridgeQuote, BridgeRefusal>> {
  const { stellar } = CCTP[chainId]
  if (destinationChainId !== stellar.chainId) {
    return refused(BRIDGE_REFUSAL.DESTINATION_NOT_SUPPORTED, `${chainId} bridges only to ${stellar.chainId}`)
  }
  const terms = await fastTerms(chainId)
  if (!terms.success) return terms
  const { allowance, basisPoints } = terms.data
  const speed = covers(allowance, amount) ? BRIDGE_SPEED.FAST : BRIDGE_SPEED.STANDARD
  const maxFee = speed === BRIDGE_SPEED.FAST ? feeAt(amount, basisPoints) : 0n
  return succeed({ speed, maxFee, expectedSeconds: EXPECTED_SECONDS[speed] }, `${amount} crosses ${speed} for at most ${maxFee}`)
}

function batchOf(calls: Array<{ target: Address; callData: Hex }>): { payload: Hex; hash: Hex } {
  const payload = encodeAbiParameters(EXECUTIONS, [calls.map(({ target, callData }) => ({ target, value: 0n, callData }))])
  return { payload, hash: keccak256(payload) }
}

function burnOf(chainId: BaseChainId, payload: string) {
  if (!isHex(payload)) return undefined
  try {
    const [calls] = decodeAbiParameters(EXECUTIONS, payload)
    const burns = calls.filter(({ target }) => isAddressEqual(target, CCTP[chainId].tokenMessenger))
    const [burn] = burns
    return burns.length === 1 && burn !== undefined ? decodeFunctionData({ abi: CCTP_ABI, data: burn.callData }) : undefined
  } catch {
    return undefined
  }
}

export function checkSendIntoStellar({
  chainId,
  payload,
  recipient,
}: {
  chainId: BaseChainId
  payload: string
  recipient: string
}): Result<{ payload: string }, BridgeRefusal> {
  const burn = burnOf(chainId, payload)
  if (burn === undefined) {
    return refused(BRIDGE_REFUSAL.UNEXPECTED_AUTHORIZATION, 'The batch does not hold exactly one call to the token messenger')
  }
  const { functionName, args } = burn
  if (functionName !== 'depositForBurnWithHook') {
    return refused(BRIDGE_REFUSAL.UNEXPECTED_AUTHORIZATION, `The token messenger call is ${functionName}, not a burn with forwarding hook data`)
  }
  const forwarder = forwarderOf(chainId)
  const [, destinationDomain, mintRecipient, , destinationCaller, , , hookData] = args
  if (
    destinationDomain !== STELLAR_DOMAIN ||
    mintRecipient !== forwarder ||
    destinationCaller !== forwarder ||
    hookData !== forwardingHookData(recipient)
  ) {
    return refused(
      BRIDGE_REFUSAL.INVALID_RECIPIENT,
      `The burn must go to domain ${STELLAR_DOMAIN} with CctpForwarder as recipient and destination caller, forwarding to ${recipient}`,
    )
  }
  return succeed({ payload }, `The burn forwards to ${recipient} through CctpForwarder`)
}

function messageNonce(message: string): { destinationDomain: number; nonce: Hex } | undefined {
  if (!isHex(message) || size(message) < 44) return undefined
  return { destinationDomain: Number(sliceHex(message, 8, 12)), nonce: sliceHex(message, 12, 44) }
}

export type BaseClient = Pick<PublicClient, 'readContract' | 'getTransactionReceipt'>

export function baseBridge({ chainId, client }: { chainId: BaseChainId; client: BaseClient }): BaseBridge {
  const { usdc, tokenMessenger, messageTransmitter, circle } = CCTP[chainId]

  function elsewhere(source: SettledSide) {
    return refused(BRIDGE_REFUSAL.CHAIN_MISMATCH, `This strategy reads ${chainId}, not ${source.chainId}`)
  }

  async function receiptOf(source: SettledSide) {
    if (source.chainId !== chainId) {
      return elsewhere(source)
    }
    if (!isHex(source.transactionHash)) {
      return refused(BRIDGE_REFUSAL.TRANSACTION_NOT_FOUND, `${source.transactionHash} is not a Base transaction hash`)
    }
    try {
      const receipt = await client.getTransactionReceipt({ hash: source.transactionHash })
      if (receipt.status !== 'success') {
        return refused(BRIDGE_REFUSAL.TRANSACTION_FAILED, `${source.transactionHash} reverted`)
      }
      const logs = parseEventLogs({ abi: CCTP_ABI, logs: receipt.logs }).filter(({ address }) => isAddressEqual(address, tokenMessenger))
      return succeed(logs, `${source.transactionHash} settled`)
    } catch (error) {
      if (error instanceof TransactionReceiptNotFoundError) {
        return refused(BRIDGE_REFUSAL.TRANSACTION_NOT_FOUND, `${source.transactionHash} is not on ${chainId} yet`)
      }
      return refused(BRIDGE_REFUSAL.CHAIN_UNAVAILABLE, `${chainId} did not answer for ${source.transactionHash}`)
    }
  }

  return {
    async quote({ destinationChainId, amount }) {
      return quoteOf(chainId, destinationChainId, amount)
    },

    async send({ holder, recipient, destinationChainId, amount, maxFee }): Promise<Result<PreparedSend, BridgeRefusal>> {
      if (!isAddress(holder)) {
        return refused(BRIDGE_REFUSAL.INVALID_HOLDER, `${holder} is not a Base address`)
      }
      if (!isStellarAddress(recipient)) {
        return refused(BRIDGE_REFUSAL.INVALID_RECIPIENT, `${recipient} is not a Stellar address`)
      }
      const quote = await quoteOf(chainId, destinationChainId, amount)
      if (!quote.success) return quote
      const speed = quote.data.speed === BRIDGE_SPEED.FAST && maxFee >= quote.data.maxFee ? BRIDGE_SPEED.FAST : BRIDGE_SPEED.STANDARD
      const forwarder = forwarderOf(chainId)
      const batch = batchOf([
        { target: usdc, callData: encodeFunctionData({ abi: CCTP_ABI, functionName: 'approve', args: [tokenMessenger, amount] }) },
        {
          target: tokenMessenger,
          callData: encodeFunctionData({
            abi: CCTP_ABI,
            functionName: 'depositForBurnWithHook',
            args: [amount, STELLAR_DOMAIN, forwarder, usdc, forwarder, maxFee, FINALITY_THRESHOLD[speed], forwardingHookData(recipient)],
          }),
        },
      ])
      return succeed(
        { chainId, toSign: [batch], expiresAt: Date.now() + SEND_LIFETIME_MS },
        `${amount} burns ${speed} on ${chainId} towards ${recipient}`,
      )
    },

    async authorizeSend({ prepared, signatures }): Promise<Result<AuthorizedSend, BridgeRefusal>> {
      const [batch, ...others] = prepared.toSign
      if (prepared.chainId !== chainId || batch === undefined || others.length > 0 || burnOf(chainId, batch.payload) === undefined) {
        return refused(BRIDGE_REFUSAL.UNEXPECTED_AUTHORIZATION, `The prepared send is not one burn batch on ${chainId}`)
      }
      const [signature, ...extra] = signatures
      if (signature === undefined || extra.length > 0 || !SIGNATURE.test(signature)) {
        return refused(BRIDGE_REFUSAL.SIGNATURE_MISMATCH, 'A send from Base takes one signature, over its user operation')
      }
      if (Date.now() >= prepared.expiresAt) {
        return refused(BRIDGE_REFUSAL.ENTRY_EXPIRED, 'The send expired; prepare it again')
      }
      return succeed({ chainId, submissions: [batch.payload] }, `The batch on ${chainId} is ready for its user operation`)
    },

    async attestation(source): Promise<Result<Attestation, BridgeRefusal>> {
      if (source.chainId !== chainId) {
        return elsewhere(source)
      }
      const read = await readCircle(`${circle}/v2/messages/${BASE_DOMAIN}?transactionHash=${source.transactionHash}`)
      if (read?.status === 404) {
        return succeed({ status: ATTESTATION_STATUS.PENDING }, `Circle has not seen ${source.transactionHash} yet`)
      }
      const body = read?.body
      const messages = typeof body === 'object' && body !== null && 'messages' in body ? body.messages : undefined
      if (!Array.isArray(messages)) {
        return refused(BRIDGE_REFUSAL.PROVIDER_UNAVAILABLE, `Circle did not answer for ${source.transactionHash}`)
      }
      if (messages.length !== 1) {
        return refused(BRIDGE_REFUSAL.UNEXPECTED_RESPONSE, `${source.transactionHash} holds ${messages.length} messages, not one`)
      }
      const [{ status, message, attestation }] = messages
      // shortcut: never reports an expired Fast attestation, since its expiration is a Stellar ledger; read it on the Stellar side once a delivery is refused as expired
      if (status !== 'complete' || !isHex(message) || message === '0x' || !isHex(attestation)) {
        return succeed({ status: ATTESTATION_STATUS.PENDING }, `Circle is still attesting ${source.transactionHash}`)
      }
      return succeed({ status: ATTESTATION_STATUS.READY, message, attestation }, `Circle attested ${source.transactionHash}`)
    },

    async receive({ message, attestation }): Promise<Result<PreparedDelivery, BridgeRefusal>> {
      const header = messageNonce(message)
      if (header === undefined || !isHex(message) || !isHex(attestation)) {
        return refused(BRIDGE_REFUSAL.UNEXPECTED_RESPONSE, 'The message or the attestation is not a CCTP message')
      }
      if (header.destinationDomain !== BASE_DOMAIN) {
        return refused(BRIDGE_REFUSAL.CHAIN_MISMATCH, `The message goes to domain ${header.destinationDomain}, not Base`)
      }
      let used: bigint
      try {
        used = await client.readContract({ address: messageTransmitter, abi: CCTP_ABI, functionName: 'usedNonces', args: [header.nonce] })
      } catch {
        return refused(BRIDGE_REFUSAL.CHAIN_UNAVAILABLE, `${chainId} did not answer whether ${header.nonce} was used`)
      }
      if (used !== 0n) {
        return refused(BRIDGE_REFUSAL.ALREADY_DELIVERED, `Nonce ${header.nonce} was already used on ${chainId}`)
      }
      const { payload } = batchOf([
        { target: messageTransmitter, callData: encodeFunctionData({ abi: CCTP_ABI, functionName: 'receiveMessage', args: [message, attestation] }) },
      ])
      return succeed({ chainId, payload }, `Delivery of nonce ${header.nonce} on ${chainId}`)
    },

    async sentReceipt(source) {
      const logs = await receiptOf(source)
      if (!logs.success) return logs
      const burns = logs.data.filter((log) => log.eventName === 'DepositForBurn')
      const [burn] = burns
      if (burns.length !== 1 || burn?.eventName !== 'DepositForBurn') {
        return refused(BRIDGE_REFUSAL.TRANSFER_NOT_FOUND, `${source.transactionHash} holds ${burns.length} burns, not one`)
      }
      return succeed({ sent: { units: burn.args.amount, decimals: USDC_DECIMALS } }, `${burn.args.amount} left ${chainId}`)
    },

    async receivedReceipt(destination) {
      const logs = await receiptOf(destination)
      if (!logs.success) return logs
      const mints = logs.data.filter((log) => log.eventName === 'MintAndWithdraw')
      const [mint] = mints
      if (mints.length !== 1 || mint?.eventName !== 'MintAndWithdraw') {
        return refused(BRIDGE_REFUSAL.TRANSFER_NOT_FOUND, `${destination.transactionHash} holds ${mints.length} deliveries, not one`)
      }
      const { amount, feeCollected } = mint.args
      return succeed(
        { received: { units: amount, decimals: USDC_DECIMALS }, fee: { units: feeCollected, decimals: USDC_DECIMALS } },
        `${amount} arrived on ${chainId} and Circle kept ${feeCollected}`,
      )
    },
  }
}
