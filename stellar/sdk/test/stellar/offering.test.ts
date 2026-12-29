import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { NETWORK } from '../../src/stellar/network.js'
import { holdingsDistributorCreation, offerAddresses, offerCreation, type OfferCreation } from '../../src/stellar/offering.js'
import { invokeContractOperation } from '../../src/stellar/soroban.js'
import { callOf } from './support/vault.js'

const OFFER_FACTORY = 'CATUZ53TYYB7GWEDL2ZYDVGUJKXFW6UUATPFLQJTGV5G7F2DOVZRBFEE'
const DEPLOYER = 'GABDEXIHWESSJFO64VR2GUVZ25JDTTNWEMF3EFPC7Z5I5QMVOFQDYENI'
const TOKEN = 'CCFKFIZD34EWM76SV3VTANMDFTDVEADCXJQWHY3BZBK6QL5J23QZY2SP'
const SALE = 'CDSIE55FAXE44KEBK2HL7JVIMDA6344VQAZ3IOU4FCCTEFJWW7FAPDC6'

/** The offering `l8-demo-4` of deployments/testnet.json. */
const CREATED: OfferCreation = {
  offerFactory: OFFER_FACTORY,
  deployer: DEPLOYER,
  offeringId: 'l8-demo-4',
  treasury: 'GCHHQESGCGARAAX3BIHUEHEKHSAFAHBZ3TI5O3L72ONJVTX2UAWJQ62G',
  tokenName: 'BWB L8 Demo',
  tokenSymbol: 'BWBL8',
  offeringURI: 'ipfs://bwb-l8-demo-4',
  totalTokens: '1000',
  pricePerQuota: '100000000',
  coolingOffSeconds: '86400',
  minSuccessPercent: 75,
}

function landedOperation(fixture: string): string {
  const transaction = readFileSync(new URL(`./fixtures/${fixture}`, import.meta.url), 'utf8').trim()
  return invokeContractOperation({ ...callOf({ transaction }), source: DEPLOYER }).toXDR('base64')
}

describe('offerAddresses', () => {
  it('gives the addresses the factory gave the offering on testnet', () => {
    expect(offerAddresses({ ...CREATED, network: NETWORK.TESTNET })).toEqual({ token: TOKEN, sale: SALE })
  })

  it('gives other addresses on another network', () => {
    const { token, sale } = offerAddresses({ ...CREATED, network: NETWORK.MAINNET })

    expect([token, sale]).not.toContain(TOKEN)
    expect([token, sale]).not.toContain(SALE)
  })
})

describe('offerCreation', () => {
  it('makes the call that created the offering on testnet, from the deployer', () => {
    expect(offerCreation(CREATED).toXDR('base64')).toBe(landedOperation('offer-creation-envelope.xdr'))
  })
})

describe('holdingsDistributorCreation', () => {
  const { address, operation } = holdingsDistributorCreation({
    network: NETWORK.TESTNET,
    holdingsDistributorFactory: 'CARVXX3KDBHYQ6SDMCXYUVVK3CYT4HL4G32UZOH5LIJEKNCKFTCWGRJJ',
    deployer: DEPLOYER,
    offeringId: 'l8-demo-4',
    owner: 'GCNVKLDVCW2UIVIOZVDB26E4SH4VP4KPKTQV4QY3WHIBBY4ROCLSJDIZ',
    token: TOKEN,
  })

  it('gives the address the factory gave the distributor on testnet', () => {
    expect(address).toBe('CDOGQTDZDLUCXDM2XD3277XDU7BTA5XXL3D65FJ5BR326R4X6LKJP5CK')
  })

  it('makes the call that created the distributor on testnet, from the deployer', () => {
    expect(operation.toXDR('base64')).toBe(landedOperation('holdings-distributor-creation-envelope.xdr'))
  })
})
