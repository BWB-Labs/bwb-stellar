import { Address, buildAuthorizationEntryPreimage, hash, Networks, SorobanDataBuilder, xdr, type Keypair } from '@stellar/stellar-sdk/base'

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
