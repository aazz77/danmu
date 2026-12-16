const unsupported = () => { throw new Error('danmu-lite 不支持 zstd'); };
export const init = () => Promise.resolve();
export const compress = unsupported;
export const decompress = unsupported;
export default { init, compress, decompress };
