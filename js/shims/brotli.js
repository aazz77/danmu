const host = globalThis.__host;
export default (data) => Buffer.from(host.decompress('brotli', new Uint8Array(data.buffer, data.byteOffset, data.byteLength)));
