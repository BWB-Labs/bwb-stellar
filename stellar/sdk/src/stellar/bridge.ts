import {
  Address,
  authorizeEntry,
  buildAuthorizationEntryPreimage,
  hash,
  inspectAuthEntry,
  Operation,
  scValToNative,
  StrKey,
  xdr,
} from '@stellar/stellar-sdk/base'
import { Api, type Server } from '@stellar/stellar-sdk/rpc'

import {
  BRIDGE_REFUSAL,
  rescale,
  type Bridge,
  type BridgeRefusal,
  type BridgeRefusalCode,
  type PreparedSend,
  type TokenAmount,
} from '../bridge.js'
import { CCTP_DOMAIN, IRIS_HOST, readAttestation, requestAttestationAgain } from '../cctp.js'
import { CHAIN_ID, type ChainId } from '../chains.js'
import { refuse, succeed, type Result, type ResultError } from '../result.js'
import {
  NETWORK,
  passphraseOf,
  STELLAR_NETWORK,
  StellarChainMismatchError,
  usdcOf,
  type Network,
  type StellarChainId,
  type StellarRpc,
} from './network.js'
import { fromHex, isSignatureOf, toHex } from './signing.js'
import { scv, simulateOperation } from './soroban.js'

const CIRCLE = {
  [NETWORK.TESTNET]: {
    tokenMessengerMinter: 'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP',
    forwarder: 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ',
    iris: IRIS_HOST.SANDBOX,
    base: CHAIN_ID.BASE_TESTNET,
  },
  [NETWORK.MAINNET]: {
    tokenMessengerMinter: 'CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL',
    forwarder: 'CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T',
    iris: IRIS_HOST.PRODUCTION,
    base: CHAIN_ID.BASE_MAINNET,
  },
} as const satisfies Record<Network, object>

const STELLAR_USDC_DECIMALS = 7
const MESSAGE_DECIMALS = 6
const STANDARD_FINALITY = 2000
const ENTRY_LIFETIME_LEDGERS = 360
const SIMULATION_SOURCE = StrKey.encodeEd25519PublicKey(new Uint8Array(32))
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/
const NO_DESTINATION_CALLER = new Uint8Array(32)

const CONTRACT_REFUSALS: Record<string, BridgeRefusalCode> = {
  13: BRIDGE_REFUSAL.TRUSTLINE_MISSING,
  6908: BRIDGE_REFUSAL.ALREADY_DELIVERED,
  7117: BRIDGE_REFUSAL.ATTESTATION_EXPIRED,
}

type Movement = { name: 'transfer'; from: string; to: string; units: bigint } | { name: 'mint'; to: string; units: bigint }

function refused(code: BridgeRefusalCode, message: string): ResultError<BridgeRefusal> {
  return refuse({ code }, message)
}

function contractRefusal(simulationError: string): ResultError<BridgeRefusal> {
  const [, contractCode] = simulationError.match(/Error\(Contract, #(\d+)\)/) ?? []
  const code = contractCode === undefined ? undefined : CONTRACT_REFUSALS[contractCode]
  return refused(code ?? BRIDGE_REFUSAL.CONTRACT_REFUSED, `The contract refused the call: ${simulationError}`)
}

function contractFn(contract: string, method: string, args: Array<xdr.ScVal>) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: Address.fromString(contract).toScAddress(), functionName: method, args }),
    ),
    subInvocations: [],
  })
}

function randomNonce(): bigint {
  return new DataView(crypto.getRandomValues(new Uint8Array(8)).buffer).getBigInt64(0)
}

function unsignedEntry(holder: string, rootInvocation: xdr.SorobanAuthorizedInvocation, expirationLedger: number) {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(holder).toScAddress(),
        nonce: randomNonce(),
        signatureExpirationLedger: expirationLedger,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation,
  })
}

function callOf({ rootInvocation }: xdr.SorobanAuthorizationEntry) {
  const authorized = rootInvocation.function
  if (authorized.type !== 'sorobanAuthorizedFunctionTypeContractFn' || rootInvocation.subInvocations.length > 0) return undefined
  const { contractAddress, functionName, args } = authorized.contractFn
  return { contract: Address.fromScAddress(contractAddress).toString(), method: functionName.toString(), args }
}

function configSettingKey(configSettingId: xdr.ConfigSettingId) {
  return xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId }))
}

async function ledgerClock(server: Server) {
  const [latest, { entries }] = await Promise.all([
    server._getLatestLedger(),
    server.getLedgerEntries(configSettingKey(xdr.ConfigSettingId.configSettingScpTiming)),
  ])
  const timing = entries.flatMap(({ val }) => (val.type === 'configSetting' ? [val.configSetting] : []))[0]
  const closedAt = Number(latest.closeTime) * 1_000
  if (timing?.type !== 'configSettingScpTiming' || !Number.isFinite(closedAt)) return undefined
  return { sequence: latest.sequence, closedAt, ledgerMs: timing.contractScpTiming.ledgerTargetCloseTimeMilliseconds }
}

function eventsOf(resultMetaXdr: string): Array<xdr.ContractEvent> | undefined {
  try {
    const meta = xdr.TransactionMeta.fromXDR(resultMetaXdr, 'base64')
    return meta.type === 'v4' ? meta.v4.operations.flatMap(({ events }) => events) : undefined
  } catch {
    return undefined
  }
}

function movementOf(event: xdr.ContractEvent, token: string): Movement | undefined {
  if (event.contractId === null) return undefined
  if (Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(event.contractId)).toString() !== token) return undefined
  const [name, ...parties] = event.body.v0.topics.map((topic) => scValToNative(topic))
  const data = scValToNative(event.body.v0.data)
  const units = typeof data === 'bigint' ? data : typeof data?.amount === 'bigint' ? data.amount : undefined
  if (units === undefined) return undefined
  if (name === 'transfer' && typeof parties[0] === 'string' && typeof parties[1] === 'string') {
    return { name, from: parties[0], to: parties[1], units }
  }
  if (name === 'mint' && typeof parties[0] === 'string') return { name, to: parties[0], units }
  return undefined
}

function inUsdc(units: bigint): TokenAmount {
  return { units, decimals: STELLAR_USDC_DECIMALS }
}

export function stellarBridge(chainId: StellarChainId, rpc: StellarRpc): Bridge {
  const network = STELLAR_NETWORK[chainId]
  const passphrase = passphraseOf(network)
  const { tokenMessengerMinter, forwarder, iris, base } = CIRCLE[network]
  const usdc = usdcOf(network).contract

  function entryHashOf(entry: xdr.SorobanAuthorizationEntry, expirationLedger: number) {
    return toHex(hash(buildAuthorizationEntryPreimage(entry, expirationLedger, passphrase).toXDR()))
  }

  async function onChain<T>(call: (server: Server) => Promise<Result<T, BridgeRefusal>>): Promise<Result<T, BridgeRefusal>> {
    try {
      return await rpc((server, served) =>
        toHex(hash(served)) === chainId
          ? call(server)
          : Promise.resolve(refused(BRIDGE_REFUSAL.CHAIN_MISMATCH, `The client serves network "${served}", not chain ${chainId}`)),
      )
    } catch (error) {
      if (error instanceof StellarChainMismatchError) return refused(BRIDGE_REFUSAL.CHAIN_MISMATCH, error.message)
      return refused(BRIDGE_REFUSAL.CHAIN_UNAVAILABLE, `The chain did not answer: ${String(error)}`)
    }
  }

  function settledEvents(transactionHash: string) {
    return onChain(async (server): Promise<Result<Array<xdr.ContractEvent>, BridgeRefusal>> => {
      const settled = await server._getTransaction(transactionHash)
      if (settled.status === Api.GetTransactionStatus.NOT_FOUND) {
        return refused(BRIDGE_REFUSAL.TRANSACTION_NOT_FOUND, `${transactionHash} is not on chain ${chainId}`)
      }
      if (settled.status === Api.GetTransactionStatus.FAILED) {
        return refused(BRIDGE_REFUSAL.TRANSACTION_FAILED, `${transactionHash} failed on chain ${chainId}`)
      }
      const events = settled.resultMetaXdr === undefined ? undefined : eventsOf(settled.resultMetaXdr)
      return events === undefined
        ? refused(BRIDGE_REFUSAL.UNEXPECTED_RESPONSE, `${transactionHash} could not be read`)
        : succeed(events, `${transactionHash} read from chain ${chainId}`)
    })
  }

  async function transfers(transactionHash: string) {
    const events = await settledEvents(transactionHash)
    if (!events.success) return events
    return succeed(
      events.data.flatMap((event) => movementOf(event, usdc) ?? []),
      `USDC movements of ${transactionHash}`,
    )
  }

  function onThisChain(source: { chainId: ChainId }): ResultError<BridgeRefusal> | undefined {
    return source.chainId === chainId
      ? undefined
      : refused(BRIDGE_REFUSAL.CHAIN_MISMATCH, `The bridge serves chain ${chainId}, not ${source.chainId}`)
  }

  return {
    send: async ({ holder, recipient, destinationChainId, amount, maxFee }) => {
      if (!StrKey.isValidEd25519PublicKey(holder)) {
        return refused(BRIDGE_REFUSAL.INVALID_HOLDER, `${holder} is not an account address`)
      }
      if (destinationChainId !== base) {
        return refused(BRIDGE_REFUSAL.DESTINATION_NOT_SUPPORTED, `The bridge from ${chainId} reaches only chain ${base}`)
      }
      if (!EVM_ADDRESS.test(recipient)) {
        return refused(BRIDGE_REFUSAL.INVALID_RECIPIENT, `${recipient} is not an account address on chain ${base}`)
      }
      const burnt = rescale(inUsdc(amount), MESSAGE_DECIMALS)
      if (!burnt.success) return burnt
      return onChain(async (server) => {
        const clock = await ledgerClock(server)
        if (clock === undefined) {
          return refused(BRIDGE_REFUSAL.UNEXPECTED_RESPONSE, 'The network did not report its ledger time')
        }
        const expirationLedger = clock.sequence + ENTRY_LIFETIME_LEDGERS
        const entries = [
          contractFn(usdc, 'approve', [
            scv.address(holder),
            scv.address(tokenMessengerMinter),
            scv.i128(amount),
            scv.u32(expirationLedger),
          ]),
          contractFn(tokenMessengerMinter, 'deposit_for_burn', [
            scv.address(holder),
            scv.i128(amount),
            scv.u32(CCTP_DOMAIN.BASE),
            xdr.ScVal.scvBytes(fromHex(recipient.slice(2).padStart(64, '0'))),
            scv.address(usdc),
            xdr.ScVal.scvBytes(NO_DESTINATION_CALLER),
            scv.i128(maxFee),
            scv.u32(STANDARD_FINALITY),
          ]),
        ].map((invocation) => unsignedEntry(holder, invocation, expirationLedger))
        return succeed(
          {
            chainId,
            toSign: entries.map((entry) => ({ payload: entry.toXDR('base64'), hash: entryHashOf(entry, expirationLedger) })),
            expiresAt: clock.closedAt + ENTRY_LIFETIME_LEDGERS * clock.ledgerMs,
          },
          `The allowance and the burn are prepared for ${holder} to sign, until ledger ${expirationLedger}`,
        )
      })
    },

    async authorizeSend({ prepared, signatures }) {
      const mismatch = onThisChain(prepared)
      if (mismatch !== undefined) return mismatch
      const entries = preparedEntries(prepared)
      if (entries === undefined) {
        return refused(BRIDGE_REFUSAL.UNEXPECTED_AUTHORIZATION, `The prepared send is not an allowance to ${tokenMessengerMinter} and a burn`)
      }
      const { holder, expirationLedger, calls } = entries
      if (
        signatures.length !== calls.length ||
        calls.some(({ entry }, index) => !isSignatureOf(holder, entryHashOf(entry, expirationLedger), signatures[index]))
      ) {
        return refused(BRIDGE_REFUSAL.SIGNATURE_MISMATCH, `The signatures are not ${holder}'s over the allowance and the burn`)
      }
      let operations: Array<xdr.Operation>
      try {
        operations = await Promise.all(
          calls.map(async ({ entry, contract, method, args }, index) =>
            Operation.invokeContractFunction({
              contract,
              function: method,
              args,
              auth: [
                await authorizeEntry(
                  entry,
                  async () => ({ signature: fromHex(signatures[index]), publicKey: holder }),
                  expirationLedger,
                  passphrase,
                  holder,
                ),
              ],
            }),
          ),
        )
      } catch (error) {
        return refused(BRIDGE_REFUSAL.SIGNATURE_MISMATCH, `The signatures cannot sign the entries: ${String(error)}`)
      }
      return onChain(async (server) => {
        const simulation = await simulateOperation(server, passphrase, { source: SIMULATION_SOURCE, operation: operations[0] })
        if (simulation.latestLedger >= expirationLedger) {
          return refused(BRIDGE_REFUSAL.ENTRY_EXPIRED, `The entries expired at ledger ${expirationLedger}`)
        }
        if (!Api.isSimulationSuccess(simulation)) return contractRefusal(simulation.error)
        return succeed(
          { chainId, submissions: operations.map((operation) => operation.toXDR('base64')) },
          'The allowance and the burn are signed; submit the burn once the allowance lands',
        )
      })
    },

    async attestation(source) {
      return (
        onThisChain(source) ??
        readAttestation({ host: iris, sourceDomain: CCTP_DOMAIN.STELLAR, transactionHash: source.transactionHash })
      )
    },

    async requestAttestationAgain(source) {
      return (
        onThisChain(source) ??
        requestAttestationAgain({ host: iris, sourceDomain: CCTP_DOMAIN.STELLAR, transactionHash: source.transactionHash })
      )
    },

    receive: ({ message, attestation }) => {
      const operation = Operation.invokeContractFunction({
        contract: forwarder,
        function: 'mint_and_forward',
        args: [xdr.ScVal.scvBytes(fromHex(message)), xdr.ScVal.scvBytes(fromHex(attestation))],
      })
      return onChain(async (server) => {
        const simulation = await simulateOperation(server, passphrase, { source: SIMULATION_SOURCE, operation })
        if (!Api.isSimulationSuccess(simulation)) return contractRefusal(simulation.error)
        return succeed({ chainId, payload: operation.toXDR('base64') }, 'The delivery is prepared for the platform to submit')
      })
    },

    async sentReceipt(source) {
      const mismatch = onThisChain(source)
      if (mismatch !== undefined) return mismatch
      const moved = await transfers(source.transactionHash)
      if (!moved.success) return moved
      const burnt = moved.data.find((movement) => movement.name === 'transfer' && movement.to === tokenMessengerMinter)
      return burnt === undefined
        ? refused(BRIDGE_REFUSAL.TRANSFER_NOT_FOUND, `${source.transactionHash} moved no USDC into ${tokenMessengerMinter}`)
        : succeed({ sent: inUsdc(burnt.units) }, `${burnt.units} left for ${tokenMessengerMinter}`)
    },

    async receivedReceipt(destination) {
      const mismatch = onThisChain(destination)
      if (mismatch !== undefined) return mismatch
      const moved = await transfers(destination.transactionHash)
      if (!moved.success) return moved
      const forwarded = moved.data.find((movement) => movement.name === 'transfer' && movement.from === forwarder)
      if (forwarded === undefined) {
        return refused(BRIDGE_REFUSAL.TRANSFER_NOT_FOUND, `${destination.transactionHash} forwarded no USDC from ${forwarder}`)
      }
      const fee = moved.data
        .filter(({ name, to }) => name === 'mint' && to !== forwarder)
        .reduce((total, { units }) => total + units, 0n)
      return succeed(
        { received: inUsdc(forwarded.units), fee: inUsdc(fee) },
        `${forwarded.units} reached ${forwarded.to} and Circle kept ${fee}`,
      )
    },
  }

  function preparedEntries({ toSign }: PreparedSend) {
    try {
      const calls = toSign.map(({ payload }) => {
        const entry = xdr.SorobanAuthorizationEntry.fromXDR(payload, 'base64')
        const { address, signatureExpirationLedger } = inspectAuthEntry(entry)
        return { entry, address, signatureExpirationLedger, ...callOf(entry) }
      })
      const [allowance, deposit] = calls
      if (
        calls.length !== 2 ||
        allowance?.address == null ||
        allowance.signatureExpirationLedger == null ||
        deposit?.address !== allowance.address ||
        deposit.signatureExpirationLedger !== allowance.signatureExpirationLedger ||
        allowance.contract !== usdc ||
        allowance.method !== 'approve' ||
        deposit.contract !== tokenMessengerMinter ||
        deposit.method !== 'deposit_for_burn' ||
        allowance.args === undefined ||
        deposit.args === undefined ||
        scValToNative(allowance.args[1]) !== tokenMessengerMinter ||
        scValToNative(allowance.args[2]) !== scValToNative(deposit.args[1])
      ) {
        return undefined
      }
      return {
        holder: allowance.address,
        expirationLedger: allowance.signatureExpirationLedger,
        calls: [
          { entry: allowance.entry, contract: allowance.contract, method: allowance.method, args: allowance.args },
          { entry: deposit.entry, contract: deposit.contract, method: deposit.method, args: deposit.args },
        ],
      }
    } catch {
      return undefined
    }
  }
}
