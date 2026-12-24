import { readdirSync, readFileSync } from 'node:fs'

import { FeeBumpTransaction, Networks, scValToNative, TransactionBuilder, xdr } from '@stellar/stellar-sdk/base'
import { describe, expect, it } from 'vitest'

type Saved = { transaction: string; feeBump?: string; envelope: string; events?: Array<string> }

const SCF = new URL('../../../docs/scf/', import.meta.url)

const read = (file: string) => readFileSync(new URL(file, SCF), 'utf8')

const { names, transactions }: { names: Array<string>; transactions: Array<Saved> } = JSON.parse(read('evidence/d4/stellar-transactions.json'))

const ADDRESS = /^[GC][A-Z2-7]{55}$/
const ASSET = /^[A-Za-z0-9]{1,12}:G[A-Z2-7]{55}$/
const WORD_SIZE = 32
/** An empty value, a signature and Circle's two signatures: nothing in them is written by anyone. */
const SIGNATURE_SIZES = [0, 64, 130]
/** Circle's message and its body, up to the hook data; the hook data is a 32-byte header and one address. */
const MESSAGE_SIZES = [376, 228]
const HOOK_HEADER = 32
const ADDRESS_SIZE = 56

/** The text a byte value carries, or a complaint about bytes of a shape the platform never sends. */
function textsOfBytes(bytes: Uint8Array): Array<string> {
  const text = Buffer.from(bytes).toString('latin1')
  if (bytes.length === WORD_SIZE) return text.match(/[ -~]{6,}/g) ?? []
  if ([...SIGNATURE_SIZES, ...MESSAGE_SIZES].includes(bytes.length)) return []
  const hookAt = MESSAGE_SIZES.find((size) => bytes.length === size + HOOK_HEADER + ADDRESS_SIZE)
  return [hookAt === undefined ? `${bytes.length} unexpected bytes` : text.slice(hookAt + HOOK_HEADER)]
}

function textsOf(value: unknown): Array<string> {
  if (typeof value === 'string') return [value]
  if (value instanceof Uint8Array) return textsOfBytes(value)
  if (Array.isArray(value)) return value.flatMap(textsOf)
  return typeof value === 'object' && value !== null ? Object.entries(value).flat().flatMap(textsOf) : []
}

const textsOfValues = (values: Array<xdr.ScVal>) => values.flatMap((value) => textsOf(scValToNative(value)))

function textsOfCall(call: xdr.InvokeContractArgs): Array<string> {
  return [call.functionName.toString(), ...textsOfValues(call.args)]
}

function textsOfInvocation(invocation: xdr.SorobanAuthorizedInvocation): Array<string> {
  const { function: called, subInvocations } = invocation
  if (called.type !== 'sorobanAuthorizedFunctionTypeContractFn') return [called.type]
  return [...textsOfCall(called.contractFn), ...subInvocations.flatMap(textsOfInvocation)]
}

function innerOf({ envelope }: Saved) {
  const transaction = TransactionBuilder.fromXDR(envelope, Networks.TESTNET)
  return transaction instanceof FeeBumpTransaction ? transaction.innerTransaction : transaction
}

function textsOfTransaction(saved: Saved): Array<string> {
  const called = innerOf(saved).operations.flatMap((operation) => {
    if (operation.type !== 'invokeHostFunction' || operation.func.type !== 'hostFunctionTypeInvokeContract') return [operation.type]
    const signed = (operation.auth ?? []).flatMap(({ credentials, rootInvocation }) => [
      ...textsOfInvocation(rootInvocation),
      ...(credentials.type === 'sorobanCredentialsAddressV2' ? textsOfValues([credentials.addressV2.signature]) : []),
      ...(credentials.type === 'sorobanCredentialsAddress' ? textsOfValues([credentials.address.signature]) : []),
    ])
    return [...textsOfCall(operation.func.invokeContract), ...signed]
  })
  const emitted = (saved.events ?? []).flatMap((event) => {
    const { body } = xdr.ContractEvent.fromXDR(event, 'base64')
    return textsOfValues([...body.v0.topics, body.v0.data])
  })
  return [...called, ...emitted]
}

const hex = (hash: Uint8Array) => Buffer.from(hash).toString('hex')

describe('the Stellar transactions the evidence publishes', () => {
  it('are all saved', () => {
    const pages = readdirSync(SCF).filter((file) => file.startsWith('tranche-2-'))
    const cited = pages.flatMap((page) => [...read(page).matchAll(/stellar\.expert\/explorer\/testnet\/tx\/([0-9a-f]{64})/g)].map(([, hash]) => hash))
    const exported = ['evidence/d3/offerings.json', 'evidence/d4/brl-operations.json', 'evidence/d5/transfers.json', 'evidence/d6/vault.csv'].flatMap((file) =>
      [...read(file).matchAll(/(?<![0-9a-zA-Z])[0-9a-f]{64}(?![0-9a-f])/g)].map(([hash]) => hash),
    )
    const saved = new Set(transactions.flatMap(({ transaction, feeBump }) => [transaction, feeBump]))

    expect([...cited, ...exported].filter((hash) => !saved.has(hash))).toEqual([])
  })

  it('are the ones the network signed: each envelope hashes to its transaction', () => {
    for (const saved of transactions) {
      expect(hex(innerOf(saved).hash())).toBe(saved.transaction)
      if (saved.feeBump) expect(hex(TransactionBuilder.fromXDR(saved.envelope, Networks.TESTNET).hash())).toBe(saved.feeBump)
    }
  })

  it('carry no memo', () => {
    expect(transactions.filter((saved) => innerOf(saved).memo.type !== 'none')).toEqual([])
  })

  it('carry no text but addresses, assets and the listed names, in their calls, authorizations and events', () => {
    const words = new Set(transactions.flatMap(textsOfTransaction).filter((text) => !ADDRESS.test(text) && !ASSET.test(text)))

    expect([...words].sort()).toEqual(names)
  })
})
