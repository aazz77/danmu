export const URL = globalThis.URL;
export const URLSearchParams = globalThis.URLSearchParams;
export const fileURLToPath = (u) => decodeURIComponent(new URL(u).pathname);
export const pathToFileURL = (p) => new URL(`file://${encodeURI(p)}`);
export const format = (u) => String(u.href ?? u);
export default { URL, URLSearchParams, fileURLToPath, pathToFileURL, format };
