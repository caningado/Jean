// Texto de cobrança pronto ao fim do serviço (pedido do dono 03/12):
// fotos do depois (link), cliente, valor e o Zelle para receber. Em português (dono 03/12).
// Quando o serviço é marcado como Entregue, o Jay manda esse texto SÓ para o dono no WhatsApp,
// mesmo com o Jay em silêncio (exceção, como a do VIN). O dono encaminha ao cliente.
// COBRANCA_WHATSAPP=off desliga o envio automático (o Claude continua gerando o texto).
import { formatMoney, formatPhone } from '../../lib/util.js';

// Sempre o Zelle do dono (dados da invoice da J&J), mesmo em serviço da VIP (dono 03/12).
export function zelleFor(ctx) {
  const c = ctx.api.invoice?.getCompany?.() || {};
  const zelle = c.zelle || ctx.config.zelle?.contact || '';
  return zelle ? { zelle, zelleName: c.zelleName || ctx.config.zelle?.name || c.name || '' } : null;
}

// Devolve { text, afterCount, link } — text é o que vai para o cliente (texto ditado pelo dono 03/12).
// comLink: false = as fotos vão como imagens logo abaixo do texto (WhatsApp), sem o link.
export function cobrancaText(ctx, service, { comLink = true } = {}) {
  const first = String(service.contact_name || '').trim().split(/\s+/)[0] || '';
  const afterCount = ctx.db
    .prepare("SELECT COUNT(*) AS n FROM photos WHERE service_id = ? AND kind = 'depois' AND COALESCE(origin, '') <> 'caixa'")
    .get(service.id).n;
  const link = afterCount ? ctx.api.fotos?.afterLink(service.id) || '' : '';
  const price = service.price_cents || 0;
  const b = ctx.api.pagamentos ? ctx.api.pagamentos.balance(service) : { received_cents: 0, to_receive_cents: 0, open_cents: price };
  const due = b.open_cents;
  const z = zelleFor(ctx);
  const empresa = companyName(ctx);

  const lines = [`Olá${first ? `, ${first}` : ''}! Seu veículo foi entregue com segurança no destino.`];
  if (link && !comLink) lines.push('As fotos da entrega estão logo abaixo.');
  else if (link) lines.push('As fotos da entrega estão neste link:', link);
  if (price > 0) {
    lines.push('');
    if (due === 0 && b.to_receive_cents === 0) {
      lines.push(`Valor do serviço: ${formatMoney(price)} – PAGO.`);
    } else if (b.received_cents > 0) {
      lines.push(`Valor do serviço: ${formatMoney(price)}`, `Já pago: ${formatMoney(b.received_cents)}`, `Falta pagar: ${formatMoney(due)}`);
    } else {
      lines.push(`Valor do serviço: ${formatMoney(price)}`);
    }
    if (due > 0 && z) lines.push(`Pagamento via Zelle para ${empresa}: ${z.zelle}`);
  }
  lines.push('', `Obrigado por escolher a ${empresa}. Estamos à disposição sempre que precisar.`);
  return { text: lines.join('\n'), afterCount, link, due_cents: due, price_cents: price };
}

// "Towing J&J LLC" → "Towing J&J" (como o dono fala).
export function companyName(ctx) {
  const c = ctx.api.invoice?.getCompany?.() || {};
  return String(c.zelleName || c.name || ctx.config.companyName || 'Towing J&J').replace(/,?\s+LLC\.?$/i, '').trim();
}

// Primeira mensagem para o dono (em português), antes do texto para encaminhar.
export function cobrancaHeader(ctx, service, info) {
  const who = [service.contact_name, service.contact_phone ? formatPhone(service.contact_phone) : ''].filter(Boolean).join(' · ') || 'sem cliente';
  const avisos = [];
  if (!info.afterCount) avisos.push('⚠️ Ainda sem fotos do depois.');
  if (!info.price_cents) avisos.push('⚠️ Serviço sem valor.');
  return [`🏁 Serviço #${ctx.data.services.code(service)} entregue (${who}).`, 'Fotos e texto prontos abaixo: é só encaminhar ao cliente.', ...avisos].join('\n');
}

// Mais que isso, as outras ficam no link do texto.
const MAX_FOTOS = 10;

const OFF = ['off', '0', 'nao', 'não', 'false'];

// Chamado pelo núcleo quando o serviço passa para Entregue.
export function afterDone({ ctx, service }) {
  if (OFF.includes(String(process.env.COBRANCA_WHATSAPP || '').trim().toLowerCase())) return [];
  if (!ctx.send) return [];
  const owners = ctx.db.prepare("SELECT phone FROM users WHERE active = 1 AND role = 'dono'").all();
  if (!owners.length) return [];
  // Espera um pouco: a última foto do depois pode estar chegando junto com o "Entregue".
  const delay = Number(process.env.COBRANCA_ESPERA_MS ?? 60000);
  const timer = setTimeout(async () => {
    try {
      const fresh = ctx.data.services.get(service.id);
      if (!fresh || fresh.status !== 'concluido') return;
      const info = cobrancaText(ctx, fresh);
      // Primeiro o texto, depois as fotos do depois "logo abaixo", como imagens sem legenda
      // (a Meta baixa pelo mesmo link público). Sem aviso e sem número do serviço (dono 03/12).
      const fotos = info.link && ctx.sendImageLink && info.afterCount <= MAX_FOTOS ? Array.from({ length: info.afterCount }, (_, n) => `${info.link}/${n + 1}.jpg`) : [];
      for (const o of owners) {
        await ctx.send(o.phone, fotos.length ? cobrancaText(ctx, fresh, { comLink: false }).text : info.text, { excecao: true });
        let falhou = false;
        for (const [n, url] of fotos.entries()) {
          try {
            await ctx.sendImageLink(o.phone, url, '', { excecao: true });
          } catch (err) {
            falhou = true;
            ctx.log?.(`Não consegui mandar a foto ${n + 1} do serviço #${fresh.id}`, err);
          }
        }
        // Alguma foto não foi: manda o link das fotos para não ficar faltando.
        if (falhou) await ctx.send(o.phone, `As fotos da entrega também estão neste link:\n${info.link}`, { excecao: true });
      }
    } catch (err) {
      ctx.log?.(`Não consegui mandar o texto de cobrança do serviço #${service.id}`, err);
    }
  }, delay);
  timer.unref?.();
  return [];
}
