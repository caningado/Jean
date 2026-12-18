// Lista de pendências em PDF (uso interno, em português): quem deve, quanto e de qual serviço.
import { startDoc, drawLetterhead, drawFooter, amount, usd, RED, DARK, GRAY, LINE, SOFT } from '../invoice/pdf.js';
import { formatPhone } from '../../lib/util.js';

const shortDate = (day) => {
  const [y, m, d] = day.split('-');
  return `${d}/${m}/${y.slice(2)}`;
};

// list: itens de pendingList com `day` (AAAA-MM-DD); showIds: só o ADM vê o nº do serviço.
export function renderPendingList({ company, logo, list, today, search, showIds, picked = false }) {
  const { doc, done } = startDoc('Pendências', company);
  doc.options.bufferPages = true;
  const L = 50;
  const R = doc.page.width - 50;
  const W = R - L;
  const BOTTOM = doc.page.height - 80;
  const owed = list.reduce((t, s) => t + s.open_cents, 0);
  const insurers = list.reduce((t, s) => t + s.to_receive_cents, 0);

  // Cabeçalho completo (logo, empresa, título, cliente, data/serviços/total) em TODAS as páginas
  // (pedido do dono 18/12), com "Página X de N" embaixo do total.
  const firm = list.length && list.every((s) => s.company_id && s.company_id === list[0].company_id) ? list[0].company_name : null;
  const one = !firm && list.length && list.every((s) => s.contact_id && s.contact_id === list[0].contact_id) ? list[0] : null;
  const pageLabelY = [];
  const top = () => {
    let y = drawLetterhead(doc, company, logo);
    doc.rect(L, y, W, 2).fill(RED);
    y += 14;
    doc.font('Helvetica-Bold').fontSize(24).fillColor(DARK).text('PENDÊNCIAS', L, y);
    // Um cliente só (ex.: busca pelo final do celular): o nome e o celular vão no título.
    if (firm) {
      doc.font('Helvetica-Bold').fontSize(12).fillColor(DARK).text(firm, L, doc.y + 2);
    } else if (one) {
      doc.font('Helvetica-Bold').fontSize(12).fillColor(DARK).text(one.contact_name || '', L, doc.y + 2);
      if (one.contact_phone) doc.font('Helvetica').fontSize(10).fillColor(GRAY).text(formatPhone(one.contact_phone), L, doc.y + 1);
    } else {
      doc.font('Helvetica').fontSize(10).fillColor(GRAY).text(picked ? 'Serviços escolhidos' : search ? `Busca: "${search}"` : 'Todos os serviços com valor a receber', L, doc.y + 2);
    }
    const titleBottom = doc.y;
    let my = y + 2;
    for (const [k, v] of [
      ['Data', shortDate(today)],
      ['Serviços', String(list.length)],
      ['Clientes devem', usd(owed)],
      ...(insurers ? [['Seguradoras', usd(insurers)]] : []),
    ]) {
      doc.font('Helvetica').fontSize(9.5).fillColor(GRAY).text(k, R - 230, my, { width: 100 });
      doc.font('Helvetica-Bold').fontSize(9.5).fillColor(DARK).text(v, R - 130, my, { width: 130, align: 'right' });
      my += 15;
    }
    // Espaço reservado para "Página X de N", escrito no fim (quando já se sabe o total).
    pageLabelY.push(my);
    return Math.max(titleBottom, my + 15) + 16;
  };
  let y = top();

  const cols = [
    { title: 'DATA', x: L + 8, w: 46 },
    { title: 'CLIENTE', x: L + 56, w: 150 },
    { title: 'VEÍCULO', x: L + 210, w: 120 },
    { title: 'VALOR', x: R - 186, w: 56, align: 'right' },
    { title: 'PAGO', x: R - 126, w: 56, align: 'right' },
    { title: 'FALTA', x: R - 66, w: 58, align: 'right' },
  ];
  const header = () => {
    doc.rect(L, y, W, 22).fill(RED);
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#FFFFFF');
    for (const c of cols) doc.text(c.title, c.x, y + 7, { width: c.w, align: c.align || 'left', lineBreak: false });
    y += 22;
  };
  const need = (h, withHeader = true) => {
    if (y + h <= BOTTOM) return;
    drawFooter(doc, company, 'Pendências');
    doc.addPage();
    y = top();
    if (withHeader) header();
  };

  header();
  if (!list.length) {
    doc.font('Helvetica').fontSize(10).fillColor(GRAY).text('Nada pendente.', L + 8, y + 12);
    y += 36;
  }
  list.forEach((s, i) => {
    // Empresa: nome da empresa e, embaixo, quem pediu. Se a lista é toda de uma empresa,
    // o nome dela fica só no título e a linha mostra quem pediu (pedido do Caningado 22/10).
    const requester = s.contact_name && s.contact_name !== s.company_name ? s.contact_name : '';
    const who = firm
      ? [requester ? `Pedido por ${requester}` : '–', s.contact_phone ? formatPhone(s.contact_phone) : ''].filter(Boolean)
      : s.company_name
        ? [s.company_name, requester ? `Pedido por ${requester}` : ''].filter(Boolean)
        : [s.contact_name || '–', s.contact_phone ? formatPhone(s.contact_phone) : ''].filter(Boolean);
    const extra = [s.vin ? `VIN ${s.vin}` : '', s.to_receive_cents ? `${s.payer || 'Seguradora'}: ${usd(s.to_receive_cents)}` : ''].filter(Boolean);
    // Nome do carro comprido quebra a linha: o VIN vai embaixo dele, sem encavalar.
    const carText = s.vehicle || '–';
    const carH = doc.font('Helvetica').fontSize(9).heightOfString(carText, { width: cols[2].w });
    const carBlock = carH + extra.length * 11;
    const leftBlock = Math.max(who.length, showIds ? 2 : 1) * 11;
    const block = Math.max(carBlock, leftBlock);
    // Pagamentos parciais já feitos, com a data (pedido do Caningado 21/10).
    const paid = s.paid_list || [];
    const h = 14 + block + (paid.length ? 4 + paid.length * 11 : 0);
    need(h);
    if (i % 2 === 1) doc.rect(L, y, W, h).fill(SOFT);
    const ty = y + 7;
    doc.font('Helvetica').fontSize(9).fillColor(DARK).text(shortDate(s.day), cols[0].x, ty, { width: cols[0].w, lineBreak: false });
    if (showIds) doc.fontSize(8).fillColor(GRAY).text(`#${s.id}`, cols[0].x, ty + 11, { width: cols[0].w, lineBreak: false });
    doc.font(firm ? 'Helvetica' : 'Helvetica-Bold').fontSize(9).fillColor(DARK).text(who[0], cols[1].x, ty, { width: cols[1].w, lineBreak: false, ellipsis: true });
    if (who[1]) doc.font('Helvetica').fontSize(8).fillColor(GRAY).text(who[1], cols[1].x, ty + 11, { width: cols[1].w, lineBreak: false });
    doc.font('Helvetica').fontSize(9).fillColor(DARK).text(carText, cols[2].x, ty, { width: cols[2].w });
    let cy = ty + carH;
    for (const line of extra) {
      doc.font('Helvetica').fontSize(8).fillColor(GRAY).text(line, cols[2].x, cy, { width: cols[2].w, lineBreak: false, ellipsis: true });
      cy += 11;
    }
    doc.font('Helvetica').fontSize(9).fillColor(DARK).text(amount(s.price_cents), cols[3].x, ty, { width: cols[3].w, align: 'right', lineBreak: false });
    doc.fillColor(GRAY).text(s.received_cents ? amount(s.received_cents) : '–', cols[4].x, ty, { width: cols[4].w, align: 'right', lineBreak: false });
    doc.font('Helvetica-Bold').fillColor(s.open_cents ? DARK : GRAY).text(s.open_cents ? amount(s.open_cents) : '–', cols[5].x, ty, { width: cols[5].w, align: 'right', lineBreak: false });
    let py = ty + block + 4;
    for (const p of paid) {
      doc.font('Helvetica').fontSize(8).fillColor('#15803D').text(`Pago em ${shortDate(p.day)} · ${p.method}${p.payer ? ` (${p.payer})` : ''}`, cols[1].x, py, { width: cols[3].x - cols[1].x, lineBreak: false, ellipsis: true });
      doc.text(amount(p.amount_cents), cols[4].x, py, { width: cols[4].w, align: 'right', lineBreak: false });
      py += 11;
    }
    y += h;
  });

  need(50, false);
  doc.moveTo(L, y).lineTo(R, y).lineWidth(1).strokeColor(LINE).stroke();
  y += 12;
  const tx = R - 230;
  doc.rect(tx - 10, y, R - tx + 10, 32).fill(RED);
  doc.font('Helvetica-Bold').fontSize(12).fillColor('#FFFFFF').text('TOTAL QUE FALTA', tx, y + 10, { width: 150, lineBreak: false });
  doc.text(usd(owed), R - 110, y + 10, { width: 100, align: 'right', lineBreak: false });

  drawFooter(doc, company, 'Pendências');
  const { start, count } = doc.bufferedPageRange();
  for (let p = start; p < start + count; p++) {
    doc.switchToPage(p);
    const ly = pageLabelY[p - start];
    doc.font('Helvetica').fontSize(9.5).fillColor(GRAY).text('Página', R - 230, ly, { width: 100, lineBreak: false });
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor(DARK).text(`${p - start + 1} de ${count}`, R - 130, ly, { width: 130, align: 'right', lineBreak: false });
  }
  doc.end();
  return done;
}
