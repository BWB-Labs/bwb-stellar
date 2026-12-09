# Endereços de contratos atuais


Os endereços dos contratos não ficam mais fixos no código do back-end. Cada
deployment do Convex escolhe qual geração de contratos usa, e qual token de pagamento,
através de seis variáveis de ambiente, todas obrigatórias: um deployment do
Convex sem alguma delas falha na primeira leitura, com um erro que nomeia a
variável.

Para apontar um deployment para uma geração específica:

```
bunx convex env set OFFER_TOKEN_FACTORY_ADDRESS <endereço>
bunx convex env set OFFER_TOKEN_SALE_FACTORY_ADDRESS <endereço>
bunx convex env set TOKEN_DISTRIBUTOR_FACTORY_ADDRESS <endereço>
bunx convex env set TOKEN_DISTRIBUTOR_BY_HOLDINGS_FACTORY_ADDRESS <endereço>
bunx convex env set OFFER_SALE_ALLOWLIST_ADDRESS <endereço>
bunx convex env set PAYMENT_TOKEN_ADDRESS <endereço>
```

O `deploy-wizard.sh` imprime esses seis comandos já preenchidos ao final de
um deploy, e grava os endereços em `configs/deployment-<ambiente>.json`.

Endereços de produção:

| Contrato | Endereço |
|----------|----------|
| OfferTokenFactory | `0xBC2904b8C3b6cf6C882E68F34Fe0AD633B201009` |
| OfferTokenSaleFactory | `0x8308dD18bA9927567728E3d2Ce0955D6A3D68dd5` |
| TokenDistributorFactory | `0xbaF31BAd298A93B2A62042fbFb03b50b95d2d9C0` |
| TokenDistributorByHoldingsFactory | `0xBA28a9704D81B3D88FA6CB6186eEa52394e9C781` |
| OfferSaleAllowlist | `0x8d1Ea182C4003af8eF64d1DBb286903f5Cf2E859` |
| BRLA (token de pagamento) | `0xfcb34c47f850f452c15ea1b84d51231c38a61783` |

## Atualizar a implementação do OfferTokenSale (beacon)

`script/UpgradeOfferTokenSaleImplementation.s.sol` publica uma nova implementação de `OfferTokenSale` e prepara a atualização do beacon da `OfferTokenSaleFactory`, o que atualiza todas as vendas já criadas. Exige `TOKEN_SALE_FACTORY_ADDRESS`. Sempre imprime o endereço da nova implementação e o calldata de `upgradeImplementation(impl)`, para enviar de um Safe que seja dono da fábrica. Com `EXECUTE_UPGRADE=true` o script também chama `upgradeImplementation`; use isso só em sandbox/staging, onde quem faz o broadcast é o dono da fábrica.

```
TOKEN_SALE_FACTORY_ADDRESS=<fábrica> forge script script/UpgradeOfferTokenSaleImplementation.s.sol:UpgradeOfferTokenSaleImplementation \
  --rpc-url $RPC_URL --chain <chain id> --broadcast \
  --verify --verifier etherscan --etherscan-api-key $ETHERSCAN_API_KEY --retries 2
```

O script para com erro se a nova implementação não reportar a `version()` esperada ou, quando executa a atualização, se o beacon não passar a apontar para ela.

`--verify` publica o código da implementação no explorador logo depois do broadcast, com o mesmo verificador e a mesma chave do `deploy-wizard.sh`. O `<chain id>` é `84532` na Base Sepolia e `8453` na Base mainnet. `ETHERSCAN_API_KEY` é a chave da API multichain da Etherscan, que serve as duas redes; uma chave antiga, só do BaseScan, é recusada. Uma implementação publicada sem verificação, ou cuja verificação falhou, é verificada à mão, sem repetir o broadcast:

```bash
forge verify-contract <implementação> src/OfferTokenSale.sol:OfferTokenSale \
  --chain <chain id> --rpc-url $RPC_URL --verifier etherscan \
  --etherscan-api-key $ETHERSCAN_API_KEY --guess-constructor-args --watch
```

A fila do explorador pode demorar mais que o `--watch`. O comando então termina mostrando o GUID do envio, e o envio continua na fila; acompanhe-o com:

```bash
forge verify-check <guid> --chain <chain id> --etherscan-api-key $ETHERSCAN_API_KEY
```

### Janela da versão 1.1.0

A versão 1.1.0 troca os nomes das funções da venda (`buyWithBrla` vira `buy`, `withdrawBrla` vira `withdrawPayment`, `brlaToken` vira `paymentToken`, e assim por diante). A atualização do beacon vale no mesmo bloco para todas as vendas da fábrica: a partir dela, os nomes antigos revertem.

Neste release nenhuma venda troca de token de pagamento. `updatePaymentTerms` existe na 1.1.0 e não é chamado, nem em produção nem no ensaio. Cada venda continua no token em que foi criada, e as ofertas novas são tokenizadas em BRS.

Em cada ambiente (Base Sepolia, depois produção):

1. Gere o lote de rollback de cada fábrica (abaixo). Ele registra a implementação 1.0.0 que está no beacon, então vem antes de qualquer atualização.
2. Publique a implementação 1.1.0 com o script acima. Nada a usa ainda.
3. Gere o lote de atualização de cada fábrica com o endereço publicado e atualize os beacons. Em produção, o Safe da plataforma, dono da fábrica, envia o lote pelo Transaction Builder do Safe{Wallet}. Na Base Sepolia, a keystore `deployer`, dona das fábricas, envia a mesma chamada com `cast send`.
4. Logo depois, no mesmo dia, publique o app com os nomes da 1.1.0. Até lá, as chamadas do app às vendas pelos nomes antigos revertem: compras, saques e leituras.
5. Reescreva os limites da allowlist de 18 para 6 decimais com o job do app `allowlistUnitsActions:convertToBrs`, que assina com a carteira do servidor, controller da allowlist: primeiro com `{"dryRun": true}`, depois com `{"dryRun": false}`, até o dry run voltar vazio. Nenhum lote de Safe mexe na allowlist.

Depois do passo 5, uma compra numa venda que ficou em BRLA, de 18 decimais, não cabe em nenhum limite de 6 decimais.

Cada fábrica tem o seu beacon. Atualize todas as fábricas cujas vendas o app lê:

| Rede | Fábrica | Dono | Implementação 1.0.0 (rollback) |
|------|---------|------|--------------------------------|
| Base mainnet, produção | `0x8308dD18bA9927567728E3d2Ce0955D6A3D68dd5` | Safe da plataforma `0x84EE2F3F5301074643E9020eCecC02d1389D3881` | `0xFAC0Fca577fe6175997C19d0Da01e09602cdDF84` |
| Base mainnet, staging | `0x8a9e06C283C13a72Dd3de4389940B51E43741a1F` | deployer `0xe3066D77C49efa83af1CEfDCcc9882f10B70B700` | `0xBf5B545497B9B3b492a31941f1a59954bb93f8c3` |
| Base Sepolia | `0x883dc50FcF4D554B3716056fCca407879b22E2C6` | deployer | `0x17bcC9c142a945F418FA58F7b08A70F40e15545E` |
| Base Sepolia, fábrica anterior | `0xC024cEdA6CA9F4dC40FF502381c8004E9D05770F` | deployer | `0x0D4878113E3D89b17A9A7C54F02E2ae943CC6061` |

#### Gerar os lotes

`script/GenerateBeaconUpgradeBatch.s.sol` escreve os lotes do Transaction Builder a partir do que a rede tem no bloco do fork. O script só lê: rode com `--fork-url`, nunca com `--broadcast`.

```bash
RPC_URL=<RPC da rede>
FACTORY=<fábrica>
# passo 1, antes de qualquer atualização
forge script script/GenerateBeaconUpgradeBatch.s.sol --fork-url $RPC_URL --sig "rollback(address)" $FACTORY
# passo 3, com a implementação publicada no passo 2
forge script script/GenerateBeaconUpgradeBatch.s.sol --fork-url $RPC_URL --sig "upgrade(address,address)" $FACTORY <implementação>
```

Os arquivos saem em `configs/safe-batch-rollback-sale-beacon-<chain id>-<fábrica>.json` e `configs/safe-batch-upgrade-sale-beacon-<chain id>-<fábrica>.json`, com o dono da fábrica em `meta.createdFromSafeAddress`. Eles ficam locais e nunca vão para o repositório: `configs/.gitignore` ignora todo `safe-batch-*.json` gerado e todo `allowlist-buyers-*.json`.

O gerador para com erro, sem escrever o arquivo, quando a implementação é o endereço zero, não tem código ou não reporta `version()` igual a `1.1.0`, e, no rollback, quando o beacon já não aponta para uma implementação 1.0.0. Um lote de rollback perdido depois da atualização é gerado de novo com `--fork-block-number` num bloco anterior a ela.

#### Enviar

Em produção, pelo Transaction Builder:

1. Abra, na Base, o Safe que `meta.createdFromSafeAddress` indica.
2. Em Apps, abra o Transaction Builder e arraste o arquivo.
3. O builder avisa "This batch contains some changed properties since you saved or downloaded it". É esperado: o arquivo não foi exportado pelo builder.
4. Confira o destino (a fábrica), o método `upgradeImplementation` e o `newImplementation` com a `meta.description`. Uma transação sem método, só com dados `0x`, quer dizer que o builder não codificou os parâmetros: não envie.
5. Crie o lote, simule, colete as assinaturas e execute.

Na Base Sepolia, com a mesma implementação nas duas fábricas:

```bash
cast send <fábrica> "upgradeImplementation(address)" <implementação> --rpc-url $RPC_URL --account deployer
```

Depois de cada atualização:

```bash
# a implementação nova
cast call $(cast call $FACTORY "beacon()(address)" --rpc-url $RPC_URL) "implementation()(address)" --rpc-url $RPC_URL
# "1.1.0"
cast call <venda> "version()(string)" --rpc-url $RPC_URL
```

#### Voltar

Envie o lote de rollback de cada fábrica atualizada, pelo mesmo caminho do envio, e publique de novo o build anterior do app. Os limites que o passo 5 já converteu continuam em 6 decimais: nenhum job os converte de volta.

#### Ensaio em fork

`src/test/BeaconUpgradeRehearsal.t.sol` gera os dois lotes de cada fábrica da tabela num fork e os envia como o dono da fábrica. Depois da atualização, cada venda que a fábrica criou reporta `1.1.0` e lê pelos nomes novos o que lia pelos antigos: dono, tokens, allowlist, preço, hard cap, estado, vendido, arrecadado e os saldos da venda. Depois do rollback, o beacon volta à implementação registrada e cada venda lê de novo, pelos nomes antigos, o mesmo estado. As posições de cada comprador ficam fora: o teste não lista investidores.

Os blocos ficam fixos no teste. Para cobrir as vendas criadas depois, passe o bloco atual:

```bash
BASE_MAINNET_RPC_URL=<RPC> MAINNET_FORK_BLOCK=$(cast block-number --rpc-url <RPC>) forge test --match-contract BeaconUpgradeMainnetRehearsalTest
BASE_SEPOLIA_RPC_URL=<RPC> SEPOLIA_FORK_BLOCK=$(cast block-number --rpc-url <RPC>) forge test --match-contract BeaconUpgradeSepoliaRehearsalTest
```

## Configurar o servidor como controller (todas as fábricas + allowlist)

Após o deploy dos contratos, **é obrigatório configurar a carteira do servidor como controller** em todos os contratos de infraestrutura:

- OfferTokenFactory
- OfferTokenSaleFactory
- OfferSaleAllowlist
- TokenDistributorFactory
- TokenDistributorByHoldingsFactory

Para isso, use o script unificado `ConfigureFactoriesAndAllowList.s.sol`, que já está no repositório.

### Como usar

```bash
export OFFER_TOKEN_FACTORY_ADDRESS=<endereço OfferTokenFactory>
export OFFER_TOKEN_SALE_FACTORY_ADDRESS=<endereço OfferTokenSaleFactory>
export OFFER_SALE_ALLOWLIST_ADDRESS=<endereço OfferSaleAllowlist>
export TOKEN_DISTRIBUTOR_FACTORY_ADDRESS=<endereço TokenDistributorFactory>
export TOKEN_DISTRIBUTOR_BY_HOLDINGS_FACTORY_ADDRESS=<endereço TokenDistributorByHoldingsFactory>

export CONTROLLER_ADDRESS=<endereço da carteira do servidor>
export CONTROLLER_ENABLED=true   # true para adicionar, false para remover

forge script script/ConfigureFactoriesAndAllowList.s.sol:ConfigureFactoriesAndAllowList \
  --rpc-url "$RPC_URL" \
  --chain "$CHAIN_ID" \
  --broadcast \
  --account deployer
```

Esse script configura o controller em **todos os contratos necessários de uma só vez**, garantindo que o backend tenha permissão para operar o fluxo de investimento corretamente.

### Ambiente em que a TokenDistributorByHoldingsFactory já existe

Num ambiente cujo deploy é anterior a esta etapa, a fábrica já está no registro
de deployment, mas a carteira do servidor ainda não é controller dela. Conceda o
controller nos cinco contratos com a keystore do dono:

```bash
./shells/manage-controller.sh <ambiente> grant <CONTROLLER_ADDRESS>
```

Depois aponte o deployment do Convex para a fábrica:

```bash
bunx convex env set TOKEN_DISTRIBUTOR_BY_HOLDINGS_FACTORY_ADDRESS <endereço>
```
