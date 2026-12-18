import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const execFile = promisify(execFileCb);

export async function runTool(scriptName, args = []) {
  const scriptPath = path.join(HERE, scriptName);
  try {
    const { stdout, stderr } = await execFile(process.execPath, [scriptPath, ...args], {
      encoding: 'utf8',
      maxBuffer: 12 * 1024 * 1024,
      windowsHide: true,
      timeout: 30000,
    });
    return { exitCode: 0, stdout: stdout || '', stderr: stderr || '' };
  } catch (e) {
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ? String(e.stdout) : '',
      stderr: e.stderr ? String(e.stderr) : (e.message || String(e)),
    };
  }
}
