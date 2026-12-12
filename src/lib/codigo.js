// Código do serviço: o número de dentro (1, 2, 3...) embaralhado com uma chave secreta.
// Quem olha vê só letras e números sem ordem (ex.: "K7M4QX"); o próximo serviço sai com um código
// que não tem nada a ver com o anterior, então não dá para contar quantos serviços a empresa faz
// nem adivinhar o código de outro serviço. Só o sistema, com a chave, volta do código para o número.
// Pedido do Jean (12/12): vale para os serviços criados a partir de 1º/1/2027; os de 2026 ficam com o
// número de sempre. A contagem de dentro continua a mesma (não zera).
//
// Como funciona: o número passa por uma rede de Feistel de 30 bits (4 voltas com HMAC-SHA256 e a
// chave), que troca cada número por outro de forma única e reversível, e sai em 6 letras/números.
import crypto from 'node:crypto';

// 32 símbolos, sem 0, 1, I e O (que se confundem ao ler ou falar).
export const ALFABETO = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const TAMANHO = 6; // 32^6 = 2^30 códigos
const METADE = 15;
const MASCARA = (1 << METADE) - 1;
const VOLTAS = 4;
export const MAXIMO = 2 ** 30 - 1;

function volta(chave, i, meio) {
  const h = crypto.createHmac('sha256', chave).update(`${i}:${meio}`).digest();
  return h.readUInt16BE(0) & MASCARA;
}

export function embaralhar(numero, chave) {
  if (!Number.isInteger(numero) || numero < 0 || numero > MAXIMO) throw new Error(`Número fora do limite: ${numero}`);
  let esq = numero >>> METADE;
  let dir = numero & MASCARA;
  for (let i = 0; i < VOLTAS; i++) [esq, dir] = [dir, esq ^ volta(chave, i, dir)];
  let x = esq * 2 ** METADE + dir;
  let out = '';
  for (let i = 0; i < TAMANHO; i++) {
    out = ALFABETO[x % 32] + out;
    x = Math.floor(x / 32);
  }
  return out;
}

export function desembaralhar(codigo, chave) {
  let x = 0;
  for (const c of codigo) {
    const v = ALFABETO.indexOf(c);
    if (v < 0) return null;
    x = x * 32 + v;
  }
  let esq = Math.floor(x / 2 ** METADE);
  let dir = x & MASCARA;
  for (let i = VOLTAS - 1; i >= 0; i--) [esq, dir] = [dir ^ volta(chave, i, esq), esq];
  return esq * 2 ** METADE + dir;
}

// Limpa o que a pessoa digitou ou falou: "#k7m-4qx" → "K7M4QX". Devolve null se não tem cara de código.
export function limparCodigo(texto) {
  const t = String(texto ?? '')
    .toUpperCase()
    .replace(/[\s#\-.]/g, '');
  if (t.length !== TAMANHO) return null;
  return [...t].every((c) => ALFABETO.includes(c)) ? t : null;
}

// Liga os códigos ao banco: a chave fica guardada em settings (ou vem de SERVICO_CHAVE) e o primeiro
// serviço de 2027 em diante marca onde os códigos começam.
export function createCodigos(db, { chave: chaveEnv = '', desde = '2027-01-01T05:00:00.000Z' } = {}) {
  let chave = chaveEnv || null;
  function getChave() {
    if (chave) return chave;
    const row = db.prepare("SELECT value FROM settings WHERE key = 'servico_chave'").get();
    if (row?.value) return (chave = row.value);
    const nova = crypto.randomBytes(32).toString('hex');
    db.prepare("INSERT INTO settings (key, value) VALUES ('servico_chave', ?) ON CONFLICT(key) DO NOTHING").run(nova);
    return (chave = db.prepare("SELECT value FROM settings WHERE key = 'servico_chave'").get().value);
  }

  // Primeiro número que já sai com código. Enquanto não existe serviço depois da data, ninguém tem código.
  let inicio = null;
  let conferido = 0;
  function getInicio() {
    if (inicio != null) return inicio;
    // Antes de 2027 confere de novo no máximo a cada 30 segundos.
    if (Date.now() - conferido < 30000) return Infinity;
    conferido = Date.now();
    const salvo = db.prepare("SELECT value FROM settings WHERE key = 'servico_codigo_desde_id'").get();
    if (salvo?.value) return (inicio = Number(salvo.value));
    const row = db.prepare('SELECT MIN(id) AS id FROM services WHERE created_at >= ?').get(desde);
    if (!row?.id) return Infinity;
    db.prepare("INSERT INTO settings (key, value) VALUES ('servico_codigo_desde_id', ?) ON CONFLICT(key) DO NOTHING").run(String(row.id));
    return (inicio = row.id);
  }

  const temCodigo = (id) => Number.isInteger(id) && id >= getInicio();

  return {
    temCodigo,
    // Chamado logo depois de criar um serviço: o primeiro de 2027 já sai com código, sem esperar.
    registrar(id, createdAt) {
      if (inicio != null || !(createdAt >= desde)) return;
      db.prepare("INSERT INTO settings (key, value) VALUES ('servico_codigo_desde_id', ?) ON CONFLICT(key) DO NOTHING").run(String(id));
      inicio = Number(db.prepare("SELECT value FROM settings WHERE key = 'servico_codigo_desde_id'").get().value);
    },
    // O que a pessoa vê: o código (2027 em diante) ou o número antigo (2026).
    rotulo(idOuServico) {
      const id = Number(typeof idOuServico === 'object' && idOuServico ? idOuServico.id : idOuServico);
      if (!Number.isInteger(id)) return String(idOuServico ?? '');
      return temCodigo(id) ? embaralhar(id, getChave()) : String(id);
    },
    // Do que a pessoa mandou para o número de dentro. Serviço novo só abre pelo código; o número
    // puro só vale para os serviços antigos, de 2026. Devolve null quando não reconhece.
    numero(texto) {
      if (typeof texto === 'number') return Number.isInteger(texto) && !temCodigo(texto) ? texto : null;
      const bruto = String(texto ?? '').trim().replace(/^#/, '');
      const codigo = limparCodigo(bruto);
      if (codigo) {
        const id = desembaralhar(codigo, getChave());
        if (id != null && temCodigo(id)) return id;
      }
      if (/^\d+$/.test(bruto)) {
        const id = Number(bruto);
        return temCodigo(id) ? null : id;
      }
      return null;
    },
  };
}
