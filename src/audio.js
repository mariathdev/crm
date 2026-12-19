import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
const bundled = import('ffmpeg-static').then(module => module.default).catch(() => null);

async function executablePath() {
  const packaged = await bundled;
  return process.env.FFMPEG_PATH || (packaged && existsSync(packaged) ? packaged : 'ffmpeg');
}

// Reports whether the audio converter can run here (used by the environment check and the tests).
export async function ffmpegAvailable() {
  const executable = await executablePath();
  return new Promise(resolve => {
    const probe = spawn(executable, ['-hide_banner', '-version'], { stdio: 'ignore', windowsHide: true });
    probe.on('error', () => resolve(false));
    probe.on('close', code => resolve(code === 0));
  });
}

export async function convertVoiceNote(input) {
  const packaged = await bundled;
  const executable = process.env.FFMPEG_PATH || (packaged && existsSync(packaged) ? packaged : 'ffmpeg');
  return new Promise((resolve, reject) => {
    const process = spawn(executable, [
      '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'pipe',
      '-i', 'pipe:0', '-map', '0:a:0', '-t', '301', '-vn', '-ac', '1',
      '-c:a', 'libopus', '-b:a', '32k', '-f', 'ogg', 'pipe:1'
    ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const chunks = [];
    let bytes = 0;
    let invalid = false;
    const timer = setTimeout(() => { invalid = true; process.kill(); }, 15000);
    process.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) { invalid = true; process.kill(); }
      else chunks.push(chunk);
    });
    process.stdin.on('error', () => {});
    process.on('error', error => {
      clearTimeout(timer);
      if (error.code === 'ENOENT' && voiceWithinLimit(input)) resolve(input);
      else if (error.code === 'ENOENT') reject(new Error('Conversor de áudio indisponível. Instale o FFmpeg ou use um áudio Ogg Opus mono.'));
      else reject(new Error('Não foi possível iniciar o conversor de áudio.'));
    });
    process.on('close', code => {
      clearTimeout(timer);
      const output = Buffer.concat(chunks);
      if (code !== 0 || invalid || !voiceWithinLimit(output)) {
        reject(new Error('Use um arquivo de áudio válido de até 5 minutos.'));
      } else resolve(output);
    });
    process.stdin.end(input);
  });
}

function voiceWithinLimit(buffer) {
  if (buffer.length < 28 || buffer.toString('ascii', 0, 4) !== 'OggS') return false;
  const header = 27 + buffer[26];
  if (buffer.length < header + 19 || buffer.toString('ascii', header, header + 8) !== 'OpusHead'
    || buffer[header + 9] !== 1) return false;
  const preSkip = BigInt(buffer.readUInt16LE(header + 10));
  let position = 0;
  let granule = 0n;
  let sawEnd = false;
  while (position + 27 <= buffer.length) {
    if (buffer.toString('ascii', position, position + 4) !== 'OggS') return false;
    const count = buffer[position + 26];
    const headerEnd = position + 27 + count;
    if (headerEnd > buffer.length) return false;
    let size = 0;
    for (let i = position + 27; i < headerEnd; i++) size += buffer[i];
    granule = buffer.readBigInt64LE(position + 6);
    sawEnd = Boolean(buffer[position + 5] & 4);
    position = headerEnd + size;
  }
  return sawEnd && position === buffer.length && granule > preSkip && granule - preSkip <= 14400000n;
}
