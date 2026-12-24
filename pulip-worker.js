// 풀잎TTS(https://github.com/heavyrain39/PulipTTS, Apache-2.0) 음성 합성 워커. 항상 CPU로 돌린다
import * as ort from 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.wasm.min.mjs';
import './pulip-g2p.js';

ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(2, navigator.hardwareConcurrency || 1) : 1;

const CACHE = 'nangdok-pulip-v1', KEY = 'model/pulip.onnx', URL_ = './models/pulip-tts-v1.0.0-int8.onnx.gz';
const SHA = 'b3c7a7da0675a85e1a6c1ebdcfd43598cdd7cd336beacd3c941806b3db2389ad';
const SIZE = 6.7e6, RATE = 24000;
const VOICE = { pulip: [0, 0.95], seori: [1, 1.2], baram: [2, 0.65] };   // [번호, 음량 맞춤]
const post = (m, t) => self.postMessage(m, t || []);
let session = null;

async function download() {
  const res = await fetch(URL_);
  if (!res.ok) throw new Error('풀잎 음성 모델을 받지 못했습니다 (' + res.status + ')');
  const reader = res.body.getReader(), chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); got += value.length; post({ type: 'progress', p: Math.min(0.99, got / SIZE) });
  }
  let blob = new Blob(chunks);
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (head[0] === 0x1f && head[1] === 0x8b) blob = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).blob();
  const buf = await blob.arrayBuffer();
  const hex = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map(b => b.toString(16).padStart(2, '0')).join('');
  if (hex !== SHA) throw new Error('풀잎 음성 모델 파일이 온전하지 않습니다. 다시 받아 주세요.');
  await (await caches.open(CACHE)).put(KEY, new Response(buf));
}
async function init(allow) {
  if (session) return post({ type: 'ready', backend: 'wasm' });
  const c = await caches.open(CACHE);
  if (!(await c.match(KEY))) { if (!allow) return post({ type: 'need-download' }); await download(); }
  post({ type: 'loading' });
  post({ type: 'stage', s: '풀잎: 모델 올리는 중' });
  session = await ort.InferenceSession.create(new Uint8Array(await (await c.match(KEY)).arrayBuffer()), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  await synth('준비.', 'pulip');
  post({ type: 'ready', backend: 'wasm' });
}
async function synth(text, voice) {
  const { ids } = self.PulipG2P.phonemize(text), n = ids.length, [v, gain] = VOICE[voice] || VOICE.pulip;
  if (n <= 2) return new Float32Array(RATE * 0.05);
  const f32 = x => new ort.Tensor('float32', Float32Array.of(x), [1]);
  const { audio } = await session.run({
    tokens: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, n]), stress: new ort.Tensor('int64', new BigInt64Array(n), [1, n]),
    voice: new ort.Tensor('int64', BigInt64Array.of(BigInt(v)), [1]), speed: f32(1), pitch_shift: f32(0), pitch_range: f32(1),
  });
  // 앞뒤의 긴 무음을 자르고 끝을 부드럽게 줄인다
  const x = audio.data;
  let a = 0, b = x.length - 1;
  while (a < b && Math.abs(x[a]) < 0.008) a++;
  while (b > a && Math.abs(x[b]) < 0.008) b--;
  const y = x.slice(Math.max(0, a - 600), b + 1320), fade = Math.min(192, y.length);
  for (let i = 0; i < y.length; i++) y[i] *= gain * Math.min(1, (y.length - i) / fade);
  return y;
}
let queue = Promise.resolve();
self.onmessage = e => {
  const m = e.data;
  if (m.type === 'init') queue = queue.then(() => init(m.download)).catch(err => post({ type: 'error', msg: String(err.message || err) }));
  else if (m.type === 'synth') queue = queue.then(async () => {
    try { const wav = await synth(m.text, m.voice); post({ type: 'audio', id: m.id, wav, sr: RATE }, [wav.buffer]); }
    catch (err) { post({ type: 'synth-error', id: m.id, msg: String(err.message || err) }); }
  });
  else if (m.type === 'clear') queue = queue.then(async () => { await caches.delete(CACHE); session = null; post({ type: 'need-download' }); });
};
