import type { Bridge } from './bridge.js'
import type { ChainId } from './chains.js'
import { CHAIN_REFUSAL, type ChainRefusal } from './chain-call.js'
import type { HoldingsDistributor } from './holdings-distributor.js'
import { refuse, succeed, type Result } from './result.js'
import type { Sale, SaleRefusal } from './sale.js'
import { isStellarChainId, type StellarChainId, type StellarRpc } from './stellar/network.js'
import { stellarBridge } from './stellar/bridge.js'
import { stellarHoldingsDistributor } from './stellar/holdings-distributor.js'
import { stellarSale } from './stellar/sale.js'
import { stellarYield } from './stellar/yield.js'
import type { Yield } from './yield.js'

export type StellarChain = { rpc: StellarRpc }

export type BwbSdkConfig = {
  chains: Partial<Record<StellarChainId, StellarChain>>
}

export type ChainClient = {
  sale(offering: { address: string }): Sale
  holdingsDistributor(distributor: { address: string }): HoldingsDistributor
  yield(vault: { vault: string }): Yield
  bridge(): Bridge
}

export type BwbSdk = {
  select(chainId: ChainId): Result<ChainClient, ChainRefusal>
  sale(offering: { chainId: ChainId; address: string }): Result<Sale, SaleRefusal>
}

export function createBwbSdk({ chains }: BwbSdkConfig): BwbSdk {
  const select: BwbSdk['select'] = (chainId) => {
    if (!isStellarChainId(chainId)) {
      return refuse({ code: CHAIN_REFUSAL.CHAIN_NOT_SUPPORTED }, `The SDK does not support ${chainId}`)
    }
    const chain = chains[chainId]
    if (chain === undefined) {
      return refuse({ code: CHAIN_REFUSAL.CHAIN_NOT_CONFIGURED }, `The SDK was not configured for ${chainId}`)
    }
    return succeed(
      {
        sale: ({ address }) => stellarSale(chainId, chain.rpc, address),
        holdingsDistributor: ({ address }) => stellarHoldingsDistributor(chainId, chain.rpc, address),
        yield: ({ vault }) => stellarYield(chainId, chain.rpc, vault),
        bridge: () => stellarBridge(chainId, chain.rpc),
      },
      `Client for ${chainId}`,
    )
  }

  return {
    select,
    sale({ chainId, address }) {
      const client = select(chainId)
      return client.success ? succeed(client.data.sale({ address }), `Sale ${address} on ${chainId}`) : client
    },
  }
}
