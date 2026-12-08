import { Address, hash, scValToNative, StrKey, xdr } from '@stellar/stellar-sdk/base'
import type { Server } from '@stellar/stellar-sdk/rpc'

import { refuse, type Result, type ResultError } from '../result.js'
import { StellarChainMismatchError, type StellarChainId, type StellarRpc } from './network.js'
import { toHex } from './signing.js'
import { SorobanSimulationError } from './soroban.js'

/** Source of every simulation: an account nobody holds, since a simulation signs and pays nothing. */
export const SIMULATION_SOURCE = StrKey.encodeEd25519PublicKey(new Uint8Array(32))

/** How long a prepared authorization entry stays valid, in ledgers (about 30 minutes). */
export const ENTRY_LIFETIME_LEDGERS = 360

/** Error codes of a Stellar Asset Contract transfer, under the refusal both the sale and the yield modules name them. */
export const TOKEN_CONTRACT_REFUSALS = {
  10: 'insufficientBalance',
  11: 'balanceFrozen',
  13: 'trustlineMissing',
} as const

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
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

/** Thrown inside a chain call to return a refusal from it. */
export class Refused<E> extends Error {
  constructor(readonly refusal: ResultError<E>) {
    super(refusal.message)
  }
}

type ChainRefusalCodes<Code> = { CHAIN_MISMATCH: Code; CHAIN_UNAVAILABLE: Code; CONTRACT_REFUSED: Code }

/**
 * Refusals and the chain-call wrapper a contract module shares: `contractRefusals` maps a
 * contract's error number to the module's refusal code, and `contract` names the contract in
 * the refusal message ("The sale refused the call: ...").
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
  codes: ChainRefusalCodes<Code>
  contractRefusals: Record<string, Code>
}) {
  type Refusal = { code: Code }

  function refused(code: Code, message: string): ResultError<Refusal> {
    return refuse({ code }, message)
  }

  function contractRefusal(simulationError: string): ResultError<Refusal> {
    const [, contractCode] = simulationError.match(/Error\(Contract, #(\d+)\)/) ?? []
    const code = contractCode === undefined ? undefined : contractRefusals[contractCode]
    return refused(code ?? codes.CONTRACT_REFUSED, `The ${contract} refused the call: ${simulationError}`)
  }

  /** Runs `call` on a server of the client's chain and turns what goes wrong into a refusal. */
  async function onChain<T>(call: (server: Server) => Promise<Result<T, Refusal>>): Promise<Result<T, Refusal>> {
    try {
      return await rpc((server, served) =>
        toHex(hash(served)) === chainId
          ? call(server)
          : Promise.resolve(refused(codes.CHAIN_MISMATCH, `The client serves network "${served}", not chain ${chainId}`)),
      )
    } catch (error) {
      if (error instanceof Refused) return error.refusal as ResultError<Refusal>
      if (error instanceof SorobanSimulationError) return contractRefusal(error.message)
      if (error instanceof StellarChainMismatchError) return refused(codes.CHAIN_MISMATCH, error.message)
      return refused(codes.CHAIN_UNAVAILABLE, `The chain did not answer: ${String(error)}`)
    }
  }

  return { refused, contractRefusal, onChain }
}
