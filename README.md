# Towing J&J – sistema do guincho

Robô de WhatsApp para a equipe (dono + motoristas) e um painel que abre no celular
(Android e iPhone). Tudo em dólar e milhas.

## O que faz

- **Serviços**: cliente, retirada, destino, veículo, placa, milhas e valor (com tabela base + por milha).
- **Agenda de contatos**: importa a agenda do celular (.vcf); cliente novo que aparece entra sozinho; histórico de cada cliente.
- **Fotos (opcionais)**: antes (retirada), depois (entrega) e VIN, com data e hora.
- **VIN**: confere o número, descobre marca/modelo/ano (base gratuita da NHTSA), escaneia o código de barras pela câmera (Android) e lê o número de uma foto (Android e iPhone; lê melhor com `GEMINI_API_KEY`, grátis, ou `ANTHROPIC_API_KEY`).
- **Pagamentos**: Zelle, dinheiro, cartão, cheque, Brasil (cliente que paga no Brasil) e seguradora/motor club (AAA, Agero, Honk…). Mostra o que falta receber, quanto dinheiro está com cada motorista, e gera a mensagem de cobrança com o Zelle.
- **Milhas e preço**: com `GOOGLE_MAPS_API_KEY`, calcula as milhas e o tempo entre a retirada e o destino (rota com pedágio, com o valor do pedágio de carro, e rota sem pedágio) no painel, no Jay e no Claude. O valor sugerido aprende com os serviços já feitos (da mesma empresa, quando tem; senão de todos; sem histórico, usa `PRICE_BASE` + `PRICE_PER_MILE`). O dono sempre confirma ou muda.
- **Despesas**: combustível, pedágio, manutenção…
- **Resumo** do dia e do mês: faturado, recebido, despesas e saldo.
- **Cobrança atrasada**: avisa quem deve há mais de `COBRANCA_DIAS` dias (padrão 7).
- **Manutenção do caminhão**: milhas, troca de óleo, pneus, freios, inspeção e registro, com aviso quando está perto ou atrasado (`odometro 123456`, `fiz oleo`, `caminhao`).
- **Invoice / recibo em PDF**: no modelo da Towing J&J (logo, dados da empresa, Zelle), em inglês, com numeração própria; sai com PAID quando o serviço está pago. Pelo painel (botão Mandar) ou pelo robô (`invoice`).
- **Empresas e extrato**: oficinas e dealers com vários solicitantes. O extrato em PDF junta os serviços da empresa, separados por quem pediu, com o total a pagar (tudo em aberto ou por mês).
- **Despesas por caminhão**: cada despesa fica ligada ao caminhão (o do motorista, ou escolhido). Extrato mensal em PDF com total por tipo, milhas rodadas e custo por milha.
- **Pagamento dos motoristas**: % do faturamento do mês (padrão 30% / 35% a partir de $5.000 / 40% a partir de $10.000). Pagamento semanal com a % do mês até a semana e acerto no fechamento. PDF da semana e PDF do mês.
- **Aviso da manhã**: todo dia às `AVISO_HORA` (padrão 8h) o dono recebe no WhatsApp o que precisa de atenção.
- **Modular**: cada função é um módulo que pode ser ligado ou desligado. Veja [src/modules/README.md](src/modules/README.md) para criar novos.

## Código do serviço

Desde 1º/1/2027 o número do serviço não aparece para ninguém: no lugar dele sai um código embaralhado
de 6 letras e números (ex.: `K7M4QX`), sem ordem. O próximo serviço não tem nada a ver com o anterior,
então nem motorista, nem cliente, nem a IA conseguem contar quantos serviços a empresa faz ou adivinhar
outro serviço. Por dentro o sistema continua contando 1, 2, 3... e volta do código para o número com a
chave secreta (`SERVICO_CHAVE`). O motorista continua vendo o número do dia dele (1, 2, 3...).
Os serviços de 2026 ficam com o número de sempre. Código em [src/lib/codigo.js](src/lib/codigo.js).

## Claude do motorista

O motorista pode ligar o conector da Towing J&J na conta dele do Claude (a grátis serve: ela deixa
ligar um conector). Ele entra com o mesmo telefone e PIN do painel e recebe só as ferramentas de
motorista: `meus_servicos`, `ver_meu_servico`, `criar_meu_servico`, `atualizar_meu_status` e
`registrar_meu_pagamento`. O serviço que ele cria entra na fila dele, com as mesmas regras do painel; ele não
cria para outro motorista, não cancela e não vê a lista de clientes.
Ele só enxerga os serviços dele, pelo número do dia (1, 2, 3...), e nunca o número de dentro.
Desativou o motorista no painel, o Claude dele perde o acesso na hora. O dono continua com todas as
ferramentas na conta dele.

## Comandos do robô (WhatsApp)

| Mensagem | O que faz |
|---|---|
| `novo` | Registra um serviço, perguntando passo a passo |
| `antes` / `depois` + fotos | Guarda as fotos da retirada ou da entrega |
| foto com legenda `vin` ou `vin 1HGCM82633A004352` | Salva o VIN |
| `pago 250 zelle` | Registra pagamento (zelle, dinheiro, cartão, cheque, brasil, aaa, agero…) |
| `caixa` | Quanto dinheiro/cheque está em mãos com cada motorista (acumula até o dono recolher) |
| `recolhi Jorge` / `recolhi 200 Jorge` | (dono) Pegou o dinheiro do motorista: zera, ou desconta só uma parte |
| `caminhao` | Milhas e manutenção do caminhão (óleo, pneus, freios, inspeção, registro) |
| `odometro 123456` | Atualiza as milhas do caminhão |
| `fiz oleo` / `troquei pneus` | Registra a manutenção feita |
| `invoice` | Invoice em PDF do serviço, com link para mandar ao cliente |
| `empresa usave` | Liga quem pediu o serviço atual à empresa |
| `extrato usave` | (dono) Quanto a empresa deve, por solicitante, com link do PDF |
| `comissao` | Motorista: faturamento e quanto recebe na semana e no mês (dono: `comissao Jorge`) |
| `cobrar` | Mensagem pronta com o Zelle para encaminhar ao cliente |
| `gasto 80 diesel` | Registra despesa |
| `entregue` | Finaliza o serviço em andamento |
| `abrir 12` | Volta a mexer no serviço #12 |
| `atual`, `pendentes`, `resumo`, `resumo mes`, `ajuda`, `cancelar` | |

Com `GEMINI_API_KEY`, o robô também entende **texto livre e áudio** ("abasteci 80 de diesel",
"serviço pra Ana, pegar na Alafaya, levar pra Ribas"): o Gemini traduz para um desses comandos.
O que mexe em dinheiro ou fecha serviço (`entregue`, `pago`, `gasto`, `recolhi`, `fiz`, `odometro`,
`empresa`) só acontece depois de um *sim*. No cadastro de serviço, o áudio vira a resposta da pergunta.
Quem manda áudio recebe a resposta também em áudio (voz do Gemini; respostas compridas ficam só
no texto). `ROBO_VOZ=off` desliga. A imagem Docker instala o `ffmpeg` para gerar a mensagem de voz.

Quem não é da equipe (clientes, amigos) e manda mensagem para o número do robô vira contato,
mas o robô **nunca responde**: só o dono responde clientes, pelo app WhatsApp Business.
Isso é uma trava no código: o robô só manda mensagem para telefones de ADM ou motorista
ativos (Mais › Equipe), nunca para cliente.

## Rodar no computador (para testar)

Precisa do Node.js 22.13 ou mais novo.

```bash
npm install
cp .env.example .env   # opcional
npm start              # abre em http://localhost:3000
npm test
```

No primeiro acesso o painel pede o cadastro do dono. Depois, em **Mais › Equipe**, adicione os
motoristas com o número de WhatsApp de cada um. Em **Mais › Testar o robô** dá para conversar
com o robô sem o WhatsApp configurado.

## Colocar no ar

O sistema precisa ficar num servidor com **https** e **disco que não se apaga** (o banco e as
fotos ficam na pasta `DATA_DIR`). Serve qualquer serviço que rode Docker com volume persistente
(Railway, Render, Fly.io) ou uma VPS. O `Dockerfile` já está pronto e guarda os dados em `/data`.

Para o Google Cloud grátis (banco e fotos guardados de verdade), veja o passo a passo em
[`deploy/google-cloud/README.md`](deploy/google-cloud/README.md).

## Ligar o WhatsApp (API oficial da Meta)

1. Em [developers.facebook.com](https://developers.facebook.com), crie um app do tipo **Business** e adicione o produto **WhatsApp**.
2. Cadastre o número que será do robô (um chip novo; ele não pode estar em uso no app WhatsApp comum).
3. Copie o **Phone number ID** para `WHATSAPP_PHONE_NUMBER_ID` e gere um **token permanente** (usuário do sistema no Business Manager) para `WHATSAPP_TOKEN`.
4. Em **App settings › Basic**, copie o **App secret** para `WHATSAPP_APP_SECRET`.
5. Em **WhatsApp › Configuration › Webhook**, use a URL `https://SEU-ENDERECO/webhook/whatsapp`, o mesmo texto de `WHATSAPP_VERIFY_TOKEN`, e assine o campo **messages**.

A Meta cobra por conversa iniciada pela empresa; as respostas do robô às mensagens da equipe
ficam dentro da janela de 24 horas e normalmente não são cobradas como conversa nova.

## Ligar o SMS (Twilio), para quem da equipe não usa WhatsApp

O Jay também atende por SMS comum, com os mesmos comandos, texto livre, fotos (MMS), áudio e PDF.
Só para quem está em **Menu › Equipe**: cliente que mandar SMS não recebe resposta.
Os avisos (fila, cobrança, aviso da manhã) vão pelo canal que a pessoa usou por último.

1. Crie a conta em [twilio.com](https://www.twilio.com) e compre um número americano com SMS e MMS (~US$ 1,15/mês).
2. Em **Messaging › Regulatory Compliance**, faça o registro **A2P 10DLC** (marca da empresa + campanha
   "mensagens para funcionários"). Sem isso as operadoras bloqueiam as mensagens. Leva de alguns dias a ~3 semanas.
3. No Render, preencha `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` (página inicial do Console) e `TWILIO_NUMERO` (+1...).
   Se usar um Messaging Service, pode pôr `TWILIO_MESSAGING_SERVICE_SID` no lugar do número.
4. No número (Phone Numbers › Active numbers › Messaging), em **A message comes in**, ponha
   `https://SEU-ENDERECO/webhook/sms` (método POST).
5. Cada pessoa manda um SMS qualquer (ex.: *oi*) para o número do Jay uma vez.

Custo: ~US$ 0,008 por pedaço de SMS mais taxa das operadoras (~US$ 0,003). Texto com acento ou emoji
vai em pedaços de 70 letras, então uma resposta comum do Jay sai uns US$ 0,03 a 0,06. `SMS=off` desliga.

## Configurações (.env)

Veja [.env.example](.env.example). As principais: `PRICE_BASE`, `PRICE_PER_MILE`, `ZELLE_NAME`,
`ZELLE_CONTACT`, `MODULES`, `TIME_ZONE` e as do WhatsApp.

## Estrutura

```
src/
  core/        núcleo: equipe, contatos, serviços e o "cérebro" do robô
  modules/     vin, fotos, pagamentos, despesas, whatsapp, planilha, manutencao, invoice, empresas, comissao
  lib/daily.js aviso da manhã (junta os alertas dos módulos)
  app.js       junta núcleo + módulos ligados
public/        painel (abre no navegador do celular, dá para instalar na tela inicial)
test/          testes automáticos (npm test)
```
