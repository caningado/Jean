// Carimbo da foto numa linha separada (worker): o Jimp gasta CPU (meio segundo ou mais por
// foto) e, rodando no servidor principal, travava o sistema inteiro enquanto carimbava.
import { parentPort } from 'node:worker_threads';
import { stampPhoto } from './carimbo.js';

parentPort.on('message', async ({ id, buffer, lines }) => {
  try {
    const out = await stampPhoto(Buffer.from(buffer), lines);
    parentPort.postMessage({ id, out });
  } catch (err) {
    parentPort.postMessage({ id, error: err.message });
  }
});
