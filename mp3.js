// 문장 음성을 MP3로 저장하고 이어 붙이기 위한 도구 (lamejs 사용)
import { loadScript, LIBS } from './parsers.js';

export async function ensureLame() {
  if (!globalThis.lamejs) await loadScript(LIBS.lame);
  return globalThis.lamejs;
}

// Float32 PCM(44.1kHz) → 22.05kHz 모노 MP3 바이트
export function encodeMp3(pcm44k, kbps, lame = globalThis.lamejs) {
  const n = Math.floor(pcm44k.length / 2);
  const s16 = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, 0.5 * (pcm44k[2 * i] + pcm44k[2 * i + 1])));
    s16[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  const enc = new lame.Mp3Encoder(1, 22050, kbps);
  const parts = [];
  for (let o = 0; o < s16.length; o += 1152) {
    const b = enc.encodeBuffer(s16.subarray(o, o + 1152));
    if (b.length) parts.push(new Uint8Array(b));
  }
  const end = enc.flush();
  if (end.length) parts.push(new Uint8Array(end));
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// MP3 프레임 수를 세어 재생 길이(초)를 구한다. 이어 붙였을 때 문장 위치를 맞추는 데 씀
const BR = { 1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], 2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] };
const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
export function mp3Duration(bytes) {
  let i = 0, samples = 0, rate = 22050;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 0xff || (bytes[i + 1] & 0xe0) !== 0xe0) { i++; continue; }
    const ver = (bytes[i + 1] >> 3) & 3;          // 3: MPEG1, 2: MPEG2, 0: MPEG2.5
    const layer = (bytes[i + 1] >> 1) & 3;        // 1: Layer III
    const bri = bytes[i + 2] >> 4, sri = (bytes[i + 2] >> 2) & 3, pad = (bytes[i + 2] >> 1) & 1;
    if (ver === 1 || layer !== 1 || bri === 0 || bri === 15 || sri === 3) { i++; continue; }
    rate = SR[ver][sri];
    const br = BR[ver === 3 ? 1 : 2][bri] * 1000;
    const spf = ver === 3 ? 1152 : 576;
    const len = Math.floor((spf / 8) * br / rate) + pad;
    if (len < 4) { i++; continue; }
    samples += spf; i += len;
  }
  return samples / rate;
}
