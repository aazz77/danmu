import { toBytes } from '../runtime/prelude.js';
const host = globalThis.__host;

function accumulator(finish) {
  const chunks = [];
  return {
    update(data, encoding) { chunks.push(Buffer.from(toBytes(data, encoding))); return this; },
    digest(encoding) {
      const out = Buffer.from(finish(Buffer.concat(chunks)));
      return encoding ? out.toString(encoding) : out;
    },
  };
}
export const createHash = (alg) => accumulator((data) => host.hash(alg.toLowerCase().replace('-', ''), data));
export const createHmac = (alg, key) => accumulator((data) => host.hmac(alg.toLowerCase().replace('-', ''), toBytes(key), data));
export const randomBytes = (n) => Buffer.from(host.random(n));
export const randomUUID = () => globalThis.crypto.randomUUID();
export function createCipheriv() { throw new Error('createCipheriv 未实现'); }
export function createDecipheriv() { throw new Error('createDecipheriv 未实现'); }
export default { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, webcrypto: globalThis.crypto };
