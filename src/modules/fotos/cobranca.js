// Texto de cobrança pronto ao fim do serviço (pedido do dono 03/12):
// fotos do depois (link), cliente, valor e o Zelle para receber. Em inglês, para o cliente.
// Quando o serviço é marcado como Entregue, o Jay manda esse texto SÓ para o dono no WhatsApp,
// mesmo com o Jay em silêncio (exceção, como a do VIN). O dono encaminha ao cliente.
// COBRANCA_WHATSAPP=off desliga o envio automático (o Claude continua gerando o texto).
import { formatMoney, formatPhone } from '../../lib/util.js';

// Zelle da Towing VIP LLC (invoice que o dono mandou em 15/10).
const VIP_ZELLE = { zelle: '(689) 250-2723', zelleName: 'Towing VIP LLC' };

function vehicleName(service) {
  let info = service.vin_info;
  if (typeof info === 'string') {
    try {
      info = JSON.parse(info);
    } catch {
      info = null;
    }
  }
  const fromVin = info ? [info.year, info.make, info.model].filter(Boolean).join(' ') : '';
  return fromVin || service.vehicle || '';
}

// Zelle da empresa do motorista do serviço (J&J usa os dados da invoice; VIP o dela).
function zelleFor(ctx, service) {
  const firm = service.driver_id ? ctx.db.prepare('SELECT firm FROM users WHERE id = ?').get(service.driver_id)?.firm : null;
  if (firm === 'vip') return VIP_ZELLE;
  const c = ctx.api.invoice?.getCompany?.() || {};
  const zelle = c.zelle || ctx.config.zelle?.contact || '';
  return zelle ? { zelle, zelleName: c.zelleName || ctx.config.zelle?.name || c.name || '' } : null;
}

// Devolve { text, afterCount, link } — text é o que vai para o cliente.
export function cobrancaText(ctx, service) {
  const first = String(service.contact_name || '').trim().split(/\s+/)[0] || '';
  const vehicle = vehicleName(service);
  const afterCount = ctx.db
    .prepare("SELECT COUNT(*) AS n FROM photos WHERE service_id = ? AND kind = 'depois' AND COALESCE(origin, '') <> 'caixa'")
    .get(service.id).n;
  const link = afterCount ? ctx.api.fotos?.afterLink(service.id) || '' : '';
  const price = service.price_cents || 0;
  const b = ctx.api.pagamentos ? ctx.api.pagamentos.balance(service) : { received_cents: 0, to_receive_cents: 0, open_cents: price };
  const due = b.open_cents;
  const z = zelleFor(ctx, service);

  const lines = [`Hi${first ? ` ${first}` : ''}! Your vehicle${vehicle ? ` (${vehicle})` : ''} has been delivered. ✅`];
  if (link) lines.push('', `Photos after delivery:`, link);
  if (price > 0) {
    lines.push('');
    if (due === 0 && b.to_receive_cents === 0) {
      lines.push(`Service: ${formatMoney(price)} – PAID. Thank you!`);
    } else if (b.received_cents > 0) {
      lines.push(`Service: ${formatMoney(price)}`, `Paid: ${formatMoney(b.received_cents)}`, `Balance due: ${formatMoney(due)}`);
    } else {
      lines.push(`Service: ${formatMoney(price)}`);
    }
    if (due > 0 && z) lines.push('', `Zelle: ${z.zelle}`, `Name: ${z.zelleName}`);
  }
  lines.push('', 'Thank you for your business!');
  return { text: lines.join('\n'), afterCount, link, due_cents: due, price_cents: price };
}

// Primeira mensagem para o dono (em português), antes do texto para encaminhar.
export function cobrancaHeader(ctx, service, info) {
  const who = [service.contact_name, service.contact_phone ? formatPhone(service.contact_phone) : ''].filter(Boolean).join(' · ') || 'sem cliente';
  const avisos = [];
  if (!info.afterCount) avisos.push('⚠️ Ainda sem fotos do depois.');
  if (!info.price_cents) avisos.push('⚠️ Serviço sem valor.');
  return [`🏁 Serviço #${service.id} entregue (${who}).`, 'Texto pronto abaixo: é só encaminhar ao cliente.', ...avisos].join('\n');
}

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
      for (const o of owners) {
        await ctx.send(o.phone, cobrancaHeader(ctx, fresh, info), { excecao: true });
        await ctx.send(o.phone, info.text, { excecao: true });
      }
    } catch (err) {
      ctx.log?.(`Não consegui mandar o texto de cobrança do serviço #${service.id}`, err);
    }
  }, delay);
  timer.unref?.();
  return [];
}
