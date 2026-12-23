import {
  Address,
  authorizeEntry,
  buildAuthorizationEntryPreimage,
  hash,
  inspectAuthEntry,
  scValToNative,
  StrKey,
  xdr,
} from '@stellar/stellar-sdk/base'
import { Api, type Server } from '@stellar/stellar-sdk/rpc'

import { TOKEN_REFUSAL, type PreparedEntry } from '../chain-call.js'
import { refuse, succeed, type Result, type ResultError } from '../result.js'
import { passphraseOf, STELLAR_NETWORK, StellarChainMismatchError, type StellarChainId, type StellarRpc } from './network.js'
import { fromHex, toHex } from './signing.js'
import { simulateOperation, simulateRead, SorobanSimulationError } from './soroban.js'

/** Source of every simulation: an account nobody holds, since a simulation signs and pays nothing. */
export const SIMULATION_SOURCE = StrKey.encodeEd25519PublicKey(new Uint8Array(32))

/** How long a prepared authorization entry stays valid, in ledgers (about 30 minutes). */
export const ENTRY_LIFETIME_LEDGERS = 360

/** Error codes of a Stellar Asset Contract transfer, under the refusal both the sale and the yield modules name them. */
export const TOKEN_CONTRACT_REFUSALS = {
  10: TOKEN_REFUSAL.INSUFFICIENT_BALANCE,
  11: TOKEN_REFUSAL.BALANCE_FROZEN,
  13: TOKEN_REFUSAL.TRUSTLINE_MISSING,
} as const

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** An authorized call of `method` on `contract`, with no call under it. */
export function contractFn(contract: string, method: string, args: Array<xdr.ScVal>) {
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

/** An entry `holder` signs for `rootInvocation`, built without a simulation, as one asks it. */
export function unsignedEntry(holder: string, rootInvocation: xdr.SorobanAuthorizedInvocation, expirationLedger: number) {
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

export type ContractCall = { contract: string; method: string; args: Array<unknown> }

/** The contract call an authorized invocation covers, with its arguments decoded; undefined for anything else. */
export function contractCallOf(invocation: xdr.SorobanAuthorizedInvocation): ContractCall | undefined {
  const authorized = invocation.function
  if (authorized.type !== 'sorobanAuthorizedFunctionTypeContractFn') return undefined
  const { contractAddress, functionName, args } = authorized.contractFn
  return {
    contract: Address.fromScAddress(contractAddress).toString(),
    method: functionName.toString(),
    args: args.map((arg) => scValToNative(arg)),
  }
}

/** Whether `contract` emitted the event. */
export function emittedBy(event: xdr.ContractEvent, contract: string): boolean {
  return (
    event.contractId !== null &&
    Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(event.contractId)).toString() === contract
  )
}

/**
 * The contract events of a settled transaction's result meta: v4 since protocol 23, v3 before
 * it (where they sit in the Soroban meta, absent from a classic transaction). Undefined when it
 * cannot be read.
 */
export function eventsOf(resultMeta: string): Array<xdr.ContractEvent> | undefined {
  try {
    const meta = xdr.TransactionMeta.fromXDR(resultMeta, 'base64')
    if (meta.type === 'v4') return meta.v4.operations.flatMap(({ events }) => events)
    if (meta.type === 'v3') return meta.v3.sorobanMeta?.events ?? []
    return undefined
  } catch {
    return undefined
  }
}

/** A base64 authorization entry decoded; undefined when it cannot be read. */
export function entryOf(entry: string): xdr.SorobanAuthorizationEntry | undefined {
  try {
    return xdr.SorobanAuthorizationEntry.fromXDR(entry, 'base64')
  } catch {
    return undefined
  }
}

type ContractCallCodes<Code> = {
  CHAIN_MISMATCH: Code
  CHAIN_UNAVAILABLE: Code
  CONTRACT_REFUSED: Code
  UNEXPECTED_AUTHORIZATION: Code
  ENTRY_EXPIRED: Code
  SIGNATURE_MISMATCH: Code
}

/**
 * Refusals and chain calls a contract module shares: `contractRefusals` maps a contract's error
 * number, or an error of the network's own such as `Budget, ExceededLimit`, to the module's refusal
 * code, and `contract` names the contract in the refusal message ("The sale refused the call: ...").
 */
export function contractCalls<Code extends string>({
  chainId,
  rpc,
  contract,
  codes,
  contractRefusals,
}: {
  chainId: StellarChainId
  rpc: StellarRpc
  contract: string
  codes: ContractCallCodes<Code>
  contractRefusals: Record<string, Code>
}) {
  type Refusal = { code: Code }
  const passphrase = passphraseOf(STELLAR_NETWORK[chainId])

  function refused(code: Code, message: string): ResultError<Refusal> {
    return refuse({ code }, message)
  }

  function contractRefusal(simulationError: string): ResultError<Refusal> {
    const [, hostError = ''] = simulationError.match(/^HostError: Error\((\w+, \w+)\)/) ?? []
    const [, contractCode = ''] = simulationError.match(/Error\(Contract, #(\d+)\)/) ?? []
    const code = contractRefusals[hostError] ?? contractRefusals[contractCode]
    return refused(code ?? codes.CONTRACT_REFUSED, `The ${contract} refused the call: ${simulationError}`)
  }

  /** Runs `call` on a server of the client's chain and turns what goes wrong into a refusal. */
  async function onChain<T, Other = never>(
    call: (server: Server) => Promise<Result<T, Refusal | Other>>,
  ): Promise<Result<T, Refusal | Other>> {
    try {
      return await rpc((server, served) =>
        toHex(hash(served)) === chainId
          ? call(server)
          : Promise.resolve(refused(codes.CHAIN_MISMATCH, `The client serves network "${served}", not chain ${chainId}`)),
      )
    } catch (error) {
      if (error instanceof SorobanSimulationError) return contractRefusal(error.message)
      if (error instanceof StellarChainMismatchError) return refused(codes.CHAIN_MISMATCH, error.message)
      return refused(codes.CHAIN_UNAVAILABLE, `The chain did not answer: ${String(error)}`)
    }
  }

  function simulate(server: Server, operation: xdr.Operation) {
    return simulateOperation(server, passphrase, { source: SIMULATION_SOURCE, operation })
  }

  /** The decoded return value of a simulated call; throws `SorobanSimulationError` when it fails. */
  function view(server: Server, operation: xdr.Operation): Promise<unknown> {
    return simulateRead(server, passphrase, { source: SIMULATION_SOURCE, operation })
  }

  type EntryRequest = {
    operation: xdr.Operation
    signer: string
    covers: (entry: xdr.SorobanAuthorizationEntry) => boolean
    unexpected: string
  }

  /**
   * Simulates `operation` and returns the one entry it asks `signer` for, if it is the one
   * `covers` expects, with the ledger the simulation ran at; refuses with `unexpected` otherwise.
   */
  async function requestEntry(
    server: Server,
    { operation, signer, covers, unexpected }: EntryRequest,
  ): Promise<Result<{ entry: xdr.SorobanAuthorizationEntry; latestLedger: number }, Refusal>> {
    const simulation = await simulate(server, operation)
    if (!Api.isSimulationSuccess(simulation)) return contractRefusal(simulation.error)
    const entries = simulation.result?.auth ?? []
    const [entry] = entries
    if (entry === undefined || entries.length !== 1 || inspectAuthEntry(entry).address !== signer || !covers(entry)) {
      return refused(codes.UNEXPECTED_AUTHORIZATION, unexpected)
    }
    return succeed({ entry, latestLedger: simulation.latestLedger }, 'The call asks its signer for one entry')
  }

  /** An entry as its signer receives it: the hash they sign commits to the entry and `expirationLedger`. */
  function signable(entry: xdr.SorobanAuthorizationEntry, expirationLedger: number): PreparedEntry {
    return {
      chainId,
      entry: entry.toXDR('base64'),
      entryHash: toHex(hash(buildAuthorizationEntryPreimage(entry, expirationLedger, passphrase).toXDR())),
      expirationLedger,
    }
  }

  /** Prepares the entry `requestEntry` returns for its signer, valid for `ENTRY_LIFETIME_LEDGERS`. */
  async function prepareEntry(server: Server, request: EntryRequest): Promise<Result<PreparedEntry, Refusal>> {
    const requested = await requestEntry(server, request)
    if (!requested.success) return requested
    const { entry, latestLedger } = requested.data
    return succeed(signable(entry, latestLedger + ENTRY_LIFETIME_LEDGERS), 'Entry prepared for its signer')
  }

  /** Simulates a signed call: refuses an expired entry and the contract's refusal, else returns the invocation to relay. */
  async function settle(
    server: Server,
    operation: xdr.Operation,
    expirationLedger: number,
    message: string,
  ): Promise<Result<{ chainId: StellarChainId; invocation: string }, Refusal>> {
    const simulation = await simulate(server, operation)
    if (simulation.latestLedger >= expirationLedger) {
      return refused(codes.ENTRY_EXPIRED, `The entry expired at ledger ${expirationLedger}`)
    }
    if (!Api.isSimulationSuccess(simulation)) return contractRefusal(simulation.error)
    return succeed({ chainId, invocation: operation.toXDR('base64') }, message)
  }

  /**
   * Attaches `signer`'s signature to a prepared entry and simulates the call again with it. Refuses
   * an entry `signer` would not sign or that `covers` says does not cover the call, before
   * signing; then a signature that is not of the entry, whatever `confirm` refuses on the chain
   * (it runs before the simulation), an expired entry and the contract's refusal.
   */
  async function authorize({
    prepared: { entry, expirationLedger },
    signer,
    signature,
    covers,
    confirm,
    call,
    message,
  }: {
    prepared: PreparedEntry
    signer: string
    signature: string
    covers: (entry: xdr.SorobanAuthorizationEntry) => boolean
    confirm?: (server: Server) => Promise<ResultError<Refusal> | undefined>
    call: (auth: Array<xdr.SorobanAuthorizationEntry>) => xdr.Operation
    message: string
  }): Promise<Result<{ chainId: StellarChainId; invocation: string }, Refusal>> {
    const unsigned = entryOf(entry)
    if (unsigned === undefined || inspectAuthEntry(unsigned).address !== signer || !covers(unsigned)) {
      return refused(codes.UNEXPECTED_AUTHORIZATION, 'The prepared entry does not cover the call')
    }
    let signed: xdr.SorobanAuthorizationEntry
    try {
      signed = await authorizeEntry(
        unsigned,
        async () => ({ signature: fromHex(signature), publicKey: signer }),
        expirationLedger,
        passphrase,
        signer,
      )
    } catch (error) {
      return refused(codes.SIGNATURE_MISMATCH, `The signature is not of the entry: ${String(error)}`)
    }
    const operation = call([signed])
    return onChain(async (server) => {
      const refusal = await confirm?.(server)
      if (refusal !== undefined) return refusal
      return settle(server, operation, expirationLedger, message)
    })
  }

  return { passphrase, refused, contractRefusal, onChain, simulate, view, requestEntry, signable, prepareEntry, settle, authorize }
}

export type ContractCalls<Code extends string> = ReturnType<typeof contractCalls<Code>>
