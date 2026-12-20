// 낭독 — 논문을 소리 내어 읽어 주는 웹앱
import { parseFile, parseText, getPdfjs, pdfOpts, loadScript, getZip, LIBS } from './parsers.js';
import { prepareBlock, chunkForSynth, DEFAULT_FILTERS, matterSkips, noteRefs, noteNumber, noteBody, compileDict, DEFAULT_DICT, looksLikeHeading } from './textproc.js';
import { encodeWav } from './engine.js';
import { ensureLame, encodeMp3, mp3Duration } from './mp3.js';
import * as store from './store.js';
import { CHANGELOG } from './changelog.js';

const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const parseXml = s => new DOMParser().parseFromString(s, 'application/xml');
const ENGINE_VER = 'st3-v1';
export const APP_VERSION = '0.5.2';
const VOICE_NAMES = { F1: '여성 1', F2: '여성 2', F3: '여성 3', F4: '여성 4', F5: '여성 5', M1: '남성 1', M2: '남성 2', M3: '남성 3', M4: '남성 4', M5: '남성 5' };
const RATES = [0.8, 0.9, 1.0, 1.1, 1.2, 1.35, 1.5, 1.75, 2.0];

/* ---------- 설정 ---------- */
const DEFAULTS = { dict: DEFAULT_DICT, engine: 'supertonic', voice: 'F1', steps: 8, kbps: 48, rate: 1.0, noteMode: 'skip', tableMode: 'skip', fontSize: 18, filters: { ...DEFAULT_FILTERS } };
let settings = (() => {
  try {
    const s = JSON.parse(localStorage.getItem('nangdok-settings') || '{}');
    return { ...DEFAULTS, ...s, filters: { ...DEFAULTS.filters, ...(s.filters || {}) } };
  } catch { return structuredClone(DEFAULTS); }
})();
const saveSettings = () => { try { localStorage.setItem('nangdok-settings', JSON.stringify(settings)); } catch {} };

/* ---------- 음성 모델 워커 ---------- */
let worker = null, model = { state: 'none', backend: null, p: 0 };
const pending = new Map();
let reqId = 0;
// 모델은 앱을 켤 때가 아니라 처음 재생할 때 불러온다(문서 넣기 등과 메모리가 겹치지 않도록).
// 모델을 쓰는 동안 ACTIVE 표시를 켜 두고, 다음 실행 때 남아 있으면 비정상 종료로 센다.
// 연속 두 번 종료되면 자동으로 불러오지 않는다.
const ACTIVE_FLAG = 'nangdok-model-active', CRASH_COUNT = 'nangdok-crash-count';
const SAFE = new URLSearchParams(location.search).has('safe');
const MODEL_FILES = ['duration_predictor.onnx', 'text_encoder.onnx', 'vector_estimator.onnx', 'vocoder.onnx', 'tts.json', 'indexer.bin', 'voices.bin'];
const ls = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} }, del: k => { try { localStorage.removeItem(k); } catch {} } };
let loadPromise = null, loadResolve = null, okTimer = null;

async function modelCached() {
  try { const c = await caches.open('nangdok-model-v1'); for (const f of MODEL_FILES) if (!(await c.match('model/' + f))) return false; return true; }
  catch { return false; }
}
function initModelState() {
  let crashes = +(ls.get(CRASH_COUNT) || 0);
  if (ls.get(ACTIVE_FLAG)) { crashes++; ls.set(CRASH_COUNT, String(crashes)); ls.del(ACTIVE_FLAG); }
  if (SAFE) { setModel('safe'); toast('안전 모드: 음성 모델을 불러오지 않습니다.', 4000); return; }
  if (crashes >= 2) { setModel('crashed'); return; }
  cachedCheck = modelCached().then(ok => { if (model.state === 'none') setModel(ok ? 'idle' : 'need'); });
}
const modelInUse = () => model.state === 'loading' || model.state === 'ready';
document.addEventListener('visibilitychange', () => { if (document.hidden) ls.del(ACTIVE_FLAG); else if (modelInUse()) ls.set(ACTIVE_FLAG, '1'); });
window.addEventListener('pagehide', () => ls.del(ACTIVE_FLAG));

function startWorker() {
  if (worker) return;
  worker = new Worker('./tts-worker.js', { type: 'module' });
  worker.onmessage = e => {
    const m = e.data;
    if (m.type === 'audio') { pending.get(m.id)?.ok({ wav: m.wav, sr: m.sr }); pending.delete(m.id); }
    else if (m.type === 'audioBatch') { pending.get(m.id)?.ok({ wavs: m.wavs, sr: m.sr }); pending.delete(m.id); }
    else if (m.type === 'synth-error') { pending.get(m.id)?.fail(new Error(m.msg)); pending.delete(m.id); }
    else if (m.type === 'progress') setModel('downloading', { p: m.p });
    else if (m.type === 'loading') { ls.set(ACTIVE_FLAG, '1'); setModel('loading'); }
    else if (m.type === 'ready') {
      ls.set(ACTIVE_FLAG, '1');
      setModel('ready', { backend: m.backend, batch: 1 });
      clearTimeout(okTimer); okTimer = setTimeout(() => ls.del(CRASH_COUNT), 60000);   // 1분 동안 무사하면 종료 횟수 초기화
      finishLoad(true);
    }
    else if (m.type === 'need-download') { setModel('need'); finishLoad(false); }
    else if (m.type === 'error') { ls.del(ACTIVE_FLAG); setModel('error', { err: m.msg }); toast('음성 모델 오류: ' + m.msg); finishLoad(false); }
    else if (m.type === 'log') console.log('[tts]', m.msg);
  };
  worker.onerror = e => { setModel('error', { err: e.message }); finishLoad(false); };
}
function finishLoad(ok) { if (loadResolve) { loadResolve(ok); loadResolve = null; loadPromise = null; } }
// 재생·미리 만들기·내보내기 직전에 부른다. 준비되면 true
let cachedCheck = null;
async function ensureModel() {
  if (settings.engine !== 'supertonic' || SAFE) return false;
  if (model.state === 'none') { await (cachedCheck || Promise.resolve()); }
  return ensureModelNow();
}
function ensureModelNow() {
  if (model.state === 'ready') return Promise.resolve(true);
  if (loadPromise) return loadPromise;
  if (model.state !== 'idle' && model.state !== 'loading') return Promise.resolve(false);
  loadPromise = new Promise(ok => { loadResolve = ok; });
  startWorker();
  setModel('loading');
  worker.postMessage({ type: 'init', download: false, cpu: !!settings.cpuMode });
  return loadPromise;
}
function downloadModel() {
  ls.del(CRASH_COUNT);
  if (navigator.storage?.persist) navigator.storage.persist();
  if (model.state === 'crashed') { setModel('idle'); ensureModel(); return; }
  setModel('downloading', { p: 0 });
  loadPromise = loadPromise || new Promise(ok => { loadResolve = ok; });
  startWorker();
  worker.postMessage({ type: 'init', download: true, cpu: !!settings.cpuMode });
}
function resetModelEngine() {   // CPU 모드를 바꾸면 엔진을 내렸다가 다음 재생 때 다시 띄운다
  if (worker) { worker.terminate(); worker = null; }
  ls.del(ACTIVE_FLAG);
  for (const [, p] of pending) p.fail(new Error('엔진을 다시 띄웁니다'));
  pending.clear(); finishLoad(false);
  if (model.state === 'ready' || model.state === 'loading') setModel('idle');
}
function synth(text, lang) {
  return new Promise((ok, fail) => {
    const id = ++reqId;
    pending.set(id, { ok, fail });
    worker.postMessage({ type: 'synth', id, text, lang, voice: settings.voice, steps: settings.steps });
  });
}
function synthBatchMsg(items) {
  return new Promise((ok, fail) => {
    const id = ++reqId;
    pending.set(id, { ok, fail });
    worker.postMessage({ type: 'synthBatch', id, items, voice: settings.voice, steps: settings.steps });
  });
}
// 여러 덩어리 합성: 기기에서 배치가 빠르면 길이가 비슷한 것끼리 묶어서 보낸다
async function synthMany(items) {
  const out = new Array(items.length);
  const B = model.batch || 1;
  if (B <= 1) { for (let k = 0; k < items.length; k++) out[k] = (await synth(items[k].text, items[k].lang)).wav; return out; }
  const order = items.map((_, k) => k).sort((a, b) => items[a].text.length - items[b].text.length);
  for (let g = 0; g < order.length; g += B) {
    const idx = order.slice(g, g + B);
    const r = await synthBatchMsg(idx.map(k => items[k]));
    idx.forEach((k, j) => { out[k] = r.wavs[j]; });
  }
  return out;
}
function setModel(state, extra = {}) {
  model = { ...model, state, ...extra };
  if (state === 'ready' && !settings.stepsUser) {
    settings.steps = model.backend === 'webgpu' ? 8 : 5; saveSettings();
    $('#setSteps').value = settings.steps; $('#stepsVal').textContent = settings.steps;
  }
  renderModelStatus();
}
const useSupertonic = () => settings.engine === 'supertonic' && model.state === 'ready';

/* ---------- 화면 전환 ---------- */
function show(view) {
  $$('.view').forEach(v => v.hidden = v.id !== view);
  if (view === 'home') { stop(); renderLibrary(); document.title = '낭독'; }
}

/* ---------- 서재 ---------- */
async function renderLibrary() {
  const docs = (await store.allDocs()).sort((a, b) => (b.opened || b.added) - (a.opened || a.added));
  const ul = $('#library');
  ul.innerHTML = '';
  $('#emptyLib').hidden = docs.length > 0;
  for (const d of docs) {
    const li = document.createElement('li');
    const pct = d.blocks.length ? Math.round(100 * (d.pos?.block || 0) / d.blocks.length) : 0;
    li.innerHTML = `<button class="doc-open"><span class="doc-title"></span><span class="doc-meta">${d.kind.toUpperCase()} · ${pct}% 들음</span></button><button class="icon-btn doc-del" aria-label="삭제">✕</button>`;
    li.querySelector('.doc-title').textContent = d.title;
    li.querySelector('.doc-open').onclick = () => openDoc(d.id);
    li.querySelector('.doc-del').onclick = async () => {
      if (!confirm(`"${d.title}"을(를) 목록에서 지울까요? 만들어 둔 음성도 함께 지워집니다.`)) return;
      await store.deleteDoc(d.id); renderLibrary();
    };
    ul.appendChild(li);
  }
}

async function addFile(file) {
  // 문서를 분석하는 동안 메모리를 많이 쓰는 작업은 멈춘다
  if (playing) pause();
  if (job) job.stop = true;
  if (loadPromise) { toast('음성 모델을 마저 불러온 뒤 문서를 엽니다…', 0); await loadPromise; }
  toast('문서를 읽는 중…', 0);
  try {
    const parsed = await parseFile(file, parseXml);
    if (!parsed.blocks.length) throw new Error(parsed.kind === 'pdf'
      ? '글자를 찾지 못했습니다. 스캔한 PDF는 아직 지원하지 않습니다.' : '본문을 찾지 못했습니다.');
    const doc = { id: Date.now().toString(36), ...parsed, added: Date.now(), pos: { block: 0, sent: 0 }, marks: {} };
    if (parsed.kind === 'pdf' || parsed.kind === 'docx') doc.file = file;   // 원본 보기용
    await store.putDoc(doc);
    toast('');
    openDoc(doc.id);
  } catch (e) {
    console.error(e);
    toast('열 수 없습니다: ' + e.message, 6000);
  }
}

async function addPasted(title, text) {
  const blocks = parseText(text).filter(b => b.text);
  if (!blocks.length) return;
  const doc = { id: Date.now().toString(36), title: title || blocks[0].text.slice(0, 30), kind: 'txt', blocks, added: Date.now(), pos: { block: 0, sent: 0 } };
  await store.putDoc(doc);
  openDoc(doc.id);
}

/* ---------- 읽기 계획 ---------- */
let doc = null, plan = [];
let cur = { block: 0, sent: 0 };

let noteMap = new Map();
const textOf = sent => sent.parts.map(p => p.t).join('');

function buildPlan() {
  const f = settings.filters;
  const opts = { noteMarks: doc.kind === 'pdf', dict: compileDict(settings.dict) };
  const mode = settings.noteMode;   // skip | inline | after | tap
  // 각주 모음: 번호 → 본문, 번호 없는 각주는 문단별로
  noteMap = new Map();
  const loose = new Map();
  doc.blocks.forEach((b, src) => {
    const all = [...(b.notes || []), ...(b.type === 'note' ? [b.text] : [])];
    for (const n of all) {
      const k = noteNumber(n);
      if (k != null) { if (!noteMap.has(k)) noteMap.set(k, noteBody(n)); }
      else { if (!loose.has(src)) loose.set(src, []); loose.get(src).push(n); }
    }
  });
  const noteSents = (n, body) => prepareBlock({ text: (n !== '' ? `각주 ${n}. ` : '각주. ') + body }, f, opts).map(s => ({ ...s, note: n === '' ? true : n }));
  const muted = (b, src, extra = {}) => ({ type: b.type === 'h' ? 'h' : b.type === 'table' ? 'table' : 'p', src, page: b.page, sentences: [{ parts: [{ t: b.text, skip: true }], runs: [] }], ...extra });

  plan = [];
  const matter = f.matter ? matterSkips(doc.blocks) : new Set();
  doc.blocks.forEach((b, src) => {
    if (matter.has(src)) { plan.push(muted(b, src, { matter: true })); return; }
    if (b.type === 'table') {
      if (settings.tableMode !== 'read') { const m = muted(b, src); m.sentences[0].parts[0].t = '[표] ' + b.text; plan.push(m); return; }
      plan.push({ type: 'table', src, page: b.page, sentences: prepareBlock({ text: b.text.replace(/ \| /g, ', ').replace(/ \/ /g, '. ') }, { ...f, numeric: false }, opts) });
      return;
    }
    if (b.type === 'note') {            // 문단에 붙지 않은 각주(PDF 첫 쪽 등)
      if (mode === 'after' && noteNumber(b.text) == null) plan.push({ type: 'note', src, page: b.page, sentences: noteSents('', b.text) });
      else plan.push(muted(b, src, { type: 'note', hiddenNote: true }));
      return;
    }
    let sentences = prepareBlock(b, f, opts);
    if (mode === 'inline') {
      const out = [];
      for (const s of sentences) {
        out.push(s);
        for (const n of noteRefs(textOf(s))) if (noteMap.has(n)) out.push(...noteSents(n, noteMap.get(n)));
      }
      sentences = out;
    }
    plan.push({ type: b.type, src, page: b.page, sentences, toc: b.type === 'h' || looksLikeHeading(b.text) });
    if (mode === 'after') {
      const refs = [...new Set(sentences.flatMap(s => noteRefs(textOf(s))))].filter(n => noteMap.has(n));
      const list = [...refs.map(n => [n, noteMap.get(n)]), ...(loose.get(src) || []).map(t => ['', t])];
      for (const [n, body] of list) plan.push({ type: 'note', src, page: b.page, sentences: noteSents(n, body) });
    }
  });
}
const speakable = i => plan[i] && plan[i].sentences.some(s => s.runs.length);

// 형광펜·메모 키: 원문 블록 번호 + 문장 내용
const markKey = (i, si) => { const it = plan[i], s = it && it.sentences[si]; return s && !s.note ? `${it.src}:${hash(textOf(s))}` : null; };

function renderDoc() {
  const box = $('#content');
  box.innerHTML = '';
  box.style.fontSize = settings.fontSize + 'px';
  const marks = doc.marks || {};
  plan.forEach((it, i) => {
    const el = document.createElement(it.type === 'h' ? 'h3' : 'p');
    el.className = 'blk ' + it.type + (speakable(i) ? '' : ' mute') + (it.hiddenNote ? ' hidden-note' : '');
    el.dataset.i = i;
    it.sentences.forEach((s, si) => {
      const sp = document.createElement('span');
      sp.className = 'sent' + (s.note ? ' inline-note' : '');
      sp.dataset.i = i; sp.dataset.s = si;
      const k = markKey(i, si);
      if (k && marks[k]) { if (marks[k].hl) sp.classList.add('marked'); if (marks[k].memo || marks[k].voices?.length) sp.classList.add('has-memo'); }
      for (const p of s.parts) {
        if (p.skip && /^[⁽]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+[⁾)]?$/.test(p.t) && noteRefs(p.t).some(n => noteMap.has(n))) {
          const b = document.createElement('button');
          b.className = 'fn'; b.textContent = p.t; b.dataset.n = noteRefs(p.t)[0];
          b.setAttribute('aria-label', `각주 ${b.dataset.n}`);
          sp.appendChild(b);
        } else if (p.skip) { const k2 = document.createElement('span'); k2.className = 'skip'; k2.textContent = p.t; sp.appendChild(k2); }
        else sp.appendChild(document.createTextNode(p.t));
      }
      el.appendChild(sp);
      el.appendChild(document.createTextNode(' '));
    });
    box.appendChild(el);
  });
}

async function openDoc(id) {
  doc = await store.getDoc(id);
  if (!doc) return;
  doc.opened = Date.now();
  store.putDoc(doc);
  cur = { block: 0, sent: 0, ...(doc.pos || {}) };
  buildPlan();
  await loadCachedKeys();
  if (cur.block >= plan.length) cur = { block: 0, sent: 0 };
  $('#docTitle').textContent = doc.title;
  document.title = doc.title + ' — 낭독';
  show('reader');
  renderDoc();
  highlight(cur.block, cur.sent, true);
  updateMediaSession();
}

/* ---------- 음성 생성 ---------- */
function hash(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
const unitKey = (i, si) => hash([ENGINE_VER, 'mp3', settings.kbps, settings.voice, settings.steps, plan[i].type,
  si === lastSpeakableSent(i) ? 'end' : '', JSON.stringify(plan[i].sentences[si].runs)].join('|'));
const lastSpeakableSent = i => { const ss = plan[i].sentences; for (let k = ss.length - 1; k >= 0; k--) if (ss[k].runs.length) return k; return -1; };

// 만들어 둔 문장 음성의 키 목록(빠른 확인용)
let cachedKeys = new Set();
async function loadCachedKeys() { cachedKeys = new Set(doc ? await store.audioKeys(doc.id) : []); }
const isCached = (i, si) => cachedKeys.has(unitKey(i, si));

// 생성 속도 측정(화면에 있을 때만): 만든 음성 길이 ÷ 걸린 시간
const speedMeter = { audio: 0, wall: 0, chars: 0 };
const genSpeed = () => speedMeter.wall > 3 ? speedMeter.audio / speedMeter.wall : 0;
const secPerChar = () => speedMeter.chars > 200 ? speedMeter.wall / speedMeter.chars : null;

// 음성 기록을 메모리에도 들고 있어, 재생 파일을 이어 붙일 때 보관함을 매번 읽지 않는다
const recCache = new Map();
async function getRec(key) {
  if (recCache.has(key)) return recCache.get(key);
  const r = await store.getAudio(key);
  if (r && r.dur) recCache.set(key, r);
  return r && r.dur ? r : null;
}

// 여러 문장의 음성을 한꺼번에 만든다(배치 합성). 이미 만든 문장은 꺼내 온다 → rec[]
const inflight = new Map();
function makeUnits(units) {
  const keys = units.map(u => unitKey(...u));
  const todo = [];
  const result = keys.map((key, k) => {
    if (inflight.has(key)) return inflight.get(key);
    let ok, fail;
    const p = new Promise((a, b) => { ok = a; fail = b; });
    inflight.set(key, p);
    p.catch(() => {}).finally(() => inflight.delete(key));
    todo.push({ u: units[k], key, ok, fail });
    return p;
  });
  if (todo.length) (async () => {
    const need = [];
    for (const t of todo) { const hit = await getRec(t.key); if (hit) t.ok(hit); else need.push(t); }
    if (!need.length) return;
    try {
      const lame = await ensureLame();
      // 각 문장을 합성 덩어리로 나눈다
      const items = [], plans = [];
      for (const t of need) {
        const [i, si] = t.u;
        const runs = plan[i].sentences[si].runs;
        const parts = [];
        runs.forEach((r, ri) => {
          const chunks = chunkForSynth(r.text, r.lang);
          chunks.forEach((c, ci) => {
            const last = ri === runs.length - 1 && ci === chunks.length - 1;
            const txt = !last && !/[,.;:!?]$/.test(c) ? c + ',' : c;
            parts.push({ idx: items.length, last });
            items.push({ text: txt, lang: r.lang });
          });
        });
        plans.push(parts);
      }
      const visible = !document.hidden;
      const t0 = performance.now();
      const wavs = await synthMany(items);
      const wall = (performance.now() - t0) / 1000;
      const sr = 44100;
      let audioSec = 0;
      for (let n = 0; n < need.length; n++) {
        const { u: [i, si], key } = need[n];
        const pieces = [];
        let len = 0;
        const silence = sec => { const z = new Float32Array(Math.round(sec * sr)); pieces.push(z); len += z.length; };
        for (const part of plans[n]) {
          pieces.push(wavs[part.idx]); len += wavs[part.idx].length;
          if (!part.last) silence(0.08);
        }
        silence(plan[i].type === 'h' ? 0.7 : si === lastSpeakableSent(i) ? 0.55 : 0.3);
        const all = new Float32Array(len);
        let o = 0;
        for (const x of pieces) { all.set(x, o); o += x.length; }
        audioSec += len / sr;
        const bytes = encodeMp3(all, settings.kbps, lame);
        const rec = { key, docId: doc.id, blob: new Blob([bytes], { type: 'audio/mpeg' }), dur: mp3Duration(bytes) };
        await store.putAudio(rec).catch(e => console.warn('저장 실패', e));
        recCache.set(key, rec); cachedKeys.add(key);
        need[n].ok(rec);
      }
      if (visible && !document.hidden) {
        speedMeter.audio += audioSec; speedMeter.wall += wall;
        speedMeter.chars += items.reduce((a, it) => a + it.text.length, 0);
      }
    } catch (e) { for (const t of need) t.fail(e); }
  })();
  return Promise.all(result);
}
const unitAudio = async (i, si) => (await makeUnits([[i, si]]))[0];

// 아이폰은 버튼을 누른 직후에만 소리 재생을 허용한다.
// ▶를 누르는 순간 들리지 않는 짧은 소리를 먼저 재생해 두면, 모델을 불러온 뒤 시작하는 음성도 막히지 않는다.
const SILENT = (() => {
  const b = new Uint8Array(encodeWav(new Float32Array(2205), 22050));
  let bin = ''; for (const x of b) bin += String.fromCharCode(x);
  return 'data:audio/wav;base64,' + btoa(bin);
})();
function unlockAudio() {
  if (playing) return;
  try {
    internalPause = true;
    audio.src = SILENT;
    const p = audio.play();
    if (p) p.then(() => { audio.pause(); internalPause = false; }).catch(() => { internalPause = false; });
  } catch { internalPause = false; }
  if ('speechSynthesis' in window && settings.engine !== 'supertonic') { try { speechSynthesis.resume(); } catch {} }
}

/* ---------- 재생: 만들어 둔 문장들을 MP3 하나로 이어 붙여 재생 ----------
   한 파일이 끝날 때까지는 코드가 돌지 않아도 되므로, 아이폰에서 다른 앱을 써도 계속 들린다. */
const audio = $('#audio');
let playing = false, token = 0, url = null;
let seg = null;               // { marks:[{i,si,t0,t1}], end:[i,si] 마지막 문장, dur }
const SEG_MAX_SEC = 30 * 60;  // 한 파일 최대 30분(메모리 절약)

function nextSpeakable(i, dir = 1) {
  for (let k = i; k >= 0 && k < plan.length; k += dir) if (speakable(k)) return k;
  return -1;
}
// (i, si)부터 읽을 수 있는 다음 문장
function nextUnit(i, si) {
  for (let k = i; k < plan.length; k++) {
    const ss = plan[k].sentences;
    for (let j = k === i ? si : 0; j < ss.length; j++) if (ss[j].runs.length) return [k, j];
  }
  return null;
}
const after = u => nextUnit(u[0], u[1] + 1);

// u부터 이어서 만들어 둔 문장들로 재생 파일을 만든다(첫 문장은 필요하면 지금 만든다)
async function buildSegment(u) {
  const recs = [await unitAudio(...u)];
  const units = [u];
  let total = recs[0].dur || 0;
  const lim = timerLimit(u);   // 타이머가 있으면 그 지점에서 파일을 끝낸다(다른 앱을 쓰는 중에도 정확히 멈추도록)
  for (let v = after(u); v && total < Math.min(SEG_MAX_SEC, lim.sec) && isCached(...v) && (lim.block == null || v[0] < lim.block); v = after(v)) {
    const r = await getRec(unitKey(...v));
    if (!r) break;
    recs.push(r); units.push(v); total += r.dur;
  }
  const marks = [];
  let t = 0;
  recs.forEach((r, k) => { marks.push({ i: units[k][0], si: units[k][1], t0: t, t1: t + r.dur }); t += r.dur; });
  return { blob: new Blob(recs.map(r => r.blob), { type: 'audio/mpeg' }), marks, end: units[units.length - 1], dur: t };
}

async function play(fromBlock = cur.block, fromSent = cur.sent, offset = 0) {
  const my = ++token;
  playing = true;
  renderPlayBtn();
  const u = nextUnit(fromBlock, fromSent);
  if (!u) { stop(); toast('끝까지 읽었습니다.'); return; }
  const [i, si] = u;
  cur = { block: i, sent: si };
  highlight(i, si);
  savePos();
  if (settings.engine === 'supertonic' && ['idle', 'loading', 'none'].includes(model.state)) {
    setStatus('음성 모델 불러오는 중… (처음 한 번, 몇 초 걸립니다)');
    await ensureModel();
    if (my !== token) return;
    setStatus('');
  }
  if (settings.engine === 'supertonic' && model.state !== 'ready' && !warnedDevice) {
    warnedDevice = true;
    const why = { downloading: '음성 모델을 받는 중이라', need: '음성 모델을 받지 않아서', crashed: '음성 모델을 쓰다 앱이 멈춘 적이 있어', error: '음성 모델 오류로', safe: '안전 모드라' }[model.state] || '음성 모델이 준비되지 않아';
    toast(`${why} 기기 음성으로 읽습니다. 설정 → 음성 모델에서 확인할 수 있습니다.`, 6000);
  }
  if (!useSupertonic()) return speakWithDevice(i, si, my);

  if (!isCached(i, si)) setStatus('음성 만드는 중…');
  let s;
  try { s = await buildSegment(u); }
  catch (e) { console.error(e); toast('음성 생성 실패: ' + e.message, 5000); stop(); return; }
  if (my !== token) return;
  await startSegment(s, offset, my);
  generateAhead(my);
}

async function startSegment(s, offset, my) {
  seg = s;
  internalPause = true;
  const old = url;
  url = URL.createObjectURL(s.blob);
  audio.src = url;
  audio.playbackRate = settings.rate;
  audio.preservesPitch = true;
  if (offset > 0) await new Promise(ok => { audio.addEventListener('loadedmetadata', ok, { once: true }); setTimeout(ok, 1500); });
  if (offset > 0) try { audio.currentTime = offset; } catch {}
  try { await audio.play(); }
  catch (e) {
    internalPause = false;
    if (my === token) { playing = false; renderPlayBtn(); setStatus('재생이 막혔습니다. ▶를 한 번 더 눌러 주세요.'); }
    return;
  }
  internalPause = false;
  if (old) setTimeout(() => URL.revokeObjectURL(old), 2000);
  setStatus('');
  updateBuffer();
  if (!ticking) tick();
}

// 재생 위치에 맞춰 문장 강조, 그리고 더 만들어 둔 문장이 많으면 문장 경계에서 파일을 늘려 다시 이어 붙인다
let ticking = false, lastExtend = 0;
function tick() {
  if (!playing || !seg) { ticking = false; return; }
  ticking = true;
  const t = audio.currentTime;
  const m = seg.marks.find(x => t >= x.t0 && t < x.t1);
  if (m && (cur.block !== m.i || cur.sent !== m.si)) {
    cur = { block: m.i, sent: m.si };
    highlight(m.i, m.si);
    savePos();
    maybeExtend(m, t);
  }
  updateBufferThrottled();
  requestAnimationFrame(tick);
}
function cachedRunAfter(u) { let n = 0, v = after(u); while (v && isCached(...v)) { n++; v = after(v); } return n; }
async function maybeExtend(m, t) {
  if (document.visibilityState !== 'visible' || Date.now() - lastExtend < 8000) return;
  const remaining = seg.dur - t;
  if (remaining > SEG_MAX_SEC * 0.5 || cachedRunAfter(seg.end) < 2) return;
  lastExtend = Date.now();
  const my = token;
  const s = await buildSegment([m.i, m.si]);
  if (my !== token || !playing) return;
  const now = audio.currentTime;
  if (now < m.t0 || now >= m.t1) return;            // 그새 문장이 바뀌었으면 다음 기회에
  await startSegment(s, now - m.t0, my);
}

// 재생하는 동안 앞쪽 문장을 문서 끝까지 계속 만들어 둔다(앱이 화면에 있을 때만 동작)
let aheadRunning = 0;
async function generateAhead(my) {
  if (aheadRunning === my) return;
  aheadRunning = my;
  try {
    for (;;) {
      if (my !== token || !playing) return;
      const group = [];
      for (let v = after([cur.block, cur.sent]); v && group.length < Math.max(1, model.batch || 1); v = after(v)) if (!isCached(...v)) group.push(v);
      if (!group.length) return;
      try { await makeUnits(group); } catch { return; }
      updateBuffer();
    }
  } finally { if (aheadRunning === my) aheadRunning = 0; }
}

// 지금 재생 파일에 남은 시간 = 다른 앱으로 넘어가도 들을 수 있는 분량
let bufTimer = 0;
function updateBufferThrottled() { if (Date.now() - bufTimer > 2000) { bufTimer = Date.now(); updateBuffer(); } }
function updateBuffer() {
  const el = $('#bufInfo');
  if (!seg || !playing || !useSupertonic()) { el.textContent = ''; return; }
  const rate = settings.rate || 1;
  const left = Math.max(0, (seg.dur - audio.currentTime) / rate);
  let ahead = left;
  for (let v = after(seg.end); v && isCached(...v); v = after(v)) ahead += (recCache.get(unitKey(...v))?.dur || 0) / rate;
  const fmt = x => x < 60 ? Math.ceil(x) + '초' : Math.floor(x / 60) + '분';
  const sp = genSpeed();
  el.textContent = (timer ? `⏲ ${timer.kind === 'time' ? Math.max(0, Math.ceil((timer.until - Date.now()) / 60000)) + '분 뒤' : timer.label + '에서'} 멈춤 · ` : '') + `다른 앱을 써도 계속 들리는 분량 약 ${fmt(left)} · 만들어 둔 분량 약 ${fmt(ahead)}` + (sp ? ` · 생성 속도 재생의 ${sp.toFixed(1)}배` : '');
}
let warnedDevice = false;

const isSilent = () => audio.src.startsWith('data:');   // 재생 권한 확보용 무음
audio.addEventListener('ended', () => {
  if (!playing || !seg || isSilent()) return;
  const n = after(seg.end);
  if (timerDue(n)) return;
  if (!n) { stop(); toast('끝까지 읽었습니다.'); return; }
  play(n[0], n[1]);
});
audio.addEventListener('playing', () => { if (!isSilent()) setStatus(''); });
// 전화·다른 앱 소리 등으로 시스템이 멈춘 경우: 재생 상태를 맞추고 알림
let internalPause = false, retried = false;
audio.addEventListener('pause', () => {
  if (internalPause || !playing || audio.ended || !audio.paused || isSilent()) return;
  playing = false; token++;
  renderPlayBtn(); savePos(); updateBuffer();
  setStatus('일시정지됨 — 다른 소리나 전화 때문에 멈췄습니다');
});
audio.addEventListener('error', () => {
  if (!playing || retried || isSilent()) return;
  retried = true;
  setTimeout(() => { retried = false; }, 5000);
  play(cur.block, cur.sent);
});
audio.addEventListener('waiting', () => { if (!isSilent()) setStatus('불러오는 중…'); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) { updateBuffer(); if (playing && useSupertonic()) generateAhead(token); } });

function pause() {
  playing = false; token++;
  internalPause = true;
  audio.pause();
  internalPause = false;
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  renderPlayBtn(); savePos(); updateBuffer();
}
function stop() { pause(); setStatus(''); }

/* 기기 기본 음성(예비) */
function pickVoice(lang) {
  const vs = speechSynthesis.getVoices().filter(v => v.lang.replace('_', '-').toLowerCase().startsWith(lang));
  return vs.find(v => /natural|neural|premium|enhanced|siri|yuna|heami|sunhi|google/i.test(v.name)) || vs[0] || null;
}
function speakWithDevice(i, si, my) {
  if (!('speechSynthesis' in window)) { toast('이 브라우저에는 음성 기능이 없습니다.'); stop(); return; }
  speechSynthesis.cancel();
  const sents = plan[i].sentences;
  const step = s => {
    if (my !== token) return;
    while (s < sents.length && !sents[s].runs.length) s++;
    if (s >= sents.length) {
      const n = nextSpeakable(i + 1);
      if (n < 0) { stop(); toast('끝까지 읽었습니다.'); return; }
      if (timerDue([n, 0])) return;
      play(n, 0); return;
    }
    cur = { block: i, sent: s };
    highlight(i, s); savePos();
    const runs = sents[s].runs;
    let r = 0;
    const say = () => {
      if (my !== token) return;
      if (r >= runs.length) return step(s + 1);
      const u = new SpeechSynthesisUtterance(runs[r].text);
      u.lang = runs[r].lang === 'en' ? 'en-US' : 'ko-KR';
      const v = pickVoice(runs[r].lang); if (v) u.voice = v;
      u.rate = settings.rate;
      u.onend = () => { r++; say(); };
      u.onerror = () => { r++; say(); };
      speechSynthesis.speak(u);
    };
    say();
  };
  step(si);
}

/* ---------- 하이라이트·위치 ---------- */
let userScrollAt = 0;
window.addEventListener('wheel', () => userScrollAt = Date.now(), { passive: true });
window.addEventListener('touchmove', () => userScrollAt = Date.now(), { passive: true });
function highlight(i, s, force = false) {
  $$('.sent.now').forEach(e => e.classList.remove('now'));
  $$('.blk.now').forEach(e => e.classList.remove('now'));
  const b = document.querySelector(`.blk[data-i="${i}"]`);
  if (b) b.classList.add('now');
  const el = document.querySelector(`.sent[data-i="${i}"][data-s="${s}"]`);
  if (!el) return;
  el.classList.add('now');
  if (!force && Date.now() - userScrollAt < 4000) return;
  const r = el.getBoundingClientRect();
  const top = 70, bottom = window.innerHeight - 110;
  if (force || r.top < top || r.bottom > bottom) el.scrollIntoView({ block: 'center', behavior: force ? 'auto' : 'smooth' });
}
let saveTimer = null;
function savePos() {
  if (!doc) return;
  doc.pos = { ...cur };
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => store.putDoc(doc), 800);
}

/* ---------- 미디어 세션(잠금 화면 조작) ---------- */
function updateMediaSession() {
  if (!('mediaSession' in navigator) || !doc) return;
  navigator.mediaSession.metadata = new MediaMetadata({ title: doc.title, artist: '낭독', artwork: [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }] });
  navigator.mediaSession.setActionHandler('play', () => { unlockAudio(); play(); });
  navigator.mediaSession.setActionHandler('pause', () => pause());
  navigator.mediaSession.setActionHandler('nexttrack', () => jump(1));
  navigator.mediaSession.setActionHandler('previoustrack', () => jump(-1));
  try { navigator.mediaSession.setActionHandler('seekbackward', () => { audio.currentTime = Math.max(0, audio.currentTime - 10); }); } catch {}
  try { navigator.mediaSession.setActionHandler('seekforward', () => { audio.currentTime += 10; }); } catch {}
}
function jump(dir) {
  const n = nextSpeakable(cur.block + dir, dir);
  if (n < 0) return;
  cur = { block: n, sent: 0 };
  if (playing) play(n, 0); else { highlight(n, 0, true); savePos(); }
}

/* ---------- 전체 미리 만들기 ---------- */
// 긴 작업(전체 미리 만들기, MP3 내보내기): 화면 꺼짐 방지, 남은 시간 표시, 멈춰도 이어서
let job = null;   // { kind, stop }
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch {}
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && job) keepAwake(true); });

function showJob(text, buttons = []) {
  const bar = $('#jobBar');
  bar.hidden = !text;
  $('#jobText').textContent = text || '';
  const box = $('#jobBtns'); box.innerHTML = '';
  for (const [label, fn, cls] of buttons) {
    const b = document.createElement('button'); b.className = cls || 'ghost small'; b.textContent = label; b.onclick = fn; box.appendChild(b);
  }
  $('#prebuildState').textContent = text || $('#prebuildState').textContent;
}
const fmtLeft = sec => sec < 60 ? '1분 이내' : sec < 3600 ? `약 ${Math.round(sec / 60)}분` : `약 ${Math.floor(sec / 3600)}시간 ${Math.round((sec % 3600) / 60)}분`;

// 문서의 모든 문장 음성을 만든다. 이미 만든 문장은 건너뛴다.
async function runAll(kind) {
  if (!job && !useSupertonic()) { toast('음성 모델 불러오는 중…', 0); await ensureModel(); toast(''); }
  if (!useSupertonic()) { toast('먼저 설정에서 음성 모델을 받아 주세요.'); return null; }
  if (job) { job.stop = true; return null; }
  const myDoc = doc;
  job = { kind, stop: false };
  keepAwake(true);
  $('#settings').open && $('#settings').close();
  const label = kind === 'mp3' ? 'MP3 만드는 중' : '음성 미리 만드는 중';
  const units = [];
  for (let u = nextUnit(0, 0); u; u = nextUnit(u[0], u[1] + 1)) units.push(u);
  const todoChars = units.filter(u => !isCached(...u)).reduce((a, u) => a + textOf(plan[u[0]].sentences[u[1]]).length, 0);
  let doneChars = 0, ok = true;
  const recs = [];
  const G = Math.max(4, (model.batch || 1) * 2);
  for (let k = 0; k < units.length; k += G) {
    if (job.stop || doc !== myDoc) { ok = false; break; }
    const group = units.slice(k, k + G);
    for (const u of group) if (!isCached(...u)) doneChars += textOf(plan[u[0]].sentences[u[1]]).length;
    try { recs.push(...await makeUnits(group)); }
    catch (e) { toast('생성 실패: ' + e.message, 5000); ok = false; break; }
    const spc = secPerChar(), sp = genSpeed();
    const left = spc ? spc * Math.max(0, todoChars - doneChars) : null;
    showJob(`${label} ${Math.min(k + G, units.length)}/${units.length} 문장` + (left != null && todoChars > doneChars ? ` · 남은 시간 ${fmtLeft(left)}` : '') +
      (sp ? ` · 재생의 ${sp.toFixed(1)}배 속도` : '') + ' · 화면을 켜 두세요', [['멈춤', () => { if (job) job.stop = true; }]]);
  }
  keepAwake(false);
  job = null;
  if (!ok) {
    showJob(`멈췄습니다. 만든 문장은 저장되어 있어 다시 누르면 이어서 만듭니다.`, [['닫기', () => showJob('')]]);
    return null;
  }
  return recs;
}

async function prebuildAll() {
  const recs = await runAll('prebuild');
  if (recs) showJob('이 문서의 음성을 모두 만들었습니다. 다른 앱을 쓰거나 오프라인에서도 끝까지 들을 수 있습니다.', [['닫기', () => showJob('')]]);
}

/* ---------- 상태 표시 ---------- */
let toastTimer = null;
function toast(msg, ms = 3000) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = !msg;
  clearTimeout(toastTimer);
  if (msg && ms) toastTimer = setTimeout(() => t.hidden = true, ms);
}
function setStatus(s) { $('#status').textContent = s; }
function renderPlayBtn() {
  $('#playBtn').textContent = playing ? '❚❚' : '▶';
  $('#playBtn').setAttribute('aria-label', playing ? '일시정지' : '재생');
}
function renderModelStatus() {
  const el = $('#modelStatus'), btn = $('#modelBtn'), bar = $('#modelBar');
  const map = {
    none: '확인 중…', need: '받지 않음 (지금은 기기 음성으로 읽습니다)',
    idle: '받아 둠 — 처음 재생할 때 불러옵니다', safe: '안전 모드 — 불러오지 않음',
    downloading: `받는 중 ${Math.round((model.p || 0) * 100)}%`, loading: '불러오는 중…',
    ready: `준비됨 (${model.backend === 'webgpu' ? 'WebGPU 가속' : 'CPU'})`, error: '오류: ' + (model.err || ''),
    crashed: '음성 모델을 쓰다가 앱이 두 번 연달아 멈췄습니다. 지금은 기기 음성으로 읽습니다.',
  };
  el.textContent = map[model.state] || '';
  btn.hidden = !(model.state === 'need' || model.state === 'error' || model.state === 'crashed');
  btn.textContent = model.state === 'crashed' ? '음성 모델 다시 불러오기' : '음성 모델 받기 (약 190MB, Wi‑Fi 권장)';
  bar.hidden = model.state !== 'downloading';
  bar.value = model.p || 0;
  $('#modelClear').hidden = model.state !== 'ready';
  $('#modelPill').textContent = model.state === 'ready' ? '' : model.state === 'downloading' ? `모델 ${Math.round(model.p * 100)}%` : '';
}

/* ---------- 설정 창 ---------- */
function openSettings() {
  const f = settings.filters;
  $('#setEngine').value = settings.engine;
  $('#setVoice').value = settings.voice;
  $('#setSteps').value = settings.steps; $('#stepsVal').textContent = settings.steps;
  $('#setNote').value = settings.noteMode;
  $('#setKbps').value = String(settings.kbps);
  $('#setCpu').checked = !!settings.cpuMode;
  $('#setTable').value = settings.tableMode;
  for (const k of Object.keys(DEFAULT_FILTERS)) { const c = $('#f_' + k); if (c) c.checked = !!f[k]; }
  $('#prebuildRow').hidden = !doc || $('#reader').hidden;
  $('#appVersion').textContent = '낭독 v' + APP_VERSION;
  $('#settings').showModal();
}
function readSettings() {
  const before = JSON.stringify(settings);
  settings.engine = $('#setEngine').value;
  settings.voice = $('#setVoice').value;
  if (+$('#setSteps').value !== settings.steps) { settings.steps = +$('#setSteps').value; settings.stepsUser = true; }
  settings.noteMode = $('#setNote').value;
  settings.kbps = +$('#setKbps').value;
  const cpu = $('#setCpu').checked;
  if (cpu !== !!settings.cpuMode) { settings.cpuMode = cpu; resetModelEngine(); }
  settings.tableMode = $('#setTable').value;
  for (const k of Object.keys(DEFAULT_FILTERS)) { const c = $('#f_' + k); if (c) settings.filters[k] = c.checked; }
  saveSettings();
  if (before !== JSON.stringify(settings) && doc && !$('#reader').hidden) {
    const wasPlaying = playing;
    pause();
    buildPlan(); renderDoc(); highlight(cur.block, cur.sent, true);
    if (wasPlaying) play();
  }
}
async function previewVoice() {
  if (!useSupertonic()) { toast('음성 모델 불러오는 중…', 0); await ensureModel(); toast(''); }
  if (!useSupertonic()) { toast('음성 모델을 받은 뒤 미리 들을 수 있습니다.'); return; }
  readSettings();
  toast('미리듣기 만드는 중…', 0);
  try {
    const a = await synth('칼롱은 시장이 경제학에 의해 수행된다고 주장한다.', 'ko');
    const b = await synth('This study examines how audio-assisted reading works.', 'en');
    const all = new Float32Array(a.wav.length + b.wav.length + 8000);
    all.set(a.wav); all.set(b.wav, a.wav.length + 8000);
    const u = URL.createObjectURL(new Blob([encodeWav(all, a.sr)], { type: 'audio/wav' }));
    const p = new Audio(u); p.play(); p.onended = () => URL.revokeObjectURL(u);
    toast('');
  } catch (e) { toast('미리듣기 실패: ' + e.message); }
}

/* ---------- 각주 터치 ---------- */
let noteShown = null;
function showNote(n) {
  noteShown = n;
  $('#noteNum').textContent = `각주 ${n}`;
  $('#noteText').textContent = noteMap.get(n) || '';
  $('#noteDlg').showModal();
}
// 지금 읽던 곳을 잠깐 멈추고 짧은 글을 읽은 뒤 이어서 읽는다
async function speakAside(text) {
  const resume = playing;
  pause();
  const sents = prepareBlock({ text }, settings.filters, { dict: compileDict(settings.dict) });
  try {
    if (useSupertonic()) {
      const pieces = [];
      for (const s of sents) for (const r of s.runs) for (const c of chunkForSynth(r.text, r.lang)) {
        const o = await synth(c, r.lang); pieces.push(o.wav, new Float32Array(Math.round(o.sr * 0.25)));
      }
      const all = new Float32Array(pieces.reduce((a, x) => a + x.length, 0));
      let o = 0; for (const x of pieces) { all.set(x, o); o += x.length; }
      const u = URL.createObjectURL(new Blob([encodeWav(all, 44100)], { type: 'audio/wav' }));
      const a = new Audio(u); a.playbackRate = settings.rate;
      await new Promise(ok => { a.onended = ok; a.onerror = ok; a.play().catch(ok); });
      URL.revokeObjectURL(u);
    } else if ('speechSynthesis' in window) {
      for (const s of sents) for (const r of s.runs) await new Promise(ok => {
        const u = new SpeechSynthesisUtterance(r.text); u.lang = r.lang === 'en' ? 'en-US' : 'ko-KR'; u.rate = settings.rate;
        const v = pickVoice(r.lang); if (v) u.voice = v; u.onend = ok; u.onerror = ok; speechSynthesis.speak(u);
      });
    }
  } catch (e) { toast('읽기 실패: ' + e.message); }
  if (resume) play(cur.block, cur.sent);
}

/* ---------- 형광펜·메모 ---------- */
function markAt(i, si, create = false) {
  const k = markKey(i, si);
  if (!k) return null;
  doc.marks = doc.marks || {};
  if (!doc.marks[k] && create) {
    const it = plan[i];
    doc.marks[k] = { src: it.src, page: it.page, text: textOf(it.sentences[si]), hl: false, memo: '', voices: [], t: Date.now() };
  }
  return doc.marks[k] || null;
}
function cleanupMark(i, si) {
  const k = markKey(i, si), m = k && doc.marks[k];
  if (m && !m.hl && !m.memo && !m.voices.length) delete doc.marks[k];
}
function refreshSentence(i, si) {
  const el = document.querySelector(`.sent[data-i="${i}"][data-s="${si}"]`);
  const m = markAt(i, si);
  if (!el) return;
  el.classList.toggle('marked', !!m?.hl);
  el.classList.toggle('has-memo', !!(m && (m.memo || m.voices.length)));
}
function toggleHighlight(i = cur.block, si = cur.sent) {
  const m = markAt(i, si, true);
  if (!m) return;
  m.hl = !m.hl;
  cleanupMark(i, si);
  refreshSentence(i, si);
  store.putDoc(doc);
  toast(m.hl ? '형광펜을 칠했습니다.' : '형광펜을 지웠습니다.', 1200);
}

let memoTarget = null, recorder = null, recChunks = [], recStart = 0;
async function openMemo(i = cur.block, si = cur.sent) {
  if (!markKey(i, si)) return;
  memoTarget = [i, si];
  const m = markAt(i, si) || { memo: '', voices: [] };
  $('#memoSent').textContent = textOf(plan[i].sentences[si]);
  $('#memoText').value = m.memo || '';
  renderVoiceList(m.voices || []);
  $('#recBtn').textContent = '● 음성 메모 녹음';
  $('#memoDlg').showModal();
}
async function renderVoiceList(ids) {
  const ul = $('#voiceList');
  ul.innerHTML = '';
  for (const id of ids) {
    const rec = await store.getMemo(id);
    if (!rec) continue;
    const li = document.createElement('li');
    li.innerHTML = `<button class="ghost small">▶ ${fmtTime(rec.dur)}</button> <button class="ghost small danger">지우기</button>`;
    li.children[0].onclick = e => { e.preventDefault(); const u = URL.createObjectURL(rec.blob); const a = new Audio(u); a.onended = () => URL.revokeObjectURL(u); a.play(); };
    li.children[1].onclick = async e => {
      e.preventDefault();
      await store.deleteMemo(id);
      const m = markAt(...memoTarget); m.voices = m.voices.filter(v => v !== id);
      store.putDoc(doc); renderVoiceList(m.voices); refreshSentence(...memoTarget);
    };
    ul.appendChild(li);
  }
}
const fmtTime = s => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
async function toggleRecord() {
  if (recorder) { recorder.stop(); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const wasPlaying = playing; if (wasPlaying) pause();
    recChunks = [];
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = e => e.data.size && recChunks.push(e.data);
    recorder.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      const blob = new Blob(recChunks, { type: recorder.mimeType || 'audio/webm' });
      recorder = null;
      $('#recBtn').textContent = '● 음성 메모 녹음';
      const id = doc.id + ':' + Date.now().toString(36);
      await store.putMemo({ id, docId: doc.id, blob, dur: (Date.now() - recStart) / 1000 });
      const m = markAt(...memoTarget, true); m.voices.push(id);
      await store.putDoc(doc); renderVoiceList(m.voices); refreshSentence(...memoTarget);
    };
    recStart = Date.now();
    recorder.start();
    $('#recBtn').textContent = '■ 녹음 멈추기';
  } catch (e) { toast('마이크를 쓸 수 없습니다: ' + e.message, 4000); }
}
function saveMemo() {
  if (!memoTarget) return;
  if (recorder) recorder.stop();
  const m = markAt(...memoTarget, true);
  m.memo = $('#memoText').value.trim();
  cleanupMark(...memoTarget);
  refreshSentence(...memoTarget);
  store.putDoc(doc);
}

/* ---------- 노트(형광펜·메모 모아 보기) ---------- */
function sortedMarks() {
  return Object.entries(doc.marks || {}).sort((a, b) => a[1].src - b[1].src || a[1].t - b[1].t);
}
function openNotes() {
  const ul = $('#notesList');
  ul.innerHTML = '';
  const list = sortedMarks();
  $('#notesEmpty').hidden = list.length > 0;
  for (const [k, m] of list) {
    const li = document.createElement('li');
    li.className = m.hl ? 'marked-item' : '';
    const q = document.createElement('blockquote'); q.textContent = m.text; li.appendChild(q);
    if (m.memo) { const p = document.createElement('p'); p.className = 'memo'; p.textContent = m.memo; li.appendChild(p); }
    const meta = document.createElement('p'); meta.className = 'hint';
    meta.textContent = [m.page != null ? `${m.page + 1}쪽` : '', m.voices?.length ? `음성 메모 ${m.voices.length}개` : ''].filter(Boolean).join(' · ');
    li.appendChild(meta);
    li.onclick = () => {
      const i = plan.findIndex((it, idx) => it.sentences.some((s, si) => markKey(idx, si) === k));
      if (i < 0) return;
      const si = plan[i].sentences.findIndex((s, j) => markKey(i, j) === k);
      $('#notesDlg').close();
      cur = { block: i, sent: si }; highlight(i, si, true); savePos();
      openMemo(i, si);
    };
    ul.appendChild(li);
  }
  $('#notesDlg').showModal();
}
function toMarkdown() {
  const list = sortedMarks();
  const d = new Date();
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  let md = `# ${doc.title}\n\n- 내보낸 날짜: ${date}\n- 형광펜 ${list.filter(([, m]) => m.hl).length}개 · 메모 ${list.filter(([, m]) => m.memo || m.voices?.length).length}개\n\n## 형광펜과 메모\n\n`;
  for (const [, m] of list) {
    md += `> ${m.text.replace(/\n/g, ' ')}\n`;
    if (m.page != null) md += `> — ${m.page + 1}쪽\n`;
    md += '\n';
    if (m.memo) md += `${m.memo}\n\n`;
    if (m.voices?.length) md += `*(음성 메모 ${m.voices.length}개 — 낭독 앱에서 들을 수 있음)*\n\n`;
    md += '---\n\n';
  }
  return md;
}
async function saveFile(blob, name) {
  const file = new File([blob], name, { type: blob.type });
  const mobile = /iPhone|iPad|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.userAgent));
  if (mobile && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const u = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  if (mobile) setTimeout(() => window.open(u, '_blank'), 300);   // 다운로드가 막히면 새 창에서 열어 공유 버튼으로 저장
  setTimeout(() => URL.revokeObjectURL(u), 120000);
}
const safeName = t => t.replace(/[\\/:*?"<>|#&']/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || '낭독';

/* ---------- 원본 보기 ---------- */
let orig = { pdf: null, page: 0, crop: true, rendering: false };
async function openOriginal() {
  if (!doc.file) { toast(doc.kind === 'pdf' || doc.kind === 'docx' ? '이 문서는 원본이 저장되어 있지 않습니다. 목록에서 지우고 다시 열면 원본 보기를 쓸 수 있습니다.' : '원본 보기는 PDF와 DOCX만 지원합니다.', 5000); return; }
  $('#origView').hidden = false;
  document.body.classList.add('orig-open');
  const box = $('#origPages');
  box.innerHTML = '<p class="hint">원본을 여는 중…</p>';
  try {
    if (doc.kind === 'pdf') {
      $('#origPdfBar').hidden = false;
      const pdfjs = await getPdfjs();
      orig.task = pdfjs.getDocument(pdfOpts(await doc.file.arrayBuffer()));
      orig.pdf = await orig.task.promise;
      orig.page = plan[cur.block]?.page ?? 0;
      await renderOrigPage();
    } else {
      $('#origPdfBar').hidden = true;
      await getZip();
      if (!globalThis.docx) await loadScript(LIBS.docxPreview);
      box.innerHTML = '';
      await globalThis.docx.renderAsync(doc.file, box, null, { inWrapper: false, ignoreWidth: true, ignoreHeight: true });
    }
  } catch (e) { box.innerHTML = ''; toast('원본을 열 수 없습니다: ' + e.message, 5000); }
}
function closeOriginal() {
  $('#origView').hidden = true;
  document.body.classList.remove('orig-open');
  $('#origPages').innerHTML = '';
  try { orig.task?.destroy(); } catch {}
  orig.pdf = null; orig.task = null;
}
async function renderOrigPage() {
  if (!orig.pdf || orig.rendering) return;
  orig.rendering = true;
  try {
    const n = Math.max(0, Math.min(orig.pdf.numPages - 1, orig.page));
    orig.page = n;
    $('#origPageNo').textContent = `${n + 1} / ${orig.pdf.numPages}`;
    const page = await orig.pdf.getPage(n + 1);
    const base = page.getViewport({ scale: 1 });
    // 여백 자르기: 글자가 있는 영역만
    let box = [0, 0, base.width, base.height];
    if (orig.crop) {
      const tc = await page.getTextContent();
      const xs = [], ys = [];
      for (const it of tc.items) {
        if (!it.str.trim()) continue;
        const [x, y] = base.convertToViewportPoint(it.transform[4], it.transform[5]);
        const h = Math.abs(it.transform[3]) * 1.2;
        xs.push(x, x + it.width); ys.push(y - h, y + h * 0.3);
      }
      if (xs.length) {
        const pad = 10;
        box = [Math.max(0, Math.min(...xs) - pad), Math.max(0, Math.min(...ys) - pad), Math.min(base.width, Math.max(...xs) + pad), Math.min(base.height, Math.max(...ys) + pad)];
      }
    }
    const holder = $('#origPages');
    const cssW = Math.min(holder.clientWidth || window.innerWidth, 900);
    const scale = cssW / (box[2] - box[0]);
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const vp = page.getViewport({ scale: scale * dpr });
    const full = document.createElement('canvas');
    full.width = Math.ceil(vp.width); full.height = Math.ceil(vp.height);
    await page.render({ canvasContext: full.getContext('2d'), viewport: vp }).promise;
    const c = document.createElement('canvas');
    const sx = box[0] * scale * dpr, sy = box[1] * scale * dpr;
    c.width = Math.ceil((box[2] - box[0]) * scale * dpr); c.height = Math.ceil((box[3] - box[1]) * scale * dpr);
    c.getContext('2d').drawImage(full, sx, sy, c.width, c.height, 0, 0, c.width, c.height);
    c.style.width = (c.width / dpr) + 'px';
    holder.innerHTML = ''; holder.appendChild(c);
    holder.scrollTop = 0;
  } finally { orig.rendering = false; }
}

/* ---------- MP3 내보내기 ---------- */
async function exportMp3() {
  const recs = await runAll('mp3');
  if (!recs) return;
  const name = safeName(doc.title) + '.mp3';
  const blob = new Blob(recs.map(r => r.blob), { type: 'audio/mpeg' });   // 문장 MP3를 그대로 이어 붙인다
  const mb = (blob.size / 1048576).toFixed(1);
  // 아이폰은 버튼을 누른 직후에만 저장(공유) 창을 열 수 있으므로, 완성되면 저장 버튼을 따로 누르게 한다
  showJob(`MP3 준비 완료 (${mb}MB)`, [['저장하기', () => saveFile(blob, name), 'primary small'], ['닫기', () => showJob('')]]);
}

/* ---------- 목차 ---------- */
const tocItems = () => plan.map((it, i) => ({ it, i })).filter(x => x.it.toc && x.it.sentences.length);
const sectionEnd = i => { for (let k = i + 1; k < plan.length; k++) if (plan[k].toc) return k; return plan.length; };
function currentSection() { let s = -1; for (const { i } of tocItems()) { if (i <= cur.block) s = i; else break; } return s; }
function openToc() {
  const ul = $('#tocList');
  ul.innerHTML = '';
  const items = tocItems();
  $('#tocEmpty').hidden = items.length > 0;
  const now = currentSection();
  for (const { it, i } of items) {
    const li = document.createElement('li');
    li.className = i === now ? 'now' : '';
    li.textContent = textOf(it.sentences[0]) + (it.sentences.length > 1 ? ' …' : '');
    li.onclick = () => { $('#tocDlg').close(); goBlock(i); };
    ul.appendChild(li);
  }
  $('#tocDlg').showModal();
  ul.querySelector('.now')?.scrollIntoView({ block: 'center' });
}
function goBlock(i) {
  cur = { block: i, sent: 0 };
  if (playing) play(i, 0); else { highlight(i, 0, true); savePos(); }
}
function skipSection() {
  const e = sectionEnd(Math.max(cur.block, currentSection()));
  if (e >= plan.length) { toast('마지막 절입니다.'); return; }
  goBlock(e);
}

/* ---------- 타이머 ---------- */
let timer = null;   // { kind: 'time'|'section'|'doc', until(ms), block }
function setTimer(kind, min) {
  if (!kind) timer = null;
  else if (kind === 'time') timer = { kind, until: Date.now() + min * 60000, label: `${min}분` };
  else if (kind === 'section') timer = { kind, block: sectionEnd(Math.max(cur.block, currentSection())), label: '이 절 끝' };
  else timer = { kind, block: plan.length, label: '문서 끝' };
  $('#timerDlg').open && $('#timerDlg').close();
  renderTimer();
  toast(timer ? `타이머: ${timer.label}에서 멈춥니다.` : '타이머를 껐습니다.', 2000);
  if (playing && useSupertonic()) play(cur.block, cur.sent, Math.max(0, audio.currentTime - (seg?.marks.find(m => m.i === cur.block && m.si === cur.sent)?.t0 || 0)));
}
function timerLimit(u) {
  if (!timer) return { sec: Infinity, block: null };
  if (timer.kind === 'time') return { sec: Math.max(1, (timer.until - Date.now()) / 1000 * (settings.rate || 1)), block: null };
  return { sec: Infinity, block: timer.block };
}
// 다음 문장 n으로 넘어가기 전에 타이머가 끝났는지 확인
function timerDue(n) {
  if (!timer || !n) return false;
  const due = timer.kind === 'time' ? Date.now() >= timer.until - 1500 : n[0] >= timer.block;
  if (!due) return false;
  const label = timer.label;
  timer = null; renderTimer();
  stop();
  if (n) { cur = { block: n[0], sent: n[1] }; highlight(n[0], n[1], true); savePos(); }
  toast(`타이머(${label})로 멈췄습니다.`, 4000);
  return true;
}
function renderTimer() {
  const b = $('#timerBtn');
  if (!timer) { b.textContent = '타이머'; b.classList.remove('on'); return; }
  b.classList.add('on');
  b.textContent = timer.kind === 'time' ? `⏲ ${Math.max(0, Math.ceil((timer.until - Date.now()) / 60000))}분` : `⏲ ${timer.label}`;
}
setInterval(() => {
  if (!timer) return;
  renderTimer();
  if (timer.kind === 'time' && playing && Date.now() >= timer.until) timerDue([cur.block, cur.sent]);
}, 15000);

/* ---------- 발음 사전 ---------- */
function openDict() {
  const box = $('#dictRows');
  box.innerHTML = '';
  const addRow = (e = { from: '', to: '' }) => {
    const row = document.createElement('div');
    row.className = 'dict-row';
    row.innerHTML = '<input type="text" class="d-from" placeholder="원래 글자 (예: STS)"><span>→</span><input type="text" class="d-to" placeholder="읽을 소리 (예: 에스티에스)"><button class="icon-btn small" aria-label="지우기">✕</button>';
    row.querySelector('.d-from').value = e.from; row.querySelector('.d-to').value = e.to;
    row.querySelector('button').onclick = ev => { ev.preventDefault(); row.remove(); };
    box.appendChild(row);
  };
  (settings.dict || []).forEach(addRow);
  $('#dictAdd').onclick = e => { e.preventDefault(); addRow(); box.lastChild.querySelector('input').focus(); };
  $('#dictDlg').showModal();
}
function saveDict() {
  settings.dict = $$('#dictRows .dict-row').map(r => ({ from: r.querySelector('.d-from').value.trim(), to: r.querySelector('.d-to').value.trim() })).filter(e => e.from);
  saveSettings();
  if (doc && !$('#reader').hidden) {
    const wasPlaying = playing; pause();
    buildPlan(); renderDoc(); highlight(cur.block, cur.sent, true);
    if (wasPlaying) play();
  }
  toast('발음 사전을 저장했습니다. 바뀐 문장은 새로 만들어 읽습니다.', 3000);
}

/* ---------- 업데이트 기록 ---------- */
function openChangelog() {
  const box = $('#logList');
  box.innerHTML = '';
  for (const v of CHANGELOG) {
    const sec = document.createElement('section');
    sec.className = 'log-item';
    const h = document.createElement('h3'); h.textContent = `v${v.version}`;
    const d = document.createElement('span'); d.className = 'hint'; d.textContent = ' ' + v.date; h.appendChild(d);
    sec.appendChild(h);
    const ul = document.createElement('ul');
    for (const it of v.items) { const li = document.createElement('li'); li.textContent = it; ul.appendChild(li); }
    sec.appendChild(ul);
    box.appendChild(sec);
  }
  $('#logDlg').showModal();
}
function announceUpdate() {
  let seen = null;
  try { seen = localStorage.getItem('nangdok-seen-version'); localStorage.setItem('nangdok-seen-version', APP_VERSION); } catch {}
  if (seen && seen !== APP_VERSION) {
    const t = $('#toast');
    t.innerHTML = '';
    t.append(`v${APP_VERSION}로 업데이트되었습니다. `);
    const b = document.createElement('button'); b.className = 'linkish'; b.textContent = '바뀐 점 보기';
    b.onclick = () => { t.hidden = true; openChangelog(); };
    t.appendChild(b); t.hidden = false;
    setTimeout(() => { t.hidden = true; }, 8000);
  }
}

/* ---------- 앱 업데이트 ---------- */
function setupUpdates() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then(reg => {
    const offer = w => {
      $('#updateBar').hidden = false;
      $('#updateBtn').onclick = () => w.postMessage('skip');
    };
    if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w?.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) offer(w); });
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
    $('#checkUpdate').onclick = e => { e.preventDefault(); reg.update().then(() => { if (!reg.waiting && !reg.installing) toast('최신 버전입니다.'); }).catch(() => toast('업데이트를 확인하지 못했습니다.')); };
  }).catch(() => {});
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloaded) { reloaded = true; location.reload(); } });
}

/* ---------- 이벤트 연결 ---------- */
function wire() {
  for (const [k, v] of Object.entries(VOICE_NAMES)) {
    const o = document.createElement('option'); o.value = k; o.textContent = `${v} (${k})`; $('#setVoice').appendChild(o);
  }
  $('#fileInput').addEventListener('change', e => { const f = e.target.files[0]; if (f) addFile(f); e.target.value = ''; });
  $('#openBtn').onclick = () => $('#fileInput').click();
  $('#pasteBtn').onclick = () => $('#pasteDlg').showModal();
  $('#pasteOk').onclick = e => { e.preventDefault(); const t = $('#pasteText').value; $('#pasteDlg').close(); if (t.trim()) addPasted($('#pasteTitle').value.trim(), t); $('#pasteText').value = ''; $('#pasteTitle').value = ''; };
  $('#pasteCancel').onclick = e => { e.preventDefault(); $('#pasteDlg').close(); };
  const drop = $('#home');
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('drag'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('drag'); const f = e.dataTransfer.files[0]; if (f) addFile(f); });

  $('#backBtn').onclick = () => show('home');
  $$('.settingsBtn').forEach(b => b.onclick = openSettings);
  $('#setClose').onclick = e => { e.preventDefault(); readSettings(); $('#settings').close(); };
  $('#settings').addEventListener('close', readSettings);
  $('#setSteps').oninput = e => $('#stepsVal').textContent = e.target.value;
  $('#previewBtn').onclick = e => { e.preventDefault(); previewVoice(); };
  $('#modelBtn').onclick = e => { e.preventDefault(); downloadModel(); };
  $('#modelClear').onclick = e => {
    e.preventDefault();
    if (confirm('내려받은 음성 모델을 지울까요? 다시 쓰려면 새로 받아야 합니다.')) worker.postMessage({ type: 'clear' });
  };
  $('#audioClear').onclick = async e => {
    e.preventDefault();
    if (confirm('만들어 둔 음성을 모든 문서에서 지울까요? 문서는 그대로 남습니다.')) { await store.clearAudio(); toast('음성 보관함을 비웠습니다.'); }
  };
  $('#prebuildBtn').onclick = e => { e.preventDefault(); prebuildAll(); };

  $('#playBtn').onclick = () => { if (playing) pause(); else { unlockAudio(); play(); } };
  $('#prevBtn').onclick = () => jump(-1);
  $('#nextBtn').onclick = () => jump(1);
  $('#rateBtn').onclick = () => {
    const k = RATES.indexOf(settings.rate);
    settings.rate = RATES[(k + 1) % RATES.length];
    audio.playbackRate = settings.rate;
    renderRate(); saveSettings();
    if (playing && !useSupertonic()) play(cur.block, cur.sent);
  };
  $('#fontDown').onclick = () => { settings.fontSize = Math.max(14, settings.fontSize - 1); $('#content').style.fontSize = settings.fontSize + 'px'; saveSettings(); };
  $('#fontUp').onclick = () => { settings.fontSize = Math.min(28, settings.fontSize + 1); $('#content').style.fontSize = settings.fontSize + 'px'; saveSettings(); };
  $('#hlBtn').onclick = () => toggleHighlight();
  $('#memoBtn').onclick = () => openMemo();
  $('#notesBtn').onclick = () => openNotes();
  $('#origBtn').onclick = () => openOriginal();
  $('#origClose').onclick = () => closeOriginal();
  $('#origPrev').onclick = () => { orig.page--; renderOrigPage(); };
  $('#origNext').onclick = () => { orig.page++; renderOrigPage(); };
  $('#origCrop').onchange = e => { orig.crop = e.target.checked; renderOrigPage(); };
  $('#recBtn').onclick = e => { e.preventDefault(); toggleRecord(); };
  $('#memoSave').onclick = e => { e.preventDefault(); saveMemo(); $('#memoDlg').close(); };
  $('#memoCancel').onclick = e => { e.preventDefault(); if (recorder) recorder.stop(); $('#memoDlg').close(); };
  $('#notesClose').onclick = e => { e.preventDefault(); $('#notesDlg').close(); };
  $('#mdBtn').onclick = e => { e.preventDefault(); saveFile(new Blob([toMarkdown()], { type: 'text/markdown' }), safeName(doc.title) + ' 노트.md'); };
  $('#noteRead').onclick = e => { e.preventDefault(); $('#noteDlg').close(); if (noteShown != null) speakAside(`각주 ${noteShown}. ` + (noteMap.get(noteShown) || '')); };
  $('#noteClose').onclick = e => { e.preventDefault(); $('#noteDlg').close(); };
  $('#mp3Btn').onclick = e => { e.preventDefault(); exportMp3(); };
  $('#logBtn').onclick = e => { e.preventDefault(); openChangelog(); };
  $('#tocBtn').onclick = () => openToc();
  $('#tocClose').onclick = e => { e.preventDefault(); $('#tocDlg').close(); };
  $('#tocSkip').onclick = e => { e.preventDefault(); $('#tocDlg').close(); skipSection(); };
  $('#timerBtn').onclick = () => $('#timerDlg').showModal();
  $$('#timerDlg [data-t]').forEach(b => b.onclick = e => { e.preventDefault(); const [k, m] = b.dataset.t.split(':'); setTimer(k === 'off' ? null : k, +m); });
  $('#dictBtn').onclick = e => { e.preventDefault(); $('#settings').close(); openDict(); };
  $('#dictSave').onclick = e => { e.preventDefault(); saveDict(); $('#dictDlg').close(); };
  $('#dictCancel').onclick = e => { e.preventDefault(); $('#dictDlg').close(); };
  $('#logClose').onclick = e => { e.preventDefault(); $('#logDlg').close(); };
  // 길게 누르거나 두 번 누르면 형광펜
  let pressTimer = null, pressed = false;
  $('#content').addEventListener('pointerdown', e => {
    const s = e.target.closest('.sent'); if (!s || s.classList.contains('inline-note')) return;
    pressed = false;
    pressTimer = setTimeout(() => { pressed = true; toggleHighlight(+s.dataset.i, +s.dataset.s); if (navigator.vibrate) navigator.vibrate(20); }, 550);
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(t => $('#content').addEventListener(t, () => clearTimeout(pressTimer)));
  $('#content').addEventListener('dblclick', e => {
    const s = e.target.closest('.sent'); if (!s || s.classList.contains('inline-note')) return;
    e.preventDefault(); toggleHighlight(+s.dataset.i, +s.dataset.s);
  });
  $('#content').addEventListener('contextmenu', e => { if (e.target.closest('.sent')) e.preventDefault(); });
  $('#content').addEventListener('click', e => {
    const fn = e.target.closest('.fn');
    if (fn) { e.stopPropagation(); showNote(+fn.dataset.n); return; }
    if (pressed) { pressed = false; return; }
    const s = e.target.closest('.sent');
    if (!s) return;
    const i = +s.dataset.i, si = +s.dataset.s;
    if (!speakable(i)) return;
    cur = { block: i, sent: si };
    unlockAudio();
    play(i, si);
  });
  document.addEventListener('keydown', e => {
    if ($('#reader').hidden || e.target.closest('input,textarea,select,dialog')) return;
    if (e.code === 'Space') { e.preventDefault(); playing ? pause() : play(); }
    else if (e.key === 'ArrowRight') jump(1);
    else if (e.key === 'ArrowLeft') jump(-1);
    else if (e.key === 'h' || e.key === 'ㅗ') toggleHighlight();
    else if (e.key === 'm' || e.key === 'ㅡ') openMemo();
    else if (e.key === 't' || e.key === 'ㅅ') openToc();
  });
  if ('speechSynthesis' in window) speechSynthesis.onvoiceschanged = () => {};
}
function renderRate() { $('#rateBtn').textContent = settings.rate.toFixed(2).replace(/0$/, '').replace(/\.0$/, '') + '×'; }

wire();
renderRate();
renderPlayBtn();
initModelState();
show('home');
setupUpdates();
announceUpdate();
store.dropLegacyAudio().catch(() => {});
