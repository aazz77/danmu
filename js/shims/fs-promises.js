import { promises } from './fs.js';
export default promises;
export const { readFile, writeFile, appendFile, mkdir, readdir, stat, rename, unlink, rm, copyFile, access, mkdtemp } = promises;
