// Supertonic 3 음성 합성 워커: 모델 내려받기·보관·합성
import * as ort from 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.mjs';
import { Supertonic } from './engine.js';

ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;

const CACHE = 'nangdok-model-v1';
const VOICES = ['F1', 'F2', 'F3', 'F4', 'F5', 'M1', 'M2', 'M3', 'M4', 'M5']; // voice.bin 순서(파일명 정렬)
const MODEL_FILES = ['duration_predictor.onnx', 'text_encoder.onnx', 'vector_estimator.onnx', 'vocoder.onnx', 'tts.json', 'indexer.bin', 'voices.bin'];

// 출처 A: npm 미러(jsDelivr). sherpa-onnx가 변환한 Supertonic 3, 버전 고정
const NPM = 'https://cdn.jsdelivr.net/npm/@3sln/';
const P1 = NPM + 'donki-lle-voice-multi@0.1.1/c/', P2 = NPM + 'donki-lle-voice-multi-2@0.1.1/c/', P3 = NPM + 'donki-lle-voice-multi-3@0.1.1/c/';
const SOURCE_A = {
  'duration_predictor.onnx': [3700147, [P1 + '000.js']],
  'text_encoder.onnx': [36416150, [P1 + '001.js', P1 + '002.js', P1 + '003.js', P1 + '004.js']],
  'vector_estimator.onnx': [78400833, [P1 + '005.js', P1 + '006.js', P1 + '007.js', P2 + '000.js', P2 + '001.js', P2 + '002.js', P2 + '003.js', P2 + '004.js', P2 + '005.js']],
  'vocoder.onnx': [25991073, [P2 + '006.js', P2 + '007.js', P3 + '000.js']],
  'tts.json': [8253, [P3 + '001.js']],
  'indexer.bin': [262144, [P3 + '002.js']],
  'voices.bin': [517168, [P3 + '003.js']],
};
// 출처 B: Hugging Face 보관본(원본 형식)
const HF = 'https://huggingface.co/supertone-oss-archive/supertonic-3/resolve/aafc6e32416a594460b32413efc49d7fe4ce6d46/';

let tts = null, backend = null, buffers = null;
const post = (m, t) => self.postMessage(m, t || []);

async function cached() {
  const c = await caches.open(CACHE);
  const have = await Promise.all(MODEL_FILES.map(f => c.match('model/' + f)));
  return have.every(Boolean);
}

async function fetchText(url, onBytes) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const reader = res.body.getReader();
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); onBytes(value.length);
  }
  const blob = new Blob(chunks);
  return blob;
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function downloadA(progress) {
  const total = Object.values(SOURCE_A).reduce((a, [size]) => a + size, 0) * 1.34;
  let got = 0;
  const onBytes = n => { got += n; progress(Math.min(0.99, got / total)); };
  const c = await caches.open(CACHE);
  for (const [name, [size, parts]] of Object.entries(SOURCE_A)) {
    if (await c.match('model/' + name)) { got += size * 1.34; continue; }
    const pieces = [];
    for (const url of parts) {
      const txt = await (await fetchText(url, onBytes)).text();
      pieces.push(b64ToBytes(txt.slice(txt.indexOf('"') + 1, txt.lastIndexOf('"'))));
    }
    const blob = new Blob(pieces);
    if (blob.size !== size) throw new Error(`${name} 크기가 맞지 않습니다 (${blob.size} ≠ ${size})`);
    await c.put('model/' + name, new Response(blob));
  }
}

async function downloadB(progress) {
  const c = await caches.open(CACHE);
  const list = [
    ['duration_predictor.onnx', 'onnx/duration_predictor.onnx'], ['text_encoder.onnx', 'onnx/text_encoder.onnx'],
    ['vector_estimator.onnx', 'onnx/vector_estimator.onnx'], ['vocoder.onnx', 'onnx/vocoder.onnx'], ['tts.json', 'onnx/tts.json'],
  ];
  let got = 0; const total = 146e6;
  const onBytes = n => { got += n; progress(Math.min(0.99, got / total)); };
  for (const [name, path] of list) {
    if (await c.match('model/' + name)) continue;
    await c.put('model/' + name, new Response(await fetchText(HF + path, onBytes)));
  }
  if (!(await c.match('model/indexer.bin'))) {
    const idx = await (await fetch(HF + 'onnx/unicode_indexer.json')).json();
    await c.put('model/indexer.bin', new Response(Int32Array.from(idx).buffer));
  }
  if (!(await c.match('model/voices.bin'))) {
    const js = [];
    for (const v of VOICES) js.push(await (await fetch(HF + `voice_styles/${v}.json`)).json());
    const t = js[0].style_ttl.dims, d = js[0].style_dp.dims;
    const head = new BigInt64Array([BigInt(js.length), BigInt(t[1]), BigInt(t[2]), BigInt(js.length), BigInt(d[1]), BigInt(d[2])]);
    const ttl = js.map(j => Float32Array.from(j.style_ttl.data.flat(Infinity)));
    const dp = js.map(j => Float32Array.from(j.style_dp.data.flat(Infinity)));
    await c.put('model/voices.bin', new Response(new Blob([head, ...ttl, ...dp])));
  }
}

async function loadBuffers() {
  const c = await caches.open(CACHE);
  const b = {};
  for (const f of MODEL_FILES) b[f] = new Uint8Array(await (await c.match('model/' + f)).arrayBuffer());
  return b;
}

function parseVoices(bytes) {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const [n, t1, t2, , d1, d2] = Array.from(new BigInt64Array(buf, 0, 6), Number);
  const f = new Float32Array(buf, 48);
  const styles = {};
  for (let i = 0; i < n; i++) {
    styles[VOICES[i] || 'V' + i] = {
      ttl: f.slice(i * t1 * t2, (i + 1) * t1 * t2), ttlDims: [1, t1, t2],
      dp: f.slice(n * t1 * t2 + i * d1 * d2, n * t1 * t2 + (i + 1) * d1 * d2), dpDims: [1, d1, d2],
    };
  }
  return styles;
}

async function build(ep, gpuKeep = true) {
  if (!buffers) buffers = await loadBuffers();
  const opt = { executionProviders: [ep], graphOptimizationLevel: 'all' };
  const mk = (f, extra = {}) => ort.InferenceSession.create(buffers[f], { ...opt, ...extra });
  // WebGPU: 잡음 제거 중간 결과와 보코더 입력을 그래픽 메모리에 둔 채 넘긴다
  const keep = ep === 'webgpu' && gpuKeep ? { preferredOutputLocation: { denoised_latent: 'gpu-buffer' } } : {};
  const sessions = {
    dp: await mk('duration_predictor.onnx'), enc: await mk('text_encoder.onnx'),
    est: await mk('vector_estimator.onnx', keep), voc: await mk('vocoder.onnx'),
  };
  const cfg = JSON.parse(new TextDecoder().decode(buffers['tts.json']));
  const ib = buffers['indexer.bin'];
  const indexer = new Int32Array(ib.buffer.slice(ib.byteOffset, ib.byteOffset + ib.byteLength));
  tts = new Supertonic(ort, sessions, cfg, indexer, parseVoices(buffers['voices.bin']));
  backend = ep;
  buffers = null; // 메모리 절약: 필요하면 보관소에서 다시 읽음
}

async function init(download) {
  if (tts) return post({ type: 'ready', backend });
  if (!(await cached())) {
    if (!download) return post({ type: 'need-download' });
    const progress = p => post({ type: 'progress', p });
    try { await downloadA(progress); }
    catch (e) {
      post({ type: 'log', msg: '첫 번째 경로 실패, 두 번째 경로로 받습니다: ' + e.message });
      await downloadB(progress);
    }
  }
  post({ type: 'loading' });
  if (self.navigator.gpu) {
    try { await build('webgpu'); await tts.synth('준비.', 'ko', 'F1', 2, 1); }
    catch (e) {
      post({ type: 'log', msg: 'GPU 버퍼 유지 실패, 일반 WebGPU로: ' + e.message });
      try { await build('webgpu', false); await tts.synth('준비.', 'ko', 'F1', 2, 1); }
      catch (e2) { tts = null; post({ type: 'log', msg: 'WebGPU 사용 불가, WASM으로 전환: ' + e2.message }); }
    }
  }
  if (!tts) await build('wasm');
  if (backend === 'webgpu') await benchmark();
  post({ type: 'ready', backend, batch: batchSize, speed: benchSpeed });
}

// 한 번에 몇 덩어리씩 합성하는 편이 빠른지 기기에서 직접 재 본다
let batchSize = 1, benchSpeed = 0;
const BENCH = ['한국 사회에서 연애에 대한 본격적인 관심은 1990년대부터 시작되었다.', '당시 젊은이들의 연애는 독립적인 프로젝트로 여겨졌다.',
  '이러한 배경 하에서 대학생이 된 세대는 새로운 세대로 주목받았다.', '칼롱은 시장이 경제학에 의해 수행된다고 주장한다.'].map(text => ({ text, lang: 'ko' }));
async function benchmark() {
  const steps = 5;
  try {
    let t0 = performance.now(), au = 0;
    for (const it of BENCH) au += (await tts.synth(it.text, it.lang, 'F1', steps, 1)).length;
    const seq = au / tts.sampleRate / ((performance.now() - t0) / 1000);
    t0 = performance.now(); au = 0;
    for (const w of await tts.synthBatch(BENCH, 'F1', steps, 1)) au += w.length;
    const bat = au / tts.sampleRate / ((performance.now() - t0) / 1000);
    batchSize = bat > seq * 1.15 ? 4 : 1;
    benchSpeed = Math.max(seq, bat);
    post({ type: 'log', msg: `속도 측정: 하나씩 ${seq.toFixed(1)}배, 4개씩 ${bat.toFixed(1)}배 → ${batchSize}개씩` });
  } catch (e) { batchSize = 1; post({ type: 'log', msg: '배치 합성 불가: ' + e.message }); }
}

let queue = Promise.resolve();
self.onmessage = e => {
  const m = e.data;
  if (m.type === 'init') init(m.download).catch(err => post({ type: 'error', msg: String(err.message || err) }));
  else if (m.type === 'synth') {
    queue = queue.then(async () => {
      try {
        let wav;
        try { wav = await tts.synth(m.text, m.lang, m.voice, m.steps, 1.0); }
        catch (err) {
          if (backend !== 'webgpu') throw err;
          await build('wasm'); post({ type: 'ready', backend });
          wav = await tts.synth(m.text, m.lang, m.voice, m.steps, 1.0);
        }
        post({ type: 'audio', id: m.id, wav, sr: tts.sampleRate }, [wav.buffer]);
      } catch (err) {
        post({ type: 'synth-error', id: m.id, msg: String(err.message || err) });
      }
    });
  } else if (m.type === 'synthBatch') {
    queue = queue.then(async () => {
      try {
        const wavs = await tts.synthBatch(m.items, m.voice, m.steps, 1.0);
        post({ type: 'audioBatch', id: m.id, wavs, sr: tts.sampleRate }, wavs.map(w => w.buffer));
      } catch (err) {
        post({ type: 'synth-error', id: m.id, msg: String(err.message || err) });
      }
    });
  } else if (m.type === 'clear') {
    caches.delete(CACHE).then(() => { tts = null; buffers = null; post({ type: 'need-download' }); });
  }
};
