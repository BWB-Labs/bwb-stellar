// X2 demo: an investor deposits into the testnet DeFindex vault and withdraws everything, through
// the SDK exactly as the app does it. Testnet only; it sends real testnet transactions.
//
//   bun run yield-demo [--amount 100] [--wait 30]     (--amount in tBRL, up to 7 decimals: 1.5)
//
// Keys come from the local stellar CLI and never leave this process:
//   bwb-testnet-yield-investor  the investor (created and funded by friendbot if missing); its
//                               local keypair stands in for the Privy wallet
//   bwb-testnet-yield-channel   the relay's channel account (created and funded if missing)
//   bwb-testnet-deployer        the fee-bump sponsor
//   bwb-testnet-issuer          issues tBRL; pays the investor `--amount` tBRL each run
// The vault, its token and strategy come from ../deployments/testnet.json. The strategy credits
// yield only on harvest, so the demo harvests between the deposit and the withdraw.
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'

import { Asset, Keypair, Operation, xdr } from '@stellar/stellar-sdk/base'

import { CHAIN_ID } from '../src/chains.js'
import { createBwbSdk } from '../src/client.js'
import { accountKey, connect, NETWORK } from '../src/stellar/network.js'
import { createRelay, type Submission } from '../src/stellar/relay.js'
import { keypairSigner, toHex, type HashSigner } from '../src/stellar/signing.js'
import { scv } from '../src/stellar/soroban.js'
import type { YieldReceipt } from '../src/yield.js'
import { unitsOf } from './amount.js'
import { deployed, TESTNET_RPC } from './manifest.js'

const EXPLORER = 'https://stellar.expert/explorer/testnet'
const DECIMALS = 7n
const INVESTOR = 'bwb-testnet-yield-investor'
const CHANNEL = 'bwb-testnet-yield-channel'

const { values } = parseArgs({
  options: {
    amount: { type: 'string', default: '100' },
    wait: { type: 'string', default: '30' },
  },
})
let amount: bigint
try {
  amount = unitsOf(values.amount, Number(DECIMALS))
} catch (error) {
  console.error(`yield-demo: --amount ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}
const waitSeconds = Number(values.wait)

const vaultAddress = deployed(NETWORK.TESTNET, 'defindex-vault')
const strategyAddress = deployed(NETWORK.TESTNET, 'defindex-fixed-apr-strategy')
const [assetCode, assetIssuer] = deployed(NETWORK.TESTNET, 'yield-token', 'asset').split(':')
const asset = new Asset(assetCode, assetIssuer)

function stellar(...args: Array<string>): string {
  return execFileSync('stellar', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function identity(name: string, create = false): Keypair {
  const known = stellar('keys', 'ls').split('\n').includes(name)
  if (!known) {
    if (!create) throw new Error(`No local stellar identity ${name}`)
    stellar('keys', 'generate', name, '--network', 'testnet')
  }
  // The secret stays in memory: it is never printed or written.
  return Keypair.fromSecret(stellar('keys', 'secret', name))
}

function fmt(units: bigint | undefined): string {
  if (units === undefined) return 'n/a'
  const sign = units < 0n ? '-' : ''
  const abs = units < 0n ? -units : units
  const unit = 10n ** DECIMALS
  return `${sign}${abs / unit}.${(abs % unit).toString().padStart(Number(DECIMALS), '0')}`
}

function must<T>(result: { success: true; data: T } | { success: false; message: string; error: unknown }, step: string): T {
  if (!result.success) {
    console.error(`${step} failed: ${result.message}`, result.error)
    process.exit(1)
  }
  return result.data
}

function tx(label: string, submission: Submission) {
  console.log(`  ${label} tx ${submission.transactionHash} (ledger ${submission.ledger})`)
  console.log(`    ${EXPLORER}/tx/${submission.transactionHash}`)
  // The export's tx column holds the fee-bump hash; both open the same transaction.
  console.log(`    fee-bump ${submission.feeBumpHash}`)
}

const rpc = connect({ network: NETWORK.TESTNET, rpcUrls: [TESTNET_RPC] })

async function accountExists(address: string): Promise<boolean> {
  const { entries } = await rpc((server) => server.getLedgerEntries(accountKey(address)))
  return entries.length > 0
}

async function hasTrustline(address: string): Promise<boolean> {
  const key = xdr.LedgerKey.trustline(
    new xdr.LedgerKeyTrustLine({
      accountId: Keypair.fromPublicKey(address).xdrAccountId(),
      asset: asset.toTrustLineXDRObject(),
    }),
  )
  const { entries } = await rpc((server) => server.getLedgerEntries(key))
  return entries.length > 0
}

async function funded(name: string): Promise<Keypair> {
  const keypair = identity(name, true)
  if (!(await accountExists(keypair.publicKey()))) {
    stellar('keys', 'fund', name, '--network', 'testnet')
    console.log(`  funded ${name} ${keypair.publicKey()} through friendbot`)
  }
  return keypair
}

async function resultMetaOf(hash: string): Promise<string> {
  const found = await rpc((server) => server._getTransaction(hash))
  if (found.status !== 'SUCCESS' || found.resultMetaXdr === undefined) throw new Error(`No result meta for ${hash}`)
  return found.resultMetaXdr
}

const timeBound = () => Math.floor(Date.now() / 1000) + 180

// --- setup ---------------------------------------------------------------------------------
console.log('Setup')
const investorKey = await funded(INVESTOR)
const channel: HashSigner = keypairSigner(await funded(CHANNEL))
const sponsor: HashSigner = keypairSigner(identity('bwb-testnet-deployer'))
const issuer: HashSigner = keypairSigner(identity('bwb-testnet-issuer'))
const investor: HashSigner = keypairSigner(investorKey)
const owner = investor.address
console.log(`  investor ${owner}`)
console.log(`  channel  ${channel.address}`)
console.log(`  sponsor  ${sponsor.address}`)
console.log(`  vault    ${vaultAddress}  ${EXPLORER}/contract/${vaultAddress}`)

const relay = createRelay({ rpc, sponsor })

// The investor needs the tBRL trustline and some tBRL. Classic setup, relayed with the investor
// as source here only because it signs its own trustline.
const setupOps: Array<xdr.Operation> = []
if (!(await hasTrustline(owner))) setupOps.push(Operation.changeTrust({ asset, source: owner }))
setupOps.push(Operation.payment({ destination: owner, asset, amount: fmt(amount), source: issuer.address }))
const setup = must(
  await relay.submitAsPlatform({ channel, operations: setupOps, signers: [investor, issuer], timeBound: timeBound() }),
  'setup',
)
tx(`${setupOps.length === 2 ? 'trustline + ' : ''}issuer pays ${fmt(amount)} tBRL`, setup)

// --- the app's flow ------------------------------------------------------------------------
const bwb = createBwbSdk({ chains: { [CHAIN_ID.STELLAR_TESTNET]: { rpc } } })
const client = must(bwb.select(CHAIN_ID.STELLAR_TESTNET), 'select')
const vault = client.yield({ vault: vaultAddress })

/** Prepare, the owner signs the entry hash, authorize, relay from the channel under the sponsor's fee-bump. */
async function signAndRelay(
  prepared: Parameters<typeof vault.authorize>[0]['prepared'],
  label: string,
): Promise<{ submission: Submission; receipt: YieldReceipt }> {
  // The Privy wallet would sign this hash in the browser; the local keypair stands in for it.
  const signature = `0x${toHex(await investor.sign(Buffer.from(prepared.entryHash, 'hex')))}`
  const authorized = must(await vault.authorize({ prepared, signature }), `${label} authorize`)
  const submission = must(
    await relay.submitAsPlatform({
      channel,
      operations: [xdr.Operation.fromXDR(authorized.invocation, 'base64')],
      signers: [],
      timeBound: timeBound(),
    }),
    `${label} relay`,
  )
  tx(label, submission)
  const receipt = must(
    vault.receipt({
      owner,
      transaction: { chainId: CHAIN_ID.STELLAR_TESTNET, resultMeta: await resultMetaOf(submission.transactionHash) },
    }),
    `${label} receipt`,
  )
  console.log(`  receipt: ${receipt.operation} ${fmt(receipt.amount)} tBRL, ${fmt(receipt.shares)} shares`)
  return { submission, receipt }
}

async function showVault(label: string) {
  const view = must(await vault.read(), 'read')
  console.log(
    `  vault ${label}: share price ${fmt(view.sharePrice)} tBRL, total funds ${fmt(view.totalFunds)} ` +
      `(invested ${fmt(view.investedFunds)}), total shares ${fmt(view.totalShares)}, ledger ${view.ledger}`,
  )
  return view
}

async function showPosition(label: string) {
  const position = must(await vault.position({ owner }), 'position')
  console.log(`  position ${label}: ${fmt(position.shares)} shares worth ${fmt(position.value)} tBRL (ledger ${position.ledger})`)
  return position
}

console.log('\nDeposit')
const before = await showVault('before')
const depositPrepared = must(await vault.deposit({ owner, amount }), 'deposit')
const deposit = await signAndRelay(depositPrepared, 'deposit')
const afterDeposit = await showPosition('after deposit')

console.log(`\nHarvest (after ${waitSeconds}s)`)
await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000))
// harvest(from, data) needs no authorization: anyone can call it. The channel sends it here.
const harvest = must(
  await relay.submitAsPlatform({
    channel,
    operations: [
      Operation.invokeContractFunction({
        contract: strategyAddress,
        function: 'harvest',
        args: [scv.address(vaultAddress), xdr.ScVal.scvVoid()],
      }),
    ],
    signers: [],
    timeBound: timeBound(),
  }),
  'harvest',
)
tx('harvest', harvest)
const afterHarvest = await showVault('after harvest')
const harvested = await showPosition('after harvest')
console.log(`  accrued yield: ${fmt(vault.accruedYield({ value: harvested.value, receipts: [deposit.receipt] }))} tBRL`)

console.log('\nWithdraw')
const withdrawPrepared = must(await vault.withdraw({ owner }), 'withdraw')
console.log(`  burning ${fmt(withdrawPrepared.shares)} shares, minimum out ${fmt(withdrawPrepared.minAmountOut)} tBRL`)
const withdraw = await signAndRelay(withdrawPrepared, 'withdraw')
const afterWithdraw = await showPosition('after withdraw')
const after = await showVault('after')

console.log('\nSummary')
console.log(`  share price: ${fmt(before.sharePrice)} -> ${fmt(afterHarvest.sharePrice)} (after harvest) -> ${fmt(after.sharePrice)}`)
console.log(`  deposited ${fmt(deposit.receipt.amount)}, withdrew ${fmt(withdraw.receipt.amount)}, earned ${fmt(withdraw.receipt.amount - deposit.receipt.amount)} tBRL`)
console.log(`  shares after deposit ${fmt(afterDeposit.shares)}, after withdraw ${fmt(afterWithdraw.shares)}`)
for (const [label, submission] of [
  ['deposit', deposit.submission],
  ['harvest', harvest],
  ['withdraw', withdraw.submission],
] as const) {
  console.log(`  ${label.padEnd(8)} ${EXPLORER}/tx/${submission.transactionHash}`)
}
if (afterWithdraw.shares !== 0n) {
  console.error('The investor still holds shares after withdrawing everything')
  process.exit(1)
}
