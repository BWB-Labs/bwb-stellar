// D6 reconciliation export: the yield vault's deposits, withdrawals and share price as a CSV.
//
//   bun run yield-export --start-ledger <n> [--end-ledger <n>] [--vault C...] [--network testnet|mainnet]
//                        [--rpc <url>, required outside testnet] [--redact] [--out <file>]
//
// The vault defaults to `defindex-vault` in ../deployments/<network>.json. Without --end-ledger
// the range runs to the latest ledger and ends with a snapshot of the vault's totals. The CSV goes
// to --out or stdout; the reconciliation summary goes to stderr. Exits 1 when the rows do not
// reconcile. The RPC keeps events for about seven days: run it within a week of the flow.
// --redact writes "holder 1", "holder 2" and so on, in order of appearance, in place of addresses.
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

import { CHAIN_ID } from '../src/chains.js'
import { connect, NETWORK } from '../src/stellar/network.js'
import { exportVaultHistory } from '../src/stellar/yield-export.js'
import { deployed, TESTNET_RPC } from './manifest.js'

function fail(message: string): never {
  console.error(`yield-export: ${message}`)
  process.exit(2)
}

const { values } = parseArgs({
  options: {
    'start-ledger': { type: 'string' },
    'end-ledger': { type: 'string' },
    vault: { type: 'string' },
    network: { type: 'string', default: NETWORK.TESTNET },
    rpc: { type: 'string' },
    redact: { type: 'boolean' },
    out: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
})

if (values.help) {
  console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\nimport ')[0]?.replaceAll(/^\/\/ ?/gm, ''))
  process.exit(0)
}

const network = values.network
if (network !== NETWORK.TESTNET && network !== NETWORK.MAINNET) fail(`unknown network "${network}"`)
const startLedger = Number(values['start-ledger'])
if (!Number.isInteger(startLedger) || startLedger <= 0) fail('--start-ledger must be a ledger number')
const endLedger = values['end-ledger'] === undefined ? undefined : Number(values['end-ledger'])
if (endLedger !== undefined && (!Number.isInteger(endLedger) || endLedger <= startLedger)) {
  fail('--end-ledger must be a ledger number after --start-ledger')
}

const rpcUrl = values.rpc ?? (network === NETWORK.TESTNET ? TESTNET_RPC : fail('--rpc is required outside testnet'))

function deployedVault(): string {
  try {
    return deployed(network, 'defindex-vault')
  } catch {
    return fail(`no --vault given and no defindex-vault in deployments/${network}.json`)
  }
}

const history = await exportVaultHistory({
  chainId: network === NETWORK.TESTNET ? CHAIN_ID.STELLAR_TESTNET : CHAIN_ID.STELLAR_MAINNET,
  rpc: connect({ network, rpcUrls: [rpcUrl] }),
  vault: values.vault ?? deployedVault(),
  startLedger,
  endLedger,
})

const holders = values.redact ? [...new Set(history.rows.flatMap(({ address }) => address ?? []))] : []
const csv = holders.reduce((text, address, index) => text.replaceAll(address, `holder ${index + 1}`), history.csv)
if (values.out === undefined) process.stdout.write(csv)
else writeFileSync(values.out, csv)

const flows = history.rows.filter(({ event }) => event !== 'snapshot')
const sum = (event: string) => flows.filter((row) => row.event === event).reduce((total, row) => total + (row.shares ?? 0n), 0n)
const [first, last] = [history.rows[0], history.rows.at(-1)]
console.error(`${flows.length} deposits and withdrawals, ledgers ${startLedger} to ${last?.ledger ?? endLedger ?? 'latest'}`)
if (first !== undefined && last !== undefined) {
  console.error(
    `shares: ${first.totalSharesBefore} at the start + ${sum('deposit')} minted - ${sum('withdraw')} burned = ${last.totalSharesAfter}`,
  )
}
for (const problem of history.problems) console.error(`does not reconcile: ${problem}`)
process.exit(history.problems.length === 0 ? 0 : 1)
