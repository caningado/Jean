// Ferramentas do Claude para o MOTORISTA (pedido do Jean 12/12).
// O motorista liga o conector na conta dele do Claude e entra com o mesmo telefone e PIN do painel.
// Regras, todas garantidas aqui no servidor (não dependem da IA obedecer):
// - Só os serviços DELE: tudo passa por services.byRef(user, ...), que não acha serviço de outro motorista.
// - Nunca sai o número de dentro do serviço: ele vê o número do dia dele (1, 2, 3...) e, a partir
//   de 2027, o código embaralhado. Nada de clientes, preços sugeridos, equipe, caixa do Jay ou relatórios.
// - Criar serviço (pedido do Jean 29/12): entra sempre na fila DELE, como no painel. Não existe campo de
//   motorista, e a resposta não conta nada do cadastro de clientes.
// - As ações passam pelas MESMAS regras do painel (ctx.api.servicos / pagamentos) e ficam no histórico
//   como feitas pelo Claude.
import { z } from 'zod';
import { formatMoney, formatPhone } from '../../lib/util.js';
import { mapLink } from '../../lib/validate.js';
import { applyAction } from '../voz/index.js';
import { SOURCE, logAction, statusText, payInfo, payText, checkVinArg, safe, ok, fail } from './tools.js';

export const INSTRUCTIONS_MOTORISTA = `Sistema do guincho Towing J&J. Você está ajudando um MOTORISTA, que usa por voz, dirigindo. Fale sempre em português do Brasil, curto e simples.
Regras:
- O motorista só vê os serviços dele. Cada serviço tem o número do dia dele (1, 2, 3...); fale sempre por esse número.
- Ele pode criar serviço com criar_meu_servico; o serviço entra na fila dele. Pergunte o que faltar (cliente, retirada, destino, carro e preço). Para passar serviço a outro motorista ou cancelar, ele fala com o escritório.
- Antes de criar serviço, mudar a situação ou registrar pagamento, repita o que vai fazer e só chame a ferramenta depois que ele confirmar.
- Para navegar, mostre o link do Google Maps como link clicável.
- Não invente endereço, telefone, valor nem VIN. Se faltar, diga que é para falar com o escritório.`;

// Como o motorista chama o serviço: o número do dia dele; sem isso, o código (só nos de 2027 em diante).
function refOf(s) {
  if (s.driver_seq) return String(s.driver_seq);
  return s.codigo && s.codigo !== String(s.id) ? s.codigo : '–';
}

function dayOf(ctx, s) {
  const day = s.driver_ref_day || '';
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: ctx.config.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  if (!day) return '';
  return day === today ? 'hoje' : day.split('-').reverse().slice(0, 2).join('/');
}

function lineOf(ctx, s) {
  const p = payInfo(ctx, s);
  return [
    `Nº ${refOf(s)}${dayOf(ctx, s) ? ` (${dayOf(ctx, s)})` : ''}`,
    statusText(s),
    s.contact_name || 'sem cliente',
    s.vehicle,
    [s.pickup, s.dropoff].filter(Boolean).join(' → '),
    s.price_cents != null ? (s.price_cents === 0 ? 'Free' : formatMoney(s.price_cents)) : null,
    p ? payText(p, s) : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

// O serviço que o motorista falou, só se for dele. Não diz se existe serviço de outro com esse número.
function myService(ctx, user, numero) {
  const ref = String(numero ?? '').trim().replace(/^#/, '');
  const s = ref ? ctx.data.services.byRef(user, ref) : undefined;
  if (!s || s.driver_id !== user.id) {
    const e = new Error(`Não achei o seu serviço nº ${ref}. Peça a lista com meus_servicos.`);
    e.status = 404;
    throw e;
  }
  return s;
}

export function registerDriverTools(server, ctx, user) {
  const { data } = ctx;
  const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const CONFIRM = 'Antes de chamar, repita para o motorista o que vai fazer e só chame depois que ele confirmar.';
  const NUMERO = z.union([z.string(), z.number().int()]).describe('Número do dia do serviço (1, 2, 3...), como aparece em meus_servicos');

  server.registerTool(
    'meus_servicos',
    {
      title: 'Meus serviços',
      description: 'Lista os serviços do motorista: os que estão na fila dele, em andamento e os entregues hoje.',
      inputSchema: { entregues_hoje: z.boolean().optional().describe('Mostrar também os entregues hoje (padrão: sim)') },
      annotations: read,
    },
    safe(ctx, async ({ entregues_hoje = true }) => {
      const mine = data.services.list({ driverId: user.id, hideCancelled: true, limit: 200 });
      const abertos = mine.filter((s) => ['pendente', 'aberto'].includes(s.status));
      const feitos = entregues_hoje ? mine.filter((s) => s.status === 'concluido' && dayOf(ctx, s) === 'hoje') : [];
      const order = (a, b) => (b.driver_ref_day || '').localeCompare(a.driver_ref_day || '') || (a.driver_seq || 1e9) - (b.driver_seq || 1e9);
      const out = [];
      out.push(abertos.length ? `Seus serviços abertos (${abertos.length}):` : 'Você não tem serviço na fila nem em andamento.');
      for (const s of abertos.sort(order)) out.push(`- ${lineOf(ctx, s)}`);
      if (feitos.length) {
        out.push('', `Entregues hoje (${feitos.length}):`);
        for (const s of feitos.sort(order)) out.push(`- ${lineOf(ctx, s)}`);
      }
      logAction(ctx, user, null, 'meus_servicos', {});
      return ok(out.join('\n'));
    })
  );

  server.registerTool(
    'ver_meu_servico',
    {
      title: 'Ver serviço',
      description: 'Mostra um serviço do motorista: cliente, telefone, retirada, destino (com link do mapa), carro, placa, VIN, observações, valor e o que falta receber.',
      inputSchema: { numero: NUMERO },
      annotations: read,
    },
    safe(ctx, async ({ numero }) => {
      const s = myService(ctx, user, numero);
      const out = [`Serviço nº ${refOf(s)}${dayOf(ctx, s) ? ` (${dayOf(ctx, s)})` : ''} · ${statusText(s)}`];
      if (s.contact_name || s.contact_phone) out.push(`Cliente: ${[s.contact_name, s.contact_phone ? formatPhone(s.contact_phone) : ''].filter(Boolean).join(' · ')}`);
      if (s.pickup) out.push(`Retirada: ${s.pickup}`, `Mapa: ${mapLink(s.pickup)}`);
      if (s.dropoff) out.push(`Destino: ${s.dropoff}`, `Mapa: ${mapLink(s.dropoff)}`);
      if (s.vehicle || s.plate) out.push(`Carro: ${[s.vehicle, s.plate].filter(Boolean).join(' · ')}`);
      if (s.vin) out.push(`VIN: ${s.vin}`);
      if (s.scheduled_at && ctx.api.agenda) out.push(`Agendado: ${ctx.api.agenda.format(s.scheduled_at)}`);
      if (s.notes) out.push(`Observações: ${s.notes}`);
      if (s.price_cents != null) out.push(`Valor: ${s.price_cents === 0 ? 'Free' : formatMoney(s.price_cents)}`);
      const p = payInfo(ctx, s);
      if (p) out.push(`Pagamento: ${payText(p, s)}`);
      const photos = ctx.api.fotos?.list(s.id) || [];
      if (photos.length) out.push(`Fotos no serviço: ${photos.length}`);
      logAction(ctx, user, s.id, 'ver_meu_servico', {});
      return ok(out.join('\n'));
    })
  );

  server.registerTool(
    'criar_meu_servico',
    {
      title: 'Criar serviço',
      description: `Cria um serviço de guincho para o próprio motorista; entra na fila dele. ${CONFIRM} Precisa de: cliente (nome e/ou telefone), retirada, destino, veículo (marca e modelo, ou VIN) e preço. Se faltar algo, a ferramenta diz o que falta e não cria nada.`,
      inputSchema: {
        cliente_nome: z.string().optional(),
        cliente_telefone: z.string().optional().describe('Com código de área, ex.: 508 555 0123'),
        marca: z.string().optional(),
        modelo: z.string().optional(),
        ano: z.string().optional(),
        cor: z.string().optional(),
        placa: z.string().optional(),
        vin: z.string().optional().describe('VIN de 17 caracteres'),
        vin_conferido: z.boolean().optional().describe('true só se o motorista confirmou um VIN cujo dígito verificador não bateu'),
        retirada: z.string().optional().describe('Endereço, coordenadas, link de mapa ou apelido de endereço de onde pegar o carro'),
        destino: z.string().optional().describe('Endereço de entrega, ou apelido de endereço'),
        endereco_conferido: z.boolean().optional().describe('true se o motorista confirmou o endereço do jeito que está, quando o mapa não achou'),
        preco: z.union([z.number(), z.string()]).optional().describe('Preço em dólares, ex.: 180, ou "free"'),
        forma_pagamento: z.string().optional().describe('Forma de pagamento combinada (Zelle, dinheiro, cartão, cheque)'),
        observacoes: z.string().optional(),
        mesmo_incompleto: z.boolean().optional().describe('true só se o motorista mandou criar mesmo faltando dados'),
      },
      annotations: write,
    },
    safe(ctx, async (a) => {
      const text = (v) => (v == null ? '' : String(v).trim());
      const missing = [];
      if (!text(a.cliente_nome) && !text(a.cliente_telefone)) missing.push('cliente (nome ou telefone)');
      if (!text(a.retirada)) missing.push('endereço de retirada');
      if (!text(a.destino)) missing.push('endereço de entrega');
      if (!text(a.marca) && !text(a.modelo) && !text(a.vin)) missing.push('veículo (marca e modelo)');
      if (!text(a.preco)) missing.push('preço');
      if (!text(a.retirada)) return ok(`Não criei. Falta: ${missing.join(', ')}. O endereço de retirada é obrigatório no sistema.`);
      if (missing.length && !a.mesmo_incompleto) return ok(`Não criei ainda. Falta: ${missing.join(', ')}. Pergunte ao motorista, ou chame de novo com mesmo_incompleto = true se ele mandar criar assim.`);
      const vin = checkVinArg(ctx, a.vin, a.vin_conferido, 'o motorista');
      const notes = [text(a.observacoes), text(a.forma_pagamento) ? `Pagamento combinado: ${text(a.forma_pagamento)}` : ''].filter(Boolean).join('\n') || null;
      // Só campos escolhidos aqui: sem motorista e sem id de cliente. Quem não é dono cria sempre para si (createService).
      const { status, service } = await ctx.api.servicos.create(user, {
        contact_name: a.cliente_nome,
        contact_phone: a.cliente_telefone,
        pickup: a.retirada,
        dropoff: a.destino,
        vehicle: [a.ano, a.marca, a.modelo, a.cor].map(text).filter(Boolean).join(' ') || undefined,
        plate: a.placa,
        vin: vin || undefined,
        price: a.preco == null ? undefined : String(a.preco),
        notes,
        address_ok: a.endereco_conferido || undefined,
      });
      // A trava de toque duplo olha os serviços de todos: se o igual é de outra pessoa, não mostra nada dele.
      if (service.driver_id !== user.id) return fail('Não criei: já existe um serviço igual, criado agora há pouco. Fale com o escritório.');
      if (status === 200) return ok(`Esse serviço já tinha sido criado agora há pouco: nº ${refOf(service)}.`);
      if (vin) await ctx.api.vin.save(service, vin);
      logAction(ctx, user, service.id, 'criar_meu_servico', { args: a }, 'criado_servico');
      if (vin) logAction(ctx, user, service.id, 'vin', { vin }, 'vin_salvo');
      const s = data.services.get(service.id);
      // Cliente: repete só o que o motorista falou, nunca o que já estava no cadastro.
      const out = [`Serviço nº ${refOf(s)} criado e na sua fila.`, `Cliente: ${[text(a.cliente_nome), text(a.cliente_telefone)].filter(Boolean).join(' · ') || 'sem cliente'}`];
      if (s.vehicle || s.plate) out.push(`Carro: ${[s.vehicle, s.plate].filter(Boolean).join(' · ')}`);
      out.push(`Retirada: ${s.pickup}`, `Mapa: ${mapLink(s.pickup)}`);
      if (s.dropoff) out.push(`Destino: ${s.dropoff}`, `Mapa: ${mapLink(s.dropoff)}`);
      if (s.price_cents != null) out.push(`Valor: ${s.price_cents === 0 ? 'Free' : formatMoney(s.price_cents)}`);
      return ok(out.join('\n'));
    })
  );

  server.registerTool(
    'atualizar_meu_status',
    {
      title: 'Atualizar situação',
      description: `Muda a situação de um serviço do motorista: comecar, peguei_o_carro, indo_entregar ou entregue. ${CONFIRM} Para cancelar, ele precisa falar com o escritório.`,
      inputSchema: { numero: NUMERO, acao: z.enum(['comecar', 'peguei_o_carro', 'indo_entregar', 'entregue']) },
      annotations: write,
    },
    safe(ctx, async ({ numero, acao }) => {
      const s = myService(ctx, user, numero);
      const map = { comecar: 'iniciar_servico', peguei_o_carro: 'peguei_o_carro', indo_entregar: 'indo_entregar', entregue: 'finalizar_servico' };
      let result;
      if (ctx.has('voz')) result = applyAction(ctx, user, s, map[acao], { confirm: true, source: SOURCE });
      else {
        const status = { comecar: 'aberto', peguei_o_carro: 'aberto', indo_entregar: 'aberto', entregue: 'concluido' }[acao];
        result = s.status === status && acao !== 'comecar' ? { updated: s, notices: [] } : ctx.api.servicos.change(user, s, { status });
      }
      logAction(ctx, user, s.id, 'atualizar_meu_status', { acao }, ctx.has('voz') ? null : map[acao]);
      const updated = data.services.get(s.id);
      // Avisos das regras (ex.: fila) podem citar o número de dentro: para o motorista, só o texto principal.
      const notices = (result.notices || [])
        .map((n) => (typeof n === 'string' ? n : n.text || ''))
        .filter((n) => n && !/#\d/.test(n));
      return ok([`Serviço nº ${refOf(updated)}: ${statusText(updated)}.`, ...notices].join('\n'));
    })
  );

  if (ctx.api.pagamentos) {
    server.registerTool(
      'registrar_meu_pagamento',
      {
        title: 'Registrar pagamento recebido',
        description: `Registra o pagamento que o motorista recebeu do cliente: zelle, dinheiro, cartao ou cheque. Sem valor, registra o que falta. ${CONFIRM}`,
        inputSchema: {
          numero: NUMERO,
          forma: z.enum(['zelle', 'dinheiro', 'cartao', 'cheque']),
          valor: z.union([z.number(), z.string()]).optional().describe('Valor em dólares; sem valor = o que falta'),
        },
        annotations: write,
      },
      safe(ctx, async (a) => {
        const s = myService(ctx, user, a.numero);
        if (s.status === 'cancelado') return fail('Esse serviço está cancelado.');
        const left = ctx.api.pagamentos.balance(s).open_cents;
        let cents;
        if (a.valor == null || a.valor === '') {
          if (!left) return fail(s.price_cents == null ? 'O serviço não tem valor. Diga quanto recebeu.' : 'Esse serviço não tem nada faltando para pagar.');
          cents = left;
        } else {
          const n = Number(String(a.valor).replace(/[$,\s]/g, ''));
          if (!Number.isFinite(n) || n <= 0 || n > 20000) return fail('Valor inválido.');
          cents = Math.round(n * 100);
        }
        const payment = ctx.api.pagamentos.add({ serviceId: s.id, amountCents: cents, method: a.forma, payer: null, userId: user.id });
        await ctx.api.pagamentos.notify([{ service: s, payment }], user.id);
        logAction(ctx, user, s.id, 'registrar_meu_pagamento', { valor: cents / 100, forma: a.forma }, 'pagamento');
        const fresh = data.services.get(s.id);
        return ok(`Pagamento de ${formatMoney(cents)} (${ctx.api.pagamentos.methods[a.forma]}) registrado no serviço nº ${refOf(fresh)}. Situação: ${payText(payInfo(ctx, fresh), fresh)}.`);
      })
    );
  }
}
