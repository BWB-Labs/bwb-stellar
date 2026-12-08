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
TOKEN_SALE_FACTORY_ADDRESS=<fábrica> forge script script/UpgradeOfferTokenSaleImplementation.s.sol:UpgradeOfferTokenSaleImplementation --rpc-url $RPC_URL --broadcast
```

O script para com erro se a nova implementação não reportar a `version()` esperada ou, quando executa a atualização, se o beacon não passar a apontar para ela.

### Ordem de release da versão 1.1.0 (termos de pagamento)

A versão 1.1.0 troca os nomes das funções da venda (`buyWithBrla` vira `buy`, `withdrawBrla` vira `withdrawPayment`, `brlaToken` vira `paymentToken`, e assim por diante). A atualização do beacon vale para todas as vendas do ambiente no mesmo bloco: a partir dela, os nomes antigos revertem. Siga esta ordem em cada ambiente (Base Sepolia, depois staging, depois produção):

1. Publique a nova implementação (script acima, sem `EXECUTE_UPGRADE`). Nada a usa ainda.
2. Se as vendas vão passar a usar um token com outro número de decimais, reescreva os limites da allowlist nas unidades do novo token com `setAllocations`. A allowlist guarda valores brutos, então todas as vendas que a compartilham precisam usar tokens com o mesmo número de decimais.
3. Atualize o beacon e publique o app com a nova ABI na mesma janela. Entre uma coisa e outra, compras e saques revertem. Em produção a atualização é uma transação do Safe dono da fábrica, com o calldata impresso pelo script.
4. Chame `updatePaymentTerms(token, pricePerToken, hardCap)` em cada venda que deve mudar de token. Só funciona enquanto nada foi vendido, então faça em `Preparing`, ou em `Active` antes de a venda ser divulgada: uma compra feita antes da chamada a bloqueia.

A variável do Convex `PAYMENT_TOKEN_ADDRESS` só existe a partir do release do app do passo 3. Até lá o back-end lê `BRLA_ADDRESS`.

### Release 1.1.0 em produção pelos Safes

Em produção os passos 2, 3 e 4 são transações de Safe, enviadas à mão pelo Transaction Builder. `script/GenerateSafeBatches.s.sol` escreve um arquivo por passo em `configs/`, com o que a rede tem no bloco informado. O script só lê: rode com `--fork-url`, nunca com `--broadcast`.

| Passo | Arquivo | Safe que envia | Transações |
|-------|---------|----------------|------------|
| 2 | `safe-batch-allowlist-caps.json` | Safe da plataforma `0x84EE2F3F5301074643E9020eCecC02d1389D3881`, dono da allowlist | `setController(Safe, true)`, `setAllocations` com cada limite dividido por 10^12, `setController(Safe, false)` |
| 3 | `safe-batch-upgrade-sale-beacon.json` | Safe da plataforma, dono da fábrica | `upgradeImplementation(nova implementação)` |
| 4 | `safe-batch-payment-terms-<venda>.json`, um por venda | Safe dono da venda: `0x683200408B169534eef2Fc4B54C624e153541fCa` nas duas vendas de FAUC-01 | `updatePaymentTerms(BRS, preço, hard cap)`, com preço e hard cap divididos por 10^12 |

Cada arquivo diz em `meta.createdFromSafeAddress` qual Safe precisa enviá-lo, e em `meta.description` o que faz e em que bloco os dados foram lidos.

- O Safe da plataforma não é dono das vendas. O passo 4 reverte se sair dele.
- O Safe da plataforma é dono da allowlist, mas não é controller, e `setAllocations` só aceita controllers. Por isso o lote do passo 2 concede o controller ao Safe na primeira transação e retira na última.
- A carteira do servidor já é controller, e o app tem a sua própria conversão, que chega ao mesmo valor para limites em centavos inteiros e zera o `consumed`. Se o Safe escrever antes, o app encontra o limite já convertido.
- O lote do passo 2 não mexe em `consumed`. Uma entrada com `consumed` de compras em BRLA fica com esse valor, em 18 decimais, contra um limite em 6, e o comprador não compra até um controller chamar `resetConsumed`. A `meta.description` do lote diz quantas entradas estão nessa situação.
- Os passos 2 e 3 podem trocar de ordem. O passo 4 só funciona depois do 3. Os limites precisam estar em 6 decimais antes da primeira compra em BRS: um limite em 18 decimais, lido em BRS, não limita nada.
- `configs/safe-batch-upgrade-sale-beacon.placeholder.json` mostra o passo 3 com o endereço zero no lugar da implementação, que ainda não foi publicada. O beacon recusa o endereço zero. Não envie esse arquivo.

#### Gerar os lotes

```bash
RPC_URL=<RPC da Base mainnet>
BLOCK=$(cast block-number --rpc-url $RPC_URL)

# passo 2
forge script script/GenerateSafeBatches.s.sol --fork-url $RPC_URL --fork-block-number $BLOCK \
  --sig "allowlistCaps(address,string)" 0x8d1Ea182C4003af8eF64d1DBb286903f5Cf2E859 configs/allowlist-buyers-production.json

# passo 3, depois de publicar a implementação (passo 1)
forge script script/GenerateSafeBatches.s.sol --fork-url $RPC_URL --fork-block-number $BLOCK \
  --sig "upgrade(address,address)" 0x8308dD18bA9927567728E3d2Ce0955D6A3D68dd5 <implementação>

# passo 4, uma venda por vez
forge script script/GenerateSafeBatches.s.sol --fork-url $RPC_URL --fork-block-number $BLOCK \
  --sig "paymentTerms(address,address)" <venda> 0x0000006238e3C7797Ae71827da303560bae1B125
```

O gerador para com erro, sem escrever o arquivo, quando:

- a implementação é o endereço zero, não tem código ou não reporta `version()` igual a `1.1.0`;
- a venda já tem algo vendido ou arrecadado, ou não está em `Preparing` nem em `Active`;
- o preço ou o hard cap da venda não dividem exatamente pela diferença de decimais entre os dois tokens;
- um limite da allowlist não divide exatamente por 10^12, ou não é um número inteiro de centavos (o app arredonda para centavos antes de converter, e o valor dele seria outro).

Limites iguais a zero e limites abaixo de 10^16 ficam fora do lote: abaixo de um centavo de BRLA, o app já lê o limite como estando em 6 decimais.

A allowlist não lista as próprias entradas, então a lista de compradores é um arquivo. `configs/allowlist-buyers-production.json` tem todo endereço com um evento `AllocationUpdated` até o bloco 67832000. Para acrescentar os que vieram depois:

```bash
ALLOWLIST=0x8d1Ea182C4003af8eF64d1DBb286903f5Cf2E859
cast logs --rpc-url $LOGS_RPC_URL --from-block 67832001 --to-block $BLOCK \
    --address $ALLOWLIST "AllocationUpdated(address indexed,uint256,bool)" --json > logs.json \
  && jq -e 'type == "array"' logs.json > /dev/null \
  && { jq -r '.buyers[]' configs/allowlist-buyers-production.json
       jq -r '.[].topics[1]' logs.json | while read -r topic; do cast to-check-sum-address "0x${topic:26}"; done
     } | awk '!seen[$0]++' | jq -R . | jq -s '{buyers: .}' > buyers.json \
  && mv buyers.json configs/allowlist-buyers-production.json \
  && echo "eventos lidos: $(jq length logs.json)"
```

A última linha só aparece quando os logs foram lidos. Se o `cast logs` falhar, a lista fica como estava: sem a linha "eventos lidos", ela não foi atualizada. O endpoint público `https://mainnet.base.org` pode recusar `eth_getLogs`, e outros limitam o intervalo de blocos por consulta. Use em `LOGS_RPC_URL` um RPC que sirva logs nesse intervalo.

Refaça a lista e o lote do passo 2 logo antes de enviar. `setAllocations` grava o valor calculado no bloco lido: um comprador aprovado depois desse bloco fica fora do lote e continua com o limite em 18 decimais, e um limite alterado depois dele volta ao valor antigo.

Antes do passo 4, atualize a lista e rode `allowlistCaps` de novo. O gerador tem que parar com "No cap to rewrite". Se escrever um arquivo, ainda existe limite em 18 decimais, de alguém aprovado depois do lote: envie esse arquivo antes de trocar o token de qualquer venda.

Os arquivos refeitos para o envio não precisam ser commitados. Os que estão no repositório foram lidos no bloco fixado em `src/test/SafeBatchesMainnetRehearsal.t.sol`, que confere byte a byte o que o gerador escreve nesse bloco. Para commitar arquivos de outro bloco, mude `FORK_BLOCK` no mesmo commit.

#### Enviar pelo Transaction Builder

1. Abra, na Base, o Safe que o arquivo indica.
2. Em Apps, abra o Transaction Builder e arraste o arquivo.
3. O builder avisa "This batch contains some changed properties since you saved or downloaded it". É esperado: o arquivo não foi exportado pelo builder e não tem o checksum dele.
4. Confira o destino, o método e os parâmetros de cada transação com a `meta.description`. Uma transação sem método, só com dados `0x`, quer dizer que o builder não conseguiu codificar os parâmetros. Não envie.
5. Crie o lote, simule, envie e colete as assinaturas.

#### Conferir depois de cada lote

Passo 2, para cada comprador do lote:

```bash
ALLOWLIST=0x8d1Ea182C4003af8eF64d1DBb286903f5Cf2E859
# maxAllocation: o valor do arquivo, abaixo de 10^16
cast to-dec $(cast storage $ALLOWLIST $(cast index address <comprador> 0) --rpc-url $RPC_URL)
# o que o comprador ainda pode gastar, em 6 decimais
cast call $ALLOWLIST "remainingAllocation(address)(uint256)" <comprador> --rpc-url $RPC_URL
# o Safe saiu como entrou: false
cast call $ALLOWLIST "controllers(address)(bool)" 0x84EE2F3F5301074643E9020eCecC02d1389D3881 --rpc-url $RPC_URL
```

Passo 3:

```bash
FACTORY=0x8308dD18bA9927567728E3d2Ce0955D6A3D68dd5
# a nova implementação
cast call $(cast call $FACTORY "beacon()(address)" --rpc-url $RPC_URL) "implementation()(address)" --rpc-url $RPC_URL
# "1.1.0", e o token de pagamento ainda é o BRLA
cast call <venda> "version()(string)" --rpc-url $RPC_URL
cast call <venda> "paymentToken()(address)" --rpc-url $RPC_URL
```

Passo 4:

```bash
# 0x0000006238e3C7797Ae71827da303560bae1B125, e os valores do arquivo
cast call <venda> "paymentToken()(address)" --rpc-url $RPC_URL
cast call <venda> "pricePerToken()(uint256)" --rpc-url $RPC_URL
cast call <venda> "hardCap()(uint256)" --rpc-url $RPC_URL
```

#### Ensaio em fork

`src/test/SafeBatchesMainnetRehearsal.t.sol` lê os arquivos de `configs/` e envia as transações, num fork da Base mainnet, a partir dos Safes indicados, nas duas ordens possíveis dos passos 2 e 3. Depois confere a versão, o token, o preço e o hard cap das duas vendas de FAUC-01, compra em BRS dentro de um limite reescrito e pede o reembolso do período de desistência. Só roda com `BASE_MAINNET_RPC_URL`:

```bash
BASE_MAINNET_RPC_URL=<RPC da Base mainnet> forge test --match-contract SafeBatchesMainnetRehearsalTest
```

#### Vendas que continuam em BRLA

Uma venda com algo vendido não aceita `updatePaymentTerms` e continua em BRLA. O ensaio em fork registra o que o release faz com as cinco vendas de produção nessa situação:

- Depois do passo 2 ninguém compra numa venda que ficou em BRLA: uma compra de 18 decimais não cabe em nenhum limite de 6 ("Allocation exceeded").
- Um reembolso devolve à allowlist o valor pago e reverte com "Restore exceeds consumed" quando o `consumed` do comprador é menor que esse valor. No bloco do ensaio é o caso de todos os compradores dessas cinco vendas, que têm `consumed` igual a zero com a compra ainda de pé. O `processRefunds` deles reverte antes do release e continua revertendo depois, e o prazo de desistência dessas compras já passou. Nenhum limite é alterado: a chamada reverte antes de gravar.
- O que destrava um reembolso desses é um controller consumir de novo, com `consumeAllocation`, o valor que o comprador pagou. Com o limite em 18 decimais o valor cabe. Depois do passo 2 não cabe mais.
- `finalizeSale`, `releaseTokens` e `withdrawPayment` não consultam a allowlist. Uma venda em BRLA que atingiu o critério de sucesso fecha depois do release como fecharia antes.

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
