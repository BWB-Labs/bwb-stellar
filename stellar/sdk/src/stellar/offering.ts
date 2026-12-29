import { hash, xdr } from '@stellar/stellar-sdk/base'

import { networkIdOf, type Network } from './network.js'
import { contractAddressOf, contractSalt, invokeContractOperation, scv } from './soroban.js'

export type OfferCreation = {
  offerFactory: string
  offeringId: string
  deployer: string
  treasury: string
  tokenName: string
  tokenSymbol: string
  offeringURI: string
  totalTokens: string
  pricePerQuota: string
  coolingOffSeconds: string
  minSuccessPercent: number
}

export type HoldingsDistributorCreation = {
  network: Network
  holdingsDistributorFactory: string
  offeringId: string
  deployer: string
  owner: string
  token: string
}

function offerSalt(offeringId: string): Uint8Array {
  return contractSalt(`bwb:${offeringId}:offer`)
}

/** The addresses the offer factory gives an offering's token and sale, whether or not they were created. */
export function offerAddresses({
  network,
  offerFactory,
  offeringId,
}: {
  network: Network
  offerFactory: string
  offeringId: string
}): { token: string; sale: string } {
  const addressOf = (contract: 'token' | 'sale') =>
    contractAddressOf({
      deployer: offerFactory,
      salt: hash(Uint8Array.from([...offerSalt(offeringId), ...new TextEncoder().encode(contract)])),
      networkId: networkIdOf(network),
    })
  return { token: addressOf('token'), sale: addressOf('sale') }
}

/**
 * The call that creates an offering's token and sale, with the sale active. The payment asset, the
 * allowlist, the code and the platform's address come from what the factory stores.
 */
export function offerCreation(creation: OfferCreation): xdr.Operation {
  return invokeContractOperation({
    contract: creation.offerFactory,
    method: 'create_offer',
    args: [
      xdr.ScVal.scvBytes(offerSalt(creation.offeringId)),
      scv.address(creation.treasury),
      scv.struct({
        name: scv.string(creation.tokenName),
        symbol: scv.string(creation.tokenSymbol),
        offer_uri: scv.string(creation.offeringURI),
      }),
      scv.i128(BigInt(creation.totalTokens)),
      scv.struct({
        price: scv.i128(BigInt(creation.pricePerQuota)),
        cooling_off_secs: scv.u64(BigInt(creation.coolingOffSeconds)),
        min_success_percent: scv.u32(creation.minSuccessPercent),
      }),
      scv.address(creation.deployer),
    ],
    source: creation.deployer,
  })
}

/** The call that creates an offering's holdings distributor, and the address its factory gives it. */
export function holdingsDistributorCreation({
  network,
  holdingsDistributorFactory,
  offeringId,
  deployer,
  owner,
  token,
}: HoldingsDistributorCreation): { address: string; operation: xdr.Operation } {
  const salt = contractSalt(`bwb:${offeringId}:holdings_distributor`)
  return {
    address: contractAddressOf({ deployer: holdingsDistributorFactory, salt, networkId: networkIdOf(network) }),
    operation: invokeContractOperation({
      contract: holdingsDistributorFactory,
      method: 'create',
      args: [xdr.ScVal.scvBytes(salt), scv.address(owner), scv.address(token), scv.address(deployer)],
      source: deployer,
    }),
  }
}
