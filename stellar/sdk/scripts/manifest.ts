// Shared by the scripts: the default testnet RPC and what deployments/<network>.json records.
import { readFileSync } from 'node:fs'

export const TESTNET_RPC = 'https://soroban-testnet.stellar.org'

/** A field of a contract in deployments/<network>.json; throws when the file or the field is missing. */
export function deployed(network: string, contract: string, field = 'contract_id'): string {
  const manifest = JSON.parse(readFileSync(new URL(`../../deployments/${network}.json`, import.meta.url), 'utf8'))
  const value: unknown = manifest.contracts?.[contract]?.[field]
  if (typeof value !== 'string') throw new Error(`No ${contract} ${field} in deployments/${network}.json`)
  return value
}
