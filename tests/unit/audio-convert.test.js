import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { convertVoiceNote, ffmpegAvailable } from '../../src/audio.js';

const available = await ffmpegAvailable();
const make = (args) => spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', ...args, 'pipe:1'], { maxBuffer: 8 << 20 }).stdout;

test('ffmpeg converts a WAV into Ogg Opus mono', { skip: !available && 'ffmpeg not on PATH' }, async () => {
  const out = await convertVoiceNote(make(['-f', 'wav']));
  assert.equal(out.toString('ascii', 0, 4), 'OggS');
});

test('ffmpeg converts the WebM/Opus a browser records', { skip: !available && 'ffmpeg not on PATH' }, async () => {
  const out = await convertVoiceNote(make(['-c:a', 'libopus', '-f', 'webm']));
  assert.equal(out.toString('ascii', 0, 4), 'OggS');
});

test('an invalid file labelled as audio is rejected', { skip: !available && 'ffmpeg not on PATH' }, async () => {
  await assert.rejects(convertVoiceNote(Buffer.from('not audio at all')), /áudio válido/);
});

test('a missing converter gives a clear error for non-Ogg input', async () => {
  const previous = process.env.FFMPEG_PATH;
  process.env.FFMPEG_PATH = '/nonexistent/ffmpeg';
  try {
    await assert.rejects(convertVoiceNote(Buffer.from('RIFFxxxxWAVE')), /Conversor de áudio indisponível/);
    assert.equal(await ffmpegAvailable(), false);
  } finally {
    if (previous === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = previous;
  }
});
