import {
  Address,
  type Asset,
  buildAuthorizationEntryPreimage,
  hash,
  Keypair,
  Networks,
  scValToNative,
  SorobanDataBuilder,
  xdr,
} from '@stellar/stellar-sdk/base'

import { NETWORK, usdcOf } from '../../../src/stellar/network.js'
import { fromHex, toHex } from '../../../src/stellar/signing.js'

export const LATEST_LEDGER = 5_000

/** A contract call as an authorization entry names it. */
export function contractCall(contract: string, method: string, args: Array<xdr.ScVal>) {
  return xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
    new xdr.InvokeContractArgs({ contractAddress: Address.fromString(contract).toScAddress(), functionName: method, args }),
  )
}

/** An unsigned entry for `signer`, authorizing `root` and, under it, each of `subInvocations`. */
export function entryFor(root: xdr.SorobanAuthorizedFunction, subInvocations: Array<xdr.SorobanAuthorizedFunction>, signer: string) {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(signer).toScAddress(),
        nonce: 7n,
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: root,
      subInvocations: subInvocations.map((fn) => new xdr.SorobanAuthorizedInvocation({ function: fn, subInvocations: [] })),
    }),
  })
}

/** `key`'s signature over an entry hash, as a wallet returns it. */
export function signatureOver(key: Keypair, entryHash: string): string {
  return `0x${toHex(key.sign(fromHex(entryHash)))}`
}

/** A successful simulation answer returning `retval` and asking for `auth`. */
export function simulatedWith(
  retval: xdr.ScVal,
  { auth = [], latestLedger = LATEST_LEDGER, resourceFee = '500' }: {
    auth?: Array<xdr.SorobanAuthorizationEntry>
    latestLedger?: number
    resourceFee?: string
  } = {},
) {
  return {
    latestLedger,
    minResourceFee: resourceFee,
    transactionData: new SorobanDataBuilder().setResourceFee(resourceFee).build().toXDR('base64'),
    results: [{ xdr: retval.toXDR('base64'), auth: auth.map((entry) => entry.toXDR('base64')) }],
    events: [],
  }
}

/** `key`'s signature over the hash of `entry` (base64) expiring at `expirationLedger`, on testnet. */
export function signatureOverEntry(key: Keypair, entry: string, expirationLedger: number): string {
  const preimage = buildAuthorizationEntryPreimage(xdr.SorobanAuthorizationEntry.fromXDR(entry, 'base64'), expirationLedger, Networks.TESTNET)
  return signatureOver(key, toHex(hash(preimage.toXDR())))
}

/** A simulation the contract refused with `contractError`. */
export function refusedWith(contractError: number) {
  return { latestLedger: LATEST_LEDGER, error: `HostError: Error(Contract, #${contractError})`, events: [] }
}

/** The contract call an invocation relays, its arguments decoded. */
export function relayedCall(invocation: string) {
  const relayed = xdr.Operation.fromXDR(invocation, 'base64').body
  if (relayed.type !== 'invokeHostFunction') throw new Error('No contract call relayed')
  const call = relayed.invokeHostFunctionOp.hostFunction
  if (call.type !== 'hostFunctionTypeInvokeContract') throw new Error('No contract call relayed')
  return { method: call.invokeContract.functionName.toString(), args: call.invokeContract.args.map((arg) => scValToNative(arg)) }
}

export const TRUSTLINE_LIMIT = 1_000_000_000n
const AUTHORIZED = 1
export const FROZEN = 0
export const FROZEN_KEEPING_OFFERS = 2

export type HeldTrustline = { flags?: number; balance?: bigint; limit?: bigint; buying?: bigint }

/** `account`'s trustline to `asset`, as `getLedgerEntries` answers it. */
export function trustlineEntry(
  account: string,
  { flags = AUTHORIZED, balance = 0n, limit = TRUSTLINE_LIMIT, buying }: HeldTrustline,
  asset: Asset = usdcOf(NETWORK.TESTNET).asset,
) {
  const accountId = Keypair.fromPublicKey(account).xdrPublicKey()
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
