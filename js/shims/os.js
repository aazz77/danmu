export const tmpdir = () => process.env.TMPDIR || '/tmp';
export const homedir = () => process.env.HOME || '/';
export const platform = () => 'linux';
export const EOL = '\n';
export default { tmpdir, homedir, platform, EOL };
