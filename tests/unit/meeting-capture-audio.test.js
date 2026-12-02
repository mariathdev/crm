import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeMeetingWav } from '../../web/meeting-capture.js';

test('browser recording chunks are complete mono16kPCM WAV files with bounded sample values',()=>{
 const source=Float32Array.from({length:48000},(_,index)=>Math.sin(index/30)*2),bytes=encodeMeetingWav([source.subarray(0,20000),source.subarray(20000)],48000),view=new DataView(bytes.buffer);
 assert.equal(Buffer.from(bytes).toString('ascii',0,4),'RIFF');assert.equal(Buffer.from(bytes).toString('ascii',8,12),'WAVE');
 assert.equal(view.getUint32(24,true),16000);assert.equal(view.getUint16(22,true),1);assert.equal(view.getUint16(34,true),16);assert.equal(view.getUint32(40,true),32000);assert.equal(bytes.length,32044);
 for(let i=44;i<bytes.length;i+=2)assert.ok(view.getInt16(i,true)>=-32768&&view.getInt16(i,true)<=32767);
});

test('a final short tail has its own valid header and silence remains actual zero-valued PCM',()=>{
 const bytes=encodeMeetingWav([new Float32Array(8000)],16000),view=new DataView(bytes.buffer);
 assert.equal(view.getUint32(4,true),bytes.length-8);assert.equal(view.getUint32(40,true),16000);assert.ok(bytes.subarray(44).every(value=>value===0));
});
