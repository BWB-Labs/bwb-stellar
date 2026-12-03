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

### Versão 1.2.0 (registro de compras feitas fora da plataforma)

A versão 1.2.0 acrescenta `registerOffchainPurchases` e `cancelOffchainPurchases` à venda e não muda o nome de nenhuma função existente, então o app continua funcionando sem release na mesma janela. O indexador precisa conhecer os eventos `OffchainPurchaseRegistered` e `OffchainPurchaseCancelled` antes do primeiro registro.

1. Publique a implementação e atualize o beacon como na seção acima. Se a 1.1.0 ainda não estiver no ambiente, esta atualização leva as duas, e vale a ordem de release da 1.1.0.
2. Só o dono da fábrica registra e cancela. Em produção é o Safe da BWB, então cada lote é uma transação do Safe. O dono da venda e a carteira do servidor não conseguem.
3. Antes de registrar: a venda precisa estar `Active`, cada investidor habilitado na allowlist com limite suficiente para `tokens × preço`, e o `hardCap` precisa comportar o total.
4. Registre em lotes de até 200 investidores. Para corrigir uma entrada, cancele e registre de novo; as duas chamadas podem ir na mesma transação do Safe.
5. Confira a lista inteira antes de o dono da venda chamar `finalizeSale`. Depois disso não dá para registrar nem cancelar, e os tokens saem pelo `releaseTokens` de sempre.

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
