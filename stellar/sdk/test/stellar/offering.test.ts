import { Keypair, Operation, scValToNative, StrKey } from '@stellar/stellar-sdk/base'
import { describe, expect, it } from 'vitest'

import { NETWORK } from '../../src/stellar/network.js'
import {
  DEPLOYMENT_STEP,
  DEPLOYMENT_STEPS,
  deploymentDigest,
  deploymentOperation,
  holdingsDistributorDeployment,
  offeringTerms,
  type HoldingsDistributorTerms,
  type OfferingRequest,
} from '../../src/stellar/offering.js'
import { toHex } from '../../src/stellar/signing.js'

const PLATFORM = {
  network: NETWORK.TESTNET,
  platform: Keypair.random().publicKey(),
  platformAdmin: Keypair.random().publicKey(),
  paymentAsset: 'CCW4PRV5CXNVX3NBPXL5GJ4AEGRNCGQAE3TYBXXK3E6E3HPR3DTXNJGY',
  allowlist: 'CAVI4RROECISQXR4BR3O2BYH6NJFE7WI6NU6UTTHZKX3VCR6J6PWEDRQ',
  tokenWasmHash: 'a209117501d643638a1b434b38a5d8bb203394bdb98daa8678e82b6e231cadd0',
  saleWasmHash: '49edfc275630882ce01e9a190a84f0f833ad3e48183ddd17ea2487463b0af6bd',
}

const REQUEST: OfferingRequest = {
  offeringId: 'offering-1',
  treasury: Keypair.random().publicKey(),
  tokenName: 'Edifício Aurora',
  tokenSymbol: 'AURORA',
  offeringURI: 'https://bwb.example/offerings/offering-1',
  totalTokens: '1000',
  pricePerQuota: '250000000',
  coolingOffSeconds: '432000',
}

describe('offeringTerms', () => {
  it('derives the same token and sale addresses for the same offering, deployer and network', () => {
    const terms = offeringTerms(REQUEST, PLATFORM)

    expect(offeringTerms(REQUEST, PLATFORM)).toEqual(terms)
    expect(terms.token).toMatch(/^C[A-Z2-7]{55}$/)
    expect(terms.sale).not.toBe(terms.token)
  })

  it('derives other addresses on another network', () => {
    expect(offeringTerms(REQUEST, { ...PLATFORM, network: NETWORK.MAINNET }).token).not.toBe(offeringTerms(REQUEST, PLATFORM).token)
  })
})

describe('deploymentDigest', () => {
  it('changes when any term the officers sign changes', () => {
    const terms = offeringTerms(REQUEST, PLATFORM)
    const digest = deploymentDigest(NETWORK.TESTNET, terms)

    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    expect(deploymentDigest(NETWORK.TESTNET, { ...terms, totalTokens: '1001' })).not.toBe(digest)
    expect(deploymentDigest(NETWORK.TESTNET, { ...terms, pricePerQuota: '250000001' })).not.toBe(digest)
    expect(deploymentDigest(NETWORK.TESTNET, { ...terms, treasury: Keypair.random().publicKey() })).not.toBe(digest)
    expect(deploymentDigest(NETWORK.MAINNET, terms)).not.toBe(digest)
  })
})

describe('deploymentOperation', () => {
  it('deploys the token and the sale from the platform key, grants the sale its allowlist role, then activates it', () => {
    const terms = offeringTerms(REQUEST, PLATFORM)

    const operations = DEPLOYMENT_STEPS.map((step) => Operation.fromXDRObject(deploymentOperation(step, terms)))

    expect(operations.map(({ type, source }) => [type, source])).toEqual(DEPLOYMENT_STEPS.map(() => ['invokeHostFunction', PLATFORM.platform]))
    expect(Buffer.from(deploymentOperation(DEPLOYMENT_STEP.GRANT, terms).toXDR()).includes('grant_role')).toBe(true)
    expect(Buffer.from(deploymentOperation(DEPLOYMENT_STEP.ACTIVATION, terms).toXDR()).includes('activate')).toBe(true)
  })
})

describe('holdingsDistributorDeployment', () => {
  const DEPLOYED: HoldingsDistributorTerms = {
    network: NETWORK.TESTNET,
    deployer: 'GABDEXIHWESSJFO64VR2GUVZ25JDTTNWEMF3EFPC7Z5I5QMVOFQDYENI',
    salt: '0b76561bdb64a55e87937656ea5dd4af850e47353fada0f1b5d3c1cdc868c9f5',
    wasmHash: '897653d7d35a343a118f1804ef05402d16866b49ebe944497bc95b27c05f20b0',
    owner: 'GCNVKLDVCW2UIVIOZVDB26E4SH4VP4KPKTQV4QY3WHIBBY4ROCLSJDIZ',
    pauser: 'GAOX52N3TDQ3SUAXJ6O4GL55JUOR5HNT5V4KQOVEBJB7FWLKCFS67EC2',
    upgrader: Keypair.random().publicKey(),
    token: 'CACNDXN74YKAIIGATVUZCSZHAKKWA5MARPX7FV4IEIDPGYIN6XLSZZWT',
    paymentAsset: 'CCW4PRV5CXNVX3NBPXL5GJ4AEGRNCGQAE3TYBXXK3E6E3HPR3DTXNJGY',
  }

  it('gives the address testnet gave a distributor created by the same deployer and salt', () => {
    expect(holdingsDistributorDeployment(DEPLOYED).address).toBe('CCJ5MOSXNJUXANFVQS7JKYC7UCMNUDLZ7EOAPXKOU2CXQGDZV365EYGG')
  })

  it('creates the contract from the deployer, with its powers and its two contracts', () => {
    const { body, sourceAccount } = holdingsDistributorDeployment(DEPLOYED).operation

    if (body.type !== 'invokeHostFunction' || body.invokeHostFunctionOp.hostFunction.type !== 'hostFunctionTypeCreateContractV2') {
      throw new Error('No contract created')
    }
    const { contractIdPreimage, executable, constructorArgs } = body.invokeHostFunctionOp.hostFunction.createContractV2
    if (contractIdPreimage.type !== 'contractIdPreimageFromAddress' || executable.type !== 'contractExecutableWasm') {
      throw new Error('Not created from an address and a WASM')
    }
    expect(sourceAccount?.type === 'keyTypeEd25519' && StrKey.encodeEd25519PublicKey(sourceAccount.ed25519.value)).toBe(DEPLOYED.deployer)
    expect(toHex(contractIdPreimage.fromAddress.salt.value)).toBe(DEPLOYED.salt)
    expect(toHex(executable.wasmHash.value)).toBe(DEPLOYED.wasmHash)
    expect(constructorArgs.map((arg) => scValToNative(arg))).toEqual([
      { owner: DEPLOYED.owner, pauser: DEPLOYED.pauser, upgrader: DEPLOYED.upgrader },
      { token: DEPLOYED.token, payment_asset: DEPLOYED.paymentAsset },
    ])
  })
})
