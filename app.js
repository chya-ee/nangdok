// 낭독 — 논문을 소리 내어 읽어 주는 웹앱
import { parseFile, parseText, getPdfjs, pdfOpts, loadScript, getZip, LIBS } from './parsers.js';
import { loadEnglish, englishReady, mostlyEnglish, readWord, toKorean, WORD } from './english.js';
import { docSymbols } from './mathskip.js';
import { pdfLines } from './parsers.js';
import { prepareBlock, chunkForSynth, DEFAULT_FILTERS, matterSkips, noteRefs, noteNumber, noteBody, compileDict, DEFAULT_DICT, looksLikeHeading } from './textproc.js';
import { encodeWav } from './engine.js';
import { ensureLame, encodeMp3, mp3Duration } from './mp3.js';
import * as store from './store.js';
import { CHANGELOG } from './changelog.js';
import { makeBackup, readBackup, fileBytes } from './backup.js';
import { extractive, pickModel, geminiBatch } from './summarize.js';

const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const parseXml = s => new DOMParser().parseFromString(s, 'application/xml');
const ENGINE_VER = 'st3-v1';
export const APP_VERSION = '0.10.0';
const VOICE_NAMES = { F1: '여성 1', F2: '여성 2', F3: '여성 3', F4: '여성 4', F5: '여성 5', M1: '남성 1', M2: '남성 2', M3: '남성 3', M4: '남성 4', M5: '남성 5' };
const RATES = [0.8, 0.9, 1.0, 1.1, 1.2, 1.35, 1.5, 1.75, 2.0, 2.5, 3.0];

/* ---------- 설정 ---------- */
const DEFAULTS = { pulipVoice: 'pulip', view: 'both', side: true, sideTab: 'toc', origW: 36, hlColor: 'y', gemKey: '', gemModel: '', gap: 'normal', dict: DEFAULT_DICT, engine: 'supertonic', voice: 'F1', steps: 8, kbps: 48, rate: 1.0, noteMode: 'skip', tableMode: 'skip', fontSize: 18, filters: { ...DEFAULT_FILTERS } };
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
// 음성 모델은 ▶를 누를 때 불러온다. 아이폰·아이패드는 그래픽 칩 대신 CPU로 돌린다.
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const SAFE = new URLSearchParams(location.search).has('safe');
const MODEL_FILES = ['duration_predictor.onnx', 'text_encoder.onnx', 'vector_estimator.onnx', 'vocoder.onnx', 'tts.json', 'indexer.bin', 'voices.bin'];
const useCpu = () => settings.gpu === 'cpu' || (settings.gpu !== 'gpu' && IOS);
let loadPromise = null, loadResolve = null, cachedCheck = null;

/* 진단 기록: 엔진이 어느 단계에서 멈췄는지 남긴다(최근 60줄) */
const DIAG = 'nangdok-diag';
function diag(msg) {
  try {
    const list = JSON.parse(localStorage.getItem(DIAG) || '[]');
    const t = new Date();
    list.push(`${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')} ${t.toTimeString().slice(0, 8)} ${msg}`);
    localStorage.setItem(DIAG, JSON.stringify(list.slice(-60)));
  } catch {}
}
const diagList = () => { try { return JSON.parse(localStorage.getItem(DIAG) || '[]'); } catch { return []; } };
function lastStop() {   // 지난번 기록이 '준비됨'이나 '정상 종료' 없이 끝났으면 그 단계를 알려 준다
  const l = diagList(); if (!l.length) return null;
  const last = l[l.length - 1];
  return /준비됨|앱 열림|앱 닫힘|일시정지|오류/.test(last) ? null : last.slice(15);
}

async function modelCached() {
  if (isPulip()) try { return !!(await (await caches.open('nangdok-pulip-v1')).match('model/pulip.onnx')); } catch { return false; }
  try { const c = await caches.open('nangdok-model-v1'); for (const f of MODEL_FILES) if (!(await c.match('model/' + f))) return false; return true; }
  catch { return false; }
}
function initModelState() {
  const stopped = lastStop();
  diag('앱 열림' + (IOS ? ' (아이폰·아이패드)' : ''));
  if (stopped) setTimeout(() => toast(`지난번 "${stopped}" 단계에서 앱이 멈췄습니다. 설정 → 앱 정보 → 진단 기록에서 볼 수 있습니다.`, 8000), 1200);
  if (SAFE) { setModel('safe'); toast('안전 모드: 음성 모델을 불러오지 않습니다.', 4000); return; }
  cachedCheck = modelCached().then(ok => setModel(ok ? 'idle' : 'need'));
}
window.addEventListener('pagehide', () => diag('앱 닫힘'));

function startWorker() {
  if (worker) return;
  const w = worker = new Worker(isPulip() ? './pulip-worker.js' : './tts-worker.js', { type: 'module' });
  worker.onmessage = e => {
    if (w !== worker) return;   // 엔진을 바꾼 뒤 늦게 온 답
    const m = e.data;
    if (m.type === 'audio') { pending.get(m.id)?.ok({ wav: m.wav, sr: m.sr }); pending.delete(m.id); }
    else if (m.type === 'synth-error') { diag('합성 오류: ' + m.msg); pending.get(m.id)?.fail(new Error(m.msg)); pending.delete(m.id); }
    else if (m.type === 'progress') setModel('downloading', { p: m.p });
    else if (m.type === 'loading') { diag('모델 불러오기 시작 (' + (isPulip() ? '풀잎 · CPU' : useCpu() ? 'CPU' : '그래픽 칩') + ')'); setModel('loading'); }
    else if (m.type === 'stage') { diag(m.s); setModel('loading', { stage: m.s }); }
    else if (m.type === 'ready') { diag('준비됨: ' + m.backend); setModel('ready', { backend: m.backend }); finishLoad(true); }
    else if (m.type === 'need-download') { setModel('need'); finishLoad(false); }
    else if (m.type === 'error') { diag('오류: ' + m.msg); setModel('error', { err: m.msg }); toast('음성 모델 오류: ' + m.msg); finishLoad(false); }
    else if (m.type === 'log') { diag(m.msg); console.log('[tts]', m.msg); }
  };
  worker.onerror = e => { diag('엔진 오류: ' + (e.message || '알 수 없음')); engineDied(); };
}
function finishLoad(ok) { if (loadResolve) { loadResolve(ok); loadResolve = null; loadPromise = null; } }
// 엔진(워커)이 죽으면 기다리던 요청을 모두 실패로 돌리고, 다음에 CPU로 다시 띄운다
function engineDied() {
  if (worker) { try { worker.terminate(); } catch {} worker = null; }
  for (const [, p] of pending) p.fail(new Error('음성 엔진이 멈췄습니다'));
  pending.clear();
  if (!IOS || settings.gpu !== 'cpu') { settings.gpu = 'cpu'; saveSettings(); }
  setModel('idle'); finishLoad(false);
}
async function ensureModel() {
  if (settings.engine === 'device' || SAFE) return false;
  if (model.state === 'none') await (cachedCheck || Promise.resolve());
  if (model.state === 'ready') return true;
  if (loadPromise) return loadPromise;
  if (isPulip() && ['need', 'error'].includes(model.state)) { downloadModel(); return loadPromise; }   // 6.6MB라 묻지 않고 받는다
  if (model.state !== 'idle' && model.state !== 'loading') return false;
  loadPromise = new Promise(ok => { loadResolve = ok; });
  startWorker();
  setModel('loading');
  worker.postMessage({ type: 'init', download: false, cpu: useCpu() });
  return loadPromise;
}
function downloadModel() {
  if (navigator.storage?.persist) navigator.storage.persist();
  setModel('downloading', { p: 0 });
  loadPromise = loadPromise || new Promise(ok => { loadResolve = ok; });
  startWorker();
  worker.postMessage({ type: 'init', download: true, cpu: useCpu() });
}
function resetModelEngine() {
  if (worker) { worker.terminate(); worker = null; }
  for (const [, p] of pending) p.fail(new Error('엔진을 다시 띄웁니다'));
  pending.clear(); finishLoad(false);
  if (model.state === 'ready' || model.state === 'loading') setModel('idle');
}
// 음성 엔진을 바꾸면 이전 모델을 내리고 새 모델이 있는지 다시 본다
function switchEngine() {
  resetModelEngine();
  model = { state: 'none', backend: null, p: 0 };
  if (SAFE) { setModel('safe'); return; }
  renderModelStatus();
  if (settings.engine !== 'device') { const eng = settings.engine; cachedCheck = modelCached().then(ok => { if (eng === settings.engine && model.state === 'none') setModel(ok ? 'idle' : 'need'); }); }
}
function synth(text, lang) {
  return new Promise((ok, fail) => {
    if (!worker) { fail(new Error('음성 엔진이 꺼져 있습니다')); return; }
    const id = ++reqId;
    const timer = setTimeout(() => { if (pending.has(id)) { diag('합성 응답 없음(90초)'); engineDied(); } }, 90000);
    pending.set(id, { ok: v => { clearTimeout(timer); ok(v); }, fail: e => { clearTimeout(timer); fail(e); } });
    worker.postMessage({ type: 'synth', id, text, lang, voice: voiceNow(), steps: settings.steps });
  });
}
function synthBatchMsg(items) {
  return new Promise((ok, fail) => {
    const id = ++reqId;
    pending.set(id, { ok, fail });
    worker.postMessage({ type: 'synthBatch', id, items, voice: voiceNow(), steps: settings.steps });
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
  if (state === 'ready' && !isPulip() && !settings.stepsUser) {
    settings.steps = model.backend === 'webgpu' ? 8 : 5; saveSettings();
    $('#setSteps').value = settings.steps; $('#stepsVal').textContent = settings.steps;
  }
  renderModelStatus();
}
const engineReady = () => settings.engine !== 'device' && model.state === 'ready';
const isPulip = () => settings.engine === 'pulip';
const voiceNow = () => isPulip() ? settings.pulipVoice : settings.voice;

/* ---------- 화면 전환 ---------- */
function show(view) {
  $$('.view').forEach(v => v.hidden = v.id !== view);
  if (view === 'home') { stop(); endHlOnly(); closeOriginal(); renderLibrary(); document.title = '낭독'; }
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
    if (parsed.kind === 'pdf') doc.paged = true;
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

// 풀잎은 영어 문서를 거의 건너뛰므로 수퍼토닉을 권한다(문서마다 한 번)
const engAsked = new Set();
function offerEnglish() {
  if (engAsked.has(doc.id) || !mostlyEnglish(doc.blocks)) return;
  engAsked.add(doc.id);
  if (!confirm('이 문서는 대부분 영어입니다. 풀잎은 세 낱말 이상 이어지는 영어를 건너뜁니다. 수퍼토닉으로 바꾸시겠어요?')) return;
  settings.engine = 'supertonic'; saveSettings(); switchEngine();
}

/* ---------- 읽기 계획 ---------- */
let doc = null, plan = [];
let cur = { block: 0, sent: 0 };

let noteMap = new Map();
const textOf = sent => sent.parts.map(p => p.t).join('');

function buildPlan() {
  const f = settings.filters;
  const opts = { eng: isPulip(), noteMarks: doc.kind === 'pdf', dict: compileDict(settings.dict), symbols: f.symbol ? docSymbols(doc.blocks) : undefined };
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
  units = null;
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

// 풀잎: 영어 낱말에 밑줄을 긋고, 누르면 발음을 고칠 수 있게 한다
const RE_ENG = new RegExp(`${WORD}(?:[-‐‑]${WORD})*`, 'g');
function appendWords(sp, t) {
  let at = 0;
  for (const m of t.matchAll(RE_ENG)) {
    if (m[0].length < 2 || /[0-9]/.test(t[m.index - 1] || '') || /[0-9]/.test(t[m.index + m[0].length] || '')) continue;
    sp.append(t.slice(at, m.index));
    const w = document.createElement('span'); w.className = 'eng'; w.textContent = m[0]; sp.append(w);
    at = m.index + m[0].length;
  }
  sp.append(t.slice(at));
}
let wordAt = null;
function openWord(el) {
  const s = el.closest('.sent'), w = el.textContent, mine = (settings.dict || []).find(e => e.from === w);
  wordAt = { w, i: +s.dataset.i, si: +s.dataset.s };
  $('#wdWord').textContent = w;
  const ko = mine ? mine.to : toKorean(w), one = /^[A-Za-zÀ-ɏ'’]+$/.test(w) ? readWord(w) : null;
  $('#wdKo').value = ko === w ? '' : ko;
  $('#wdKo').placeholder = ko === w ? '글자 이름으로 읽습니다' : '한글로 적어 주세요';
  $('#wdFrom').textContent = mine ? '직접 고친 발음입니다.' : ko === w ? '약어라서 글자 이름으로 읽습니다.' : one?.guess ? '사전에 없어 철자로 어림한 발음입니다.' : one?.known ? '이름 목록에 있는 발음입니다.' : '사전에 따른 발음입니다.';
  $('#wdReset').hidden = !mine;
  $('#wordDlg').showModal();
}
function saveWord(to) {
  const { w } = wordAt, list = (settings.dict || []).filter(e => e.from !== w);
  settings.dict = to ? [...list, { from: w, to }] : list;
  saveSettings(); $('#wordDlg').close(); rebuild();
  toast(to ? `앞으로 ${w}를 "${to}"로 읽습니다.` : '원래 발음으로 되돌렸습니다.', 2500);
}
async function tryWord() {
  const t = $('#wdKo').value.trim() || wordAt.w;
  if (playing) pause();
  const p = new Audio(SILENT); p.play().catch(() => {});   // 아이폰: 누른 순간에 소리 권한을 얻어 둔다
  try {
    if (!engineReady()) await ensureModel();
    const a = await synth(t, 'ko'), u = URL.createObjectURL(new Blob([encodeWav(a.wav, a.sr)], { type: 'audio/wav' }));
    p.src = u; p.onended = () => URL.revokeObjectURL(u); await p.play();
  } catch (e) { toast('들어 보기 실패: ' + e.message); }
}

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
      if (k && marks[k]) { if (marks[k].hl) { sp.classList.add('marked'); sp.dataset.c = marks[k].color || 'y'; } if (marks[k].memo || marks[k].voices?.length) sp.classList.add('has-memo'); }
      for (const p of s.parts) {
        if (p.skip && /^[⁽]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+[⁾)]?$/.test(p.t) && noteRefs(p.t).some(n => noteMap.has(n))) {
          const b = document.createElement('button');
          b.className = 'fn'; b.textContent = p.t; b.dataset.n = noteRefs(p.t)[0];
          b.setAttribute('aria-label', `각주 ${b.dataset.n}`);
          sp.appendChild(b);
        } else if (p.skip) { const k2 = document.createElement('span'); k2.className = 'skip'; k2.textContent = p.t; sp.appendChild(k2); }
        else if (isPulip()) appendWords(sp, p.t);
        else sp.appendChild(document.createTextNode(p.t));
      }
      el.appendChild(sp);
      el.appendChild(document.createTextNode(' '));
    });
    if (sumEligible(i)) {
      const b = document.createElement('button');
      b.className = 'sumBtn'; b.textContent = '요'; b.dataset.i = i;
      b.title = '문단 요약 보기'; b.setAttribute('aria-label', '문단 요약 보기');
      if (sumOf(i).ai) b.classList.add('ai');
      el.appendChild(b);
    }
    box.appendChild(el);
  });
}

/* ---------- 문단 요약 ---------- */
const sumSents = i => plan[i].sentences.filter(s => !s.note).map(textOf);
const sumEligible = i => { const it = plan[i]; return it && it.type === 'p' && !it.matter && sumSents(i).length >= 3; };
const sumHash = i => hash(doc.blocks[plan[i].src].text);
function sumOf(i) {
  const ai = doc.sums?.[sumHash(i)];
  return { ai, ex: ai ? null : extractive(sumSents(i)) };
}
function renderSumBox(box, i) {
  const { ai, ex } = sumOf(i);
  box.innerHTML = '';
  const lab = document.createElement('div'); lab.className = 'sumLab';
  lab.textContent = ai ? 'AI 요약' : settings.gemKey ? '핵심 문장 · AI 요약 만드는 중' : '핵심 문장';
  const t = document.createElement('div'); t.className = 'sumText';
  t.textContent = ai || ex.join(' ');
  box.append(lab, t);
}
function toggleSum(i) {
  const el = $(`#content .blk[data-i="${i}"]`);
  if (!el) return;
  const open = el.nextElementSibling?.classList.contains('sumBox') ? el.nextElementSibling : null;
  el.querySelector('.sumBtn')?.classList.toggle('on', !open);
  if (open) { open.remove(); return; }
  const box = document.createElement('div');
  box.className = 'sumBox'; box.dataset.i = i;
  renderSumBox(box, i);
  el.after(box);
}
function refreshSum(i) {
  const el = $(`#content .blk[data-i="${i}"]`);
  if (!el) return;
  el.querySelector('.sumBtn')?.classList.add('ai');
  const box = el.nextElementSibling;
  if (box?.classList.contains('sumBox')) renderSumBox(box, i);
}
let sumToken = 0;
const sumStatus = t => { const e = $('#sumStatus'); if (e) e.textContent = t; };
async function startSummaries() {
  const my = ++sumToken;
  const d = doc;
  if (!d || !settings.gemKey) { sumStatus(''); return; }
  d.sums = d.sums || {};
  // 지금 읽는 곳부터, 그다음 앞쪽
  const all = plan.map((_, i) => i).filter(sumEligible);
  const todo = [...all.filter(i => i >= cur.block), ...all.filter(i => i < cur.block).reverse()].filter(i => !d.sums[sumHash(i)]);
  const total = all.length;
  const done = () => all.filter(i => d.sums[sumHash(i)]).length;
  const alive = () => my === sumToken && doc === d && settings.gemKey;
  if (!todo.length) { sumStatus(`이 문서 요약 완료 (${total}문단)`); return; }
  try {
    if (!settings.gemModel) { settings.gemModel = await pickModel(settings.gemKey); saveSettings(); }
  } catch (e) { sumStatus(e.message); return; }
  let failures = 0;
  while (todo.length && alive()) {
    // 한 번에 10문단, 약 6000자까지
    const batch = []; let len = 0;
    while (todo.length && batch.length < 10) {
      const t = d.blocks[plan[todo[0]].src].text;
      if (batch.length && len + t.length > 6000) break;
      batch.push(todo.shift()); len += t.length;
    }
    sumStatus(`AI 요약 만드는 중… ${done()}/${total}`);
    try {
      const out = await geminiBatch(settings.gemKey, settings.gemModel, batch.map(i => d.blocks[plan[i].src].text));
      if (!alive()) return;
      batch.forEach((i, k) => { if (out[k]) { d.sums[sumHash(i)] = out[k]; refreshSum(i); } });
      store.putDoc(d);
      failures = 0;
    } catch (e) {
      if (!alive()) return;
      if (/모델|not found|is not supported/i.test(e.message) && failures === 0) { settings.gemModel = ''; saveSettings(); try { settings.gemModel = await pickModel(settings.gemKey); saveSettings(); } catch {} }
      todo.unshift(...batch);
      if (++failures >= 3 || !e.retry && failures >= 2) { sumStatus(`${e.message} (${done()}/${total})`); return; }
      sumStatus(e.message);
      await new Promise(r => setTimeout(r, 60000));
      continue;
    }
    await new Promise(r => setTimeout(r, 4500));   // 무료 등급 분당 한도 안쪽으로
  }
  if (alive()) sumStatus(`이 문서 요약 완료 (${done()}/${total}문단)`);
}

async function openDoc(id) {
  if (playing) pause();
  $('#quickMemo').blur();
  await flushDoc();
  closeOriginal();
  doc = await store.getDoc(id);
  if (!doc) return;
  doc.opened = Date.now();
  store.putDoc(doc);
  cur = { block: doc.pos?.block || 0, sent: doc.pos?.sent || 0 };
  hlOnly = null; renderHlOnly();
  rep = null; renderRep();
  if (isPulip()) { if (!englishReady()) await loadEnglish(); offerEnglish(); }
  buildPlan();
  // 각주 설정이 다른 기기에서 옮겨 온 위치는 원문 문단 번호로 다시 찾는다
  if (doc.pos?.src != null && plan[cur.block]?.src !== doc.pos.src) {
    const k = plan.findIndex(it => it.src === doc.pos.src);
    if (k >= 0) cur = { block: k, sent: 0 };
  }
  await loadCachedKeys();
  if (cur.block >= plan.length) cur = { block: 0, sent: 0 };
  $('#docTitle').textContent = doc.title;
  document.title = doc.title + ' — 낭독';
  show('reader');
  renderDoc();
  syncLayout();
  highlight(cur.block, cur.sent, true);
  updateMediaSession();
  startSummaries();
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
const GAPS = { short: [0.1, 0.25, 0.45], normal: [0.2, 0.4, 0.55], long: [0.3, 0.55, 0.7] };   // 문장 끝 · 문단 끝 · 제목 뒤
const gapSet = () => GAPS[settings.gap] || GAPS.normal;
const unitKey = (i, si) => hash([...(isPulip() ? ['pulip-v1', settings.pulipVoice, ''] : [ENGINE_VER, settings.voice, settings.steps]), plan[i].type, (settings.gap || 'normal') === 'long' ? '' : 'gap-' + settings.gap,
  si === lastSpeakableSent(i) ? 'end' : '', JSON.stringify(plan[i].sentences[si].runs)].join('|'));
const lastSpeakableSent = i => { const ss = plan[i].sentences; for (let k = ss.length - 1; k >= 0; k--) if (ss[k].runs.length) return k; return -1; };

function downsample(x) { // 44.1kHz → 22.05kHz (저장 용량 절반)
  const y = new Float32Array(Math.floor(x.length / 2));
  for (let i = 0; i < y.length; i++) y[i] = 0.5 * (x[2 * i] + x[2 * i + 1]);
  return y;
}

// 문장 하나의 음성을 만들거나 보관함에서 꺼낸다
const inflight = new Map();
function unitAudio(i, si) {
  const key = unitKey(i, si);
  if (inflight.has(key)) return inflight.get(key);
  const it = plan[i], docId = doc.id, endOfBlock = si === lastSpeakableSent(i);
  const p = (async () => {
    const hit = await store.getAudio(key);
    if (hit) return hit;
    const runs = it.sentences[si].runs;
    const pieces = [];
    let t = 0, sr = 44100;
    const silence = sec => { const n = Math.round(sec * sr); pieces.push(new Float32Array(n)); t += n; };
    for (let ri = 0; ri < runs.length; ri++) {
      const chunks = chunkForSynth(runs[ri].text, runs[ri].lang);
      for (let ci = 0; ci < chunks.length; ci++) {
        const last = ri === runs.length - 1 && ci === chunks.length - 1;
        let txt = chunks[ci];
        if (!last && !/[,.;:!?]$/.test(txt)) txt += ',';
        const out = await synth(txt, runs[ri].lang);
        sr = out.sr;
        pieces.push(out.wav); t += out.wav.length;
        if (!last) silence(0.08);
      }
    }
    const [gS, gP, gH] = gapSet();
    silence(it.type === 'h' ? gH : endOfBlock ? gP : gS);
    const all = new Float32Array(t);
    let o = 0;
    for (const x of pieces) { all.set(x, o); o += x.length; }
    const blob = new Blob([sr > 30000 ? encodeWav(downsample(all), sr / 2) : encodeWav(all, sr)], { type: 'audio/wav' });
    const rec = { key, docId, blob };
    await store.putAudio(rec).catch(e => console.warn('저장 실패', e));
    cachedKeys.add(key);
    return rec;
  })();
  inflight.set(key, p);
  p.finally(() => inflight.delete(key));
  return p;
}

/* ---------- 재생 ----------
   플레이어 두 개를 번갈아 쓴다. 지금 문장을 재생하는 동안 다음 문장을 다른 플레이어에 미리 넣어 두고,
   문장이 끝나는 순간 바로 이어 재생해 문장 사이 빈틈을 없앤다. */
const players = [$('#audio'), $('#audio2')];
let audio = players[0];
let playing = false, token = 0, url = null;
let prepared = null;   // { unit:[i,si], el, url, token }
function dropPrepared() {
  if (!prepared) return;
  try { prepared.el.removeAttribute('src'); prepared.el.load(); } catch {}
  URL.revokeObjectURL(prepared.url);
  prepared = null;
}
// 다음 문장을 쉬고 있는 플레이어에 넣어 둔다
async function prepareNext(my) {
  const n = following();
  if (!n || !engineReady()) return;
  let rec;
  try { rec = await unitAudio(...n); } catch { return; }
  if (my !== token || !playing) return;
  const now = following();
  if (!now || now[0] !== n[0] || now[1] !== n[1]) return;
  dropPrepared();
  const el = players[0] === audio ? players[1] : players[0];
  const u = URL.createObjectURL(rec.blob);
  el.src = u; el.preload = 'auto'; el.load();
  el.playbackRate = settings.rate; el.preservesPitch = true;
  prepared = { unit: n, el, url: u, token: my };
}

function nextSpeakable(i, dir = 1) {
  for (let k = i; k >= 0 && k < plan.length; k += dir) if (speakable(k)) return k;
  return -1;
}
// (i, si)부터 읽을 수 있는 다음 문장
function nextUnit(i, si, all = !hlOnly) {
  for (let k = i; k < plan.length; k++) {
    const ss = plan[k].sentences;
    for (let j = k === i ? si : 0; j < ss.length; j++) if (ss[j].runs.length && (all || isMarked(k, j))) return [k, j];
  }
  return null;
}
// 지금 문장이 끝난 뒤 읽을 문장. 반복 중이면 처음으로 돌아간다. commit이면 남은 횟수도 줄인다
function following(commit = false) {
  const n = nextUnit(cur.block, cur.sent + 1);
  if (!rep) return n;
  const inside = rep.unit === 'para' && n && n[0] === rep.block;
  if (inside) return n;
  if (rep.done + 1 < rep.times) {
    if (commit) { rep.done++; renderRep(); }
    return rep.unit === 'para' ? nextUnit(rep.block, 0) : [cur.block, cur.sent];
  }
  if (commit) { rep = null; renderRep(); }
  return n;
}
function* upcoming(i, si, n) {
  let u = nextUnit(i, si + 1);
  while (u && n-- > 0) { yield u; u = nextUnit(u[0], u[1] + 1); }
}

async function play(fromBlock = cur.block, fromSent = cur.sent) {
  const my = ++token;
  playing = true;
  renderPlayBtn();
  const u = nextUnit(fromBlock, fromSent);
  if (!u) { stop(); if (hlOnly) { endHlOnly(); toast('형광펜 문장을 모두 들었습니다. 원래 읽던 곳으로 돌아왔습니다.', 4000); } else toast('끝까지 읽었습니다.'); return; }
  const [i, si] = u;
  cur = { block: i, sent: si };
  if (rep && (i !== rep.block || (rep.unit === 'sent' && si !== rep.sent))) { rep = null; renderRep(); }   // 다른 곳으로 옮기면 반복을 끝낸다
  highlight(i, si);
  savePos();
  if (settings.engine !== 'device' && ['idle', 'loading', 'none', ...(isPulip() ? ['need', 'error', 'downloading'] : [])].includes(model.state)) {
    setStatus(isPulip() ? '풀잎 음성 준비 중…' : '음성 모델 불러오는 중… (처음 한 번, 잠시 걸립니다)');
    await ensureModel();
    if (my !== token) return;
    setStatus('');
  }
  if (isPulip() && model.state !== 'ready' && !SAFE) { stop(); toast('풀잎 음성을 준비하지 못했습니다. 인터넷 연결을 확인하고 다시 ▶를 눌러 주세요.', 6000); return; }
  if (settings.engine === 'supertonic' && model.state !== 'ready' && !warnedDevice) {
    warnedDevice = true;
    const why = { downloading: '음성 모델을 받는 중이라', need: '음성 모델을 받지 않아서', error: '음성 모델 오류로', safe: '안전 모드라' }[model.state] || '음성 모델이 준비되지 않아';
    toast(`${why} 기기 음성으로 읽습니다. 설정 → 음성 모델에서 확인할 수 있습니다.`, 6000);
  }
  if (!engineReady()) return speakWithDevice(i, si, my);

  const cachedAlready = await store.getAudio(unitKey(i, si));
  if (!cachedAlready) setStatus('음성 만드는 중…');
  let rec;
  try { rec = cachedAlready || await unitAudio(i, si); }
  catch (e) {
    console.error(e);
    // 엔진이 멈췄으면 CPU로 다시 띄워 한 번 더 시도
    if (!worker && !engineRetried && my === token) { engineRetried = true; toast('음성 엔진을 다시 띄우는 중…', 3000); return play(i, si); }
    toast('음성 생성 실패: ' + e.message, 5000); stop(); return;
  }
  engineRetried = false;
  if (my !== token) return;
  setStatus('');
  internalPause = true;
  dropPrepared();
  if (url) URL.revokeObjectURL(url);
  url = URL.createObjectURL(rec.blob);
  audio.src = url;
  audio.playbackRate = settings.rate;
  audio.preservesPitch = true;
  try { await audio.play(); }
  catch (e) {
    internalPause = false;
    if (my === token) { playing = false; renderPlayBtn(); setStatus('재생이 막혔습니다. ▶를 한 번 더 눌러 주세요.'); diag('재생 막힘: ' + e.name); }
    return;
  }
  internalPause = false;
  prepareNext(my);
  // 다음 문장들을 미리 만든다
  (async () => { for (const [k, j] of upcoming(i, si, 30)) { if (my !== token) break; await unitAudio(k, j).catch(() => {}); } })();
}
let warnedDevice = false, engineRetried = false;

const onActive = (type, fn) => players.forEach(el => el.addEventListener(type, e => { if (e.target === audio) fn(e); }));
onActive('ended', () => {
  if (!playing || audio.src.startsWith('data:')) return;
  const n = following(true);
  if (timerDue(n)) return;
  // 미리 넣어 둔 다음 문장이 있으면 바로 이어 재생(기다림 없음)
  if (n && prepared && prepared.token === token && prepared.unit[0] === n[0] && prepared.unit[1] === n[1]) {
    const p = prepared; prepared = null;
    const old = url;
    audio = p.el; url = p.url;
    audio.playbackRate = settings.rate;
    internalPause = true;
    audio.play().then(() => { internalPause = false; }).catch(() => { internalPause = false; play(n[0], n[1]); });
    if (old) setTimeout(() => URL.revokeObjectURL(old), 3000);
    cur = { block: n[0], sent: n[1] };
    highlight(n[0], n[1]); savePos();
    prepareNext(token);
    return;
  }
  if (n) play(...n); else play(cur.block, cur.sent + 1);
});
onActive('playing', () => { if (!audio.src.startsWith('data:')) setStatus(''); });
// 전화·다른 앱 소리 등으로 시스템이 멈춘 경우: 재생 상태를 맞추고 알림
let internalPause = false, retried = false;
onActive('pause', () => {
  if (internalPause || !playing || audio.ended || !audio.paused || audio.src.startsWith('data:')) return;
  playing = false; token++;
  renderPlayBtn(); savePos();
  setStatus('일시정지됨 — 다른 소리나 전화 때문에 멈췄습니다');
});
onActive('error', () => {
  if (!playing || retried || audio.src.startsWith('data:')) return;
  retried = true;
  setTimeout(() => { retried = false; }, 5000);
  play(cur.block, cur.sent);
});
onActive('waiting', () => { if (!audio.src.startsWith('data:')) setStatus('불러오는 중…'); });

function pause() {
  playing = false; token++;
  internalPause = true;
  players.forEach(el => el.pause());
  dropPrepared();
  internalPause = false;
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  renderPlayBtn(); savePos();
}
function stop() { pause(); setStatus(''); }


// 다른 기능(미리 만들기·MP3 내보내기·타이머)과의 연결용
let cachedKeys = new Set();
async function loadCachedKeys() { cachedKeys = new Set(doc ? await store.audioKeys(doc.id) : []); }
const isCached = (i, si) => cachedKeys.has(unitKey(i, si));
const after = u => nextUnit(u[0], u[1] + 1);
async function makeUnits(units) {
  const out = [];
  for (const u of units) {
    const fresh = !isCached(...u), t0 = performance.now(), vis = !document.hidden;
    out.push(await unitAudio(...u));
    if (fresh && vis && !document.hidden) { speedMeter.wall += (performance.now() - t0) / 1000; speedMeter.chars += textOf(plan[u[0]].sentences[u[1]]).length; }
  }
  return out;
}
const speedMeter = { wall: 0, chars: 0 };
const genSpeed = () => 0;
const secPerChar = () => speedMeter.chars > 200 ? speedMeter.wall / speedMeter.chars : null;
let seg = null;
// 아이폰은 버튼을 누른 직후에만 소리 재생을 허용하므로, ▶를 누르는 순간 무음을 먼저 재생해 둔다
const SILENT = (() => {
  const b = new Uint8Array(encodeWav(new Float32Array(2205), 22050));
  let bin = ''; for (const x of b) bin += String.fromCharCode(x);
  return 'data:audio/wav;base64,' + btoa(bin);
})();
const isSilent = () => audio.src.startsWith('data:');
function unlockAudio() {
  if (playing) return;
  try {
    internalPause = true;
    let left = players.length;
    for (const el of players) {
      el.src = SILENT;
      const p = el.play();
      const done = () => { if (--left === 0) internalPause = false; };
      if (p) p.then(() => { el.pause(); done(); }).catch(done); else done();
    }
  } catch { internalPause = false; }
}
function updateBuffer() {
  const el = $('#bufInfo');
  el.textContent = timer ? `⏲ ${timer.kind === 'time' ? Math.max(0, Math.ceil((timer.until - Date.now()) / 60000)) + '분 뒤' : timer.label + '에서'} 멈춤` : '';
}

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
    if ((hlOnly || rep) && s > si) {
      const n = following(true);
      if (!timerDue(n)) play(...(n || [i, s]));
      return;
    }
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
  renderSeek(); markSideToc(); followOrig(); markOrig();
  const el = document.querySelector(`.sent[data-i="${i}"][data-s="${s}"]`);
  if (!el) return;
  el.classList.add('now');
  if (!force && Date.now() - userScrollAt < 4000) return;
  const r = el.getBoundingClientRect();
  const box = isWide() ? $('#center').getBoundingClientRect() : { top: 60, bottom: $('.player').getBoundingClientRect().top };
  const top = box.top + 56, bottom = box.bottom - 10;
  if (force || r.top < top || r.bottom > bottom) el.scrollIntoView({ block: 'center', behavior: force ? 'auto' : 'smooth' });
}
let saveTimer = null;
function savePos() {
  if (!doc) return;
  if (hlOnly) return;   // 형광펜만 듣는 동안에는 원래 읽던 위치를 지킨다
  if (doc.pos?.block !== cur.block || doc.pos?.sent !== cur.sent) doc.posAt = Date.now();   // 실제로 움직였을 때만(백업을 합칠 때 최신 위치 판단)
  doc.pos = { block: cur.block, sent: cur.sent, src: plan[cur.block]?.src };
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
  if (hlOnly) {
    const list = markedUnits(), at = ([k, j]) => k * 1e5 + j, now = at([cur.block, cur.sent]);
    const n = dir > 0 ? list.find(u => at(u) > now) : list.filter(u => at(u) < now).pop();
    if (!n) return;
    cur = { block: n[0], sent: n[1] };
    if (playing) play(...n); else highlight(...n, true);
    return;
  }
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
  if (!job && !engineReady()) { toast('음성 모델 불러오는 중…', 0); await ensureModel(); toast(''); }
  if (!engineReady()) { toast('먼저 설정에서 음성 모델을 받아 주세요.'); return null; }
  if (job) { job.stop = true; return null; }
  const myDoc = doc;
  job = { kind, stop: false };
  keepAwake(true);
  $('#settings').open && $('#settings').close();
  const label = kind === 'mp3' ? 'MP3 만드는 중' : '음성 미리 만드는 중';
  const units = [];
  for (let u = nextUnit(0, 0, true); u; u = nextUnit(u[0], u[1] + 1, true)) units.push(u);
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
    none: '확인 중…', need: isPulip() ? '받지 않음 — ▶를 누르면 저절로 받습니다' : '받지 않음 (지금은 기기 음성으로 읽습니다)',
    idle: `받아 둠 — ▶를 누르면 불러옵니다 (${isPulip() || useCpu() ? 'CPU' : '그래픽 칩'})`, safe: '안전 모드 — 불러오지 않음',
    downloading: `받는 중 ${Math.round((model.p || 0) * 100)}%`, loading: '불러오는 중… ' + (model.stage || ''),
    ready: `준비됨 (${model.backend === 'webgpu' ? '그래픽 칩' : 'CPU'})`, error: '오류: ' + (model.err || ''),
    crashed: '음성 모델을 쓰다가 앱이 두 번 연달아 멈췄습니다. 지금은 기기 음성으로 읽습니다.',
  };
  el.textContent = map[model.state] || '';
  btn.hidden = !(model.state === 'need' || model.state === 'error' || model.state === 'crashed');
  btn.textContent = model.state === 'crashed' ? '음성 모델 다시 불러오기' : isPulip() ? '풀잎 음성 받기 (6.6MB)' : '음성 모델 받기 (약 190MB, Wi‑Fi 권장)';
  bar.hidden = model.state !== 'downloading';
  bar.value = model.p || 0;
  $('#modelClear').hidden = model.state !== 'ready';
  $('#modelPill').textContent = model.state === 'ready' ? '' : model.state === 'downloading' ? `모델 ${Math.round(model.p * 100)}%` : '';
}

/* ---------- 설정 창 ---------- */
const PULIP_VOICES = { pulip: '풀잎', seori: '서리', baram: '바람' };
function fillVoices() {
  const e = $('#setEngine').value, sel = $('#setVoice'), pulip = e === 'pulip';
  sel.replaceChildren(...Object.entries(pulip ? PULIP_VOICES : VOICE_NAMES).map(([k, v]) => { const o = document.createElement('option'); o.value = k; o.textContent = pulip ? v : `${v} (${k})`; return o; }));
  sel.value = pulip ? settings.pulipVoice : settings.voice;
  sel.closest('label').hidden = e === 'device';
  $('#setSteps').closest('label').hidden = $('#setGpu').closest('label').hidden = e !== 'supertonic';
  $('#pulipHint').hidden = !pulip;
  $('#modelFs').hidden = e === 'device';
  $('#f_langSwitch').closest('label').hidden = pulip;
}
function openSettings() {
  const f = settings.filters;
  $('#setEngine').value = settings.engine;
  fillVoices();
  $('#setSteps').value = settings.steps; $('#stepsVal').textContent = settings.steps;
  $('#setNote').value = settings.noteMode;
  $('#setKbps').value = String(settings.kbps);
  $('#setGap').value = settings.gap || 'normal';
  $('#setGemKey').value = settings.gemKey || '';
  $('#setGpu').value = settings.gpu || 'auto';
  $('#setTable').value = settings.tableMode;
  for (const k of Object.keys(DEFAULT_FILTERS)) { const c = $('#f_' + k); if (c) c.checked = !!f[k]; }
  $('#prebuildRow').hidden = !doc || $('#reader').hidden;
  $('#appVersion').textContent = '낭독 v' + APP_VERSION;
  $('#settings').showModal();
}
function readSettings() {
  const before = JSON.stringify(settings);
  const eng = $('#setEngine').value, engineChanged = eng !== settings.engine;
  if (engineChanged) { if (job) job.stop = true; if (playing) pause(); settings.engine = eng; switchEngine(); }
  if ($('#setVoice').value) settings[eng === 'pulip' ? 'pulipVoice' : 'voice'] = $('#setVoice').value;
  if (+$('#setSteps').value !== settings.steps) { settings.steps = +$('#setSteps').value; settings.stepsUser = true; }
  settings.noteMode = $('#setNote').value;
  settings.kbps = +$('#setKbps').value;
  settings.gap = $('#setGap').value;
  const gk = $('#setGemKey').value.trim();
  const keyChanged = gk !== (settings.gemKey || '');
  if (keyChanged) { settings.gemKey = gk; settings.gemModel = ''; }
  const gpu = $('#setGpu').value;
  if (gpu !== (settings.gpu || 'auto')) { settings.gpu = gpu; resetModelEngine(); }
  settings.tableMode = $('#setTable').value;
  for (const k of Object.keys(DEFAULT_FILTERS)) { const c = $('#f_' + k); if (c) settings.filters[k] = c.checked; }
  saveSettings();
  if (before !== JSON.stringify(settings) && doc && !$('#reader').hidden) {
    if (playing) resumeAfter = true;
    rebuild(keyChanged);
  }
}
// 읽기 계획을 다시 만든다. 풀잎이면 영어 발음 사전을 먼저 불러온다
let resumeAfter = false;
async function rebuild(sums = false) {
  const d = doc; if (playing) resumeAfter = true;
  pause();
  if (isPulip() && !englishReady()) await loadEnglish();
  if (doc !== d || $('#reader').hidden) { resumeAfter = false; return; }
  buildPlan(); renderDoc(); await loadCachedKeys(); highlight(cur.block, cur.sent, true);
  if (sums) startSummaries();
  if (resumeAfter) { resumeAfter = false; play(); }
}
async function previewVoice() {
  readSettings();
  if (!engineReady()) { toast('음성 모델 불러오는 중…', 0); await ensureModel(); toast(''); }
  if (!engineReady()) { toast('음성 모델을 받은 뒤 미리 들을 수 있습니다.'); return; }
  toast('미리듣기 만드는 중…', 0);
  try {
    const a = await synth('칼롱은 시장이 경제학에 의해 수행된다고 주장한다.', 'ko');
    const b = isPulip() ? await synth('라투르와 해러웨이는 에스티에스의 대표적인 학자이다.', 'ko') : await synth('This study examines how audio-assisted reading works.', 'en');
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
    if (engineReady()) {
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
  if (isWide() && settings.side && settings.sideTab === 'notes') renderSide();
  el.classList.toggle('marked', !!m?.hl);
  if (m?.hl) el.dataset.c = m.color || 'y'; else delete el.dataset.c;
  el.classList.toggle('has-memo', !!(m && (m.memo || m.voices.length)));
}
function toggleHighlight(i = cur.block, si = cur.sent, color = null) {
  const m = markAt(i, si, true);
  if (!m) return;
  if (color) {   // 색을 직접 고름: 같은 색이면 지우고, 다른 색이면 바꾼다. 고른 색은 다음 형광펜의 기본색이 된다
    m.hl = !(m.hl && (m.color || 'y') === color);
    settings.hlColor = color; saveSettings(); renderTools();
  } else m.hl = !m.hl;
  if (m.hl) m.color = settings.hlColor;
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
  if (isWide()) { openSide('notes'); return; }
  renderNotes($('#notesList'), true);
  $('#notesDlg').showModal();
}
function renderNotes(ul, dialog) {
  ul.innerHTML = '';
  const list = sortedMarks();
  if (dialog) $('#notesEmpty').hidden = list.length > 0;
  $$('.hl-play').forEach(b => b.disabled = !list.some(([, m]) => m.hl));
  for (const [k, m] of list) {
    const li = document.createElement('li');
    li.className = m.hl ? 'marked-item' : '';
    if (m.hl) li.dataset.c = m.color || 'y';
    const q = document.createElement('blockquote'); q.textContent = m.text; li.appendChild(q);
    if (m.memo) { const p = document.createElement('p'); p.className = 'memo'; p.textContent = m.memo; li.appendChild(p); }
    const meta = document.createElement('p'); meta.className = 'hint';
    meta.textContent = [m.page != null ? `${m.page + 1}쪽` : '', m.voices?.length ? `음성 메모 ${m.voices.length}개` : ''].filter(Boolean).join(' · ');
    li.appendChild(meta);
    li.onclick = () => {
      const i = plan.findIndex((it, idx) => it.sentences.some((s, si) => markKey(idx, si) === k));
      if (i < 0) return;
      const si = plan[i].sentences.findIndex((s, j) => markKey(i, j) === k);
      if (!dialog) { goSentence(i, si); return; }
      $('#notesDlg').close();
      cur = { block: i, sent: si }; highlight(i, si, true); savePos();
      openMemo(i, si);
    };
    ul.appendChild(li);
  }
  return list.length;
}
function toMarkdown() {
  const list = sortedMarks();
  const d = new Date();
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  let md = `# ${doc.title}\n\n- 내보낸 날짜: ${date}\n- 형광펜 ${list.filter(([, m]) => m.hl).length}개 · 메모 ${list.filter(([, m]) => m.memo || m.voices?.length).length}개\n\n## 형광펜과 메모\n\n`;
  for (const [, m] of list) {
    md += `> ${m.text.replace(/\n/g, ' ')}\n`;
    const tag = [m.page != null ? `${m.page + 1}쪽` : '', m.hl && m.color && m.color !== 'y' ? COLOR_NAMES[m.color] : ''].filter(Boolean).join(' · ');
    if (tag) md += `> — ${tag}\n`;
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
let orig = { pdf: null, page: 0, crop: true, rendering: false, id: null, n: 0 };
const canOrig = () => !!doc?.file && (doc.kind === 'pdf' || doc.kind === 'docx');
async function openOriginal() {
  if (!canOrig()) { toast(doc.kind === 'pdf' || doc.kind === 'docx' ? '이 문서는 원본이 저장되어 있지 않습니다. 목록에서 지우고 다시 열면 원본 보기를 쓸 수 있습니다.' : '원본 보기는 PDF와 DOCX만 지원합니다.', 5000); return; }
  closeOriginal();
  const my = ++orig.n, d = doc;   // 여는 동안 다른 문서로 옮기면 그만둔다
  orig.id = d.id;
  $('#origView').hidden = false;
  document.body.classList.add('orig-open');
  const box = $('#origPages');
  box.innerHTML = '<p class="hint">원본을 여는 중…</p>';
  try {
    if (d.kind === 'pdf') {
      $('#origPdfBar').hidden = false;
      const pdfjs = await getPdfjs(), bytes = await d.file.arrayBuffer();
      if (my !== orig.n) return;
      const task = pdfjs.getDocument(pdfOpts(bytes));
      orig.task = task;
      const pdf = await task.promise;
      if (my !== orig.n) return;
      orig.pdf = pdf;
      orig.page = orig.follow = nowPage() ?? 0;
      await renderOrigPage();
      if (isWide() && my === orig.n) { await ensureBreaks(d); if (my === orig.n) { followOrig(); markOrig(); } }
    } else {
      $('#origPdfBar').hidden = true;
      await getZip();
      if (!globalThis.docx) await loadScript(LIBS.docxPreview);
      if (my !== orig.n) return;
      const tmp = document.createElement('div');
      await globalThis.docx.renderAsync(d.file, tmp, null, { inWrapper: false, ignoreWidth: true, ignoreHeight: true });
      if (my === orig.n) box.replaceChildren(...tmp.childNodes);
    }
  } catch (e) { if (my !== orig.n) return; box.innerHTML = ''; toast('원본을 열 수 없습니다: ' + e.message, 5000); }
}
function closeOriginal() {
  orig.n++;
  $('#origView').hidden = true;
  document.body.classList.remove('orig-open');
  $('#origPages').innerHTML = '';
  try { orig.task?.destroy(); } catch {}
  orig.pdf = null; orig.task = null; orig.id = null; orig.geo = null;
}
const nowPage = () => plan[cur.block] ? sentPages(cur.block, cur.sent)?.[0] ?? null : null;
// 쪽 하나의 글자를 띄어쓰기 없이 이어 붙이고, 글자마다 줄과 가로 위치를 적어 둔다
function pageChars(lines) {
  let flat = ''; const at = [];
  lines.forEach((l, k) => {
    const pos = /[A-Za-z]-$/.test(l.text) ? l.pos.slice(0, -1) : l.pos;   // 줄 끝 붙임표는 본문에서도 뺀다
    for (const [ch, x0, x1] of pos) { flat += ch; at.push([k, x0, x1]); }
  });
  return { lines, flat, at };
}
const solidText = t => t.replace(/[\s\u00A0\u2002-\u200B]/g, '');
// 지금 문장이 이 쪽에서 차지하는 글자 범위 [시작, 끝]
function findOnPage(g, i, si) {
  const it = plan[i], b = doc.blocks[it.src];
  if (b.page == null || it.sentences[si]?.note) return null;
  const full = solidText(b.text);
  let a = it.sentences.slice(0, si).filter(s => !s.note).reduce((n, s) => n + solidLen(textOf(s)), 0);
  let z = a + solidLen(textOf(it.sentences[si])), p0 = 0, p1 = full.length;
  // 여러 쪽에 걸친 문단은 이 쪽에 실린 부분만
  const cuts = [{ n: 0, page: b.page }, ...(b.breaks || [])], k = cuts.findIndex(c => c.page === g.page);
  if (k < 0) return null;
  if (doc.paged) { p0 = cuts[k].n; p1 = cuts[k + 1]?.n ?? full.length; }
  a = Math.max(a, p0); z = Math.min(z, p1);
  if (z <= a) return null;
  const want = full.slice(a, z);
  // 같은 문장이 한 쪽에 두 번 나올 수 있으므로 앞뒤 글자를 붙여 먼저 찾는다
  for (const c of [24, 8, 0]) {
    const pre = full.slice(Math.max(p0, a - c), a), at = g.flat.indexOf(pre + want + full.slice(z, Math.min(p1, z + c)));
    if (at >= 0) return [at + pre.length, at + pre.length + want.length];
  }
  // 중간에 다른 글이 끼어 이어지지 않으면 앞머리만이라도
  for (let n = Math.min(want.length, 40); n >= 10; n -= 10) { const at = g.flat.indexOf(want.slice(0, n)); if (at >= 0) return [at, at + n]; }
  return null;
}
// 원본 위에 읽는 문장 표시
function markOrig(jump = false) {
  const g = orig.geo;
  if (!g || !orig.pdf || orig.id !== doc?.id || !plan[cur.block]) return;
  g.layer.replaceChildren();
  const r = findOnPage(g, cur.block, cur.sent);
  if (!r) return;
  const rows = new Map();
  for (let k = r[0]; k < r[1]; k++) {
    const [ln, x0, x1] = g.at[k], o = rows.get(ln);
    if (o) { o[0] = Math.min(o[0], x0); o[1] = Math.max(o[1], x1); } else rows.set(ln, [x0, x1]);
  }
  const W = g.box[2] - g.box[0], H = g.box[3] - g.box[1];
  for (const [ln, [x0, x1]] of rows) {
    const l = g.lines[ln];
    const [ax, ay] = g.base.convertToViewportPoint(x0, l.y + l.h * 0.98), [bx, by] = g.base.convertToViewportPoint(x1, l.y - l.h * 0.26);
    const d = document.createElement('div');
    d.style.cssText = `left:${100 * (Math.min(ax, bx) - 1 - g.box[0]) / W}%;top:${100 * (Math.min(ay, by) - g.box[1]) / H}%;width:${100 * (Math.abs(bx - ax) + 2) / W}%;height:${100 * Math.abs(by - ay) / H}%`;
    g.layer.append(d);
  }
  // 표시가 화면 밖이면 원본 칸만 움직인다
  if (!jump && Date.now() - userScrollAt < 4000) return;
  const holder = $('#origPages'), h = holder.getBoundingClientRect(), f = g.layer.firstChild.getBoundingClientRect(), e = g.layer.lastChild.getBoundingClientRect();
  if (f.top < h.top + 10 || e.bottom > h.bottom - 10) holder.scrollTo({ top: holder.scrollTop + f.top - h.top - h.height * 0.3, behavior: jump ? 'auto' : 'smooth' });
}
// 나란히 보기: 읽는 문장이 다른 쪽으로 넘어갔을 때만 따라간다(손으로 넘겨 본 쪽은 그대로 둔다)
function followOrig() {
  if (!isWide() || !orig.pdf || orig.id !== doc?.id) return;
  const pg = nowPage();
  if (pg == null || pg === orig.follow) return;
  orig.follow = orig.page = pg;
  renderOrigPage();
}
async function renderOrigPage() {
  if (orig.rendering) { orig.again = true; return; }
  orig.rendering = true;
  try { do { orig.again = false; if (orig.pdf) await drawOrigPage(orig.n); } while (orig.again); }
  catch (e) { if (orig.pdf) console.error(e); }
  finally { orig.rendering = false; }
}
async function drawOrigPage(my) {
  {
    const n = Math.max(0, Math.min(orig.pdf.numPages - 1, orig.page));
    orig.page = n;
    $('#origPageNo').textContent = `${n + 1} / ${orig.pdf.numPages}`;
    const page = await orig.pdf.getPage(n + 1);
    const base = page.getViewport({ scale: 1 });
    // 여백 자르기: 글자가 있는 영역만
    let box = [0, 0, base.width, base.height];
    const tc = await page.getTextContent();
    if (orig.crop) {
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
    const cssW = Math.min((holder.clientWidth || window.innerWidth) - (isWide() ? 24 : 0), 900);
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
    if (my !== orig.n) return;
    const sheet = document.createElement('div'); sheet.className = 'orig-sheet';
    const layer = document.createElement('div'); layer.className = 'orig-marks';
    c.style.width = ''; sheet.style.width = (c.width / dpr) + 'px';
    sheet.append(c, layer);
    holder.replaceChildren(sheet);
    holder.scrollTop = 0;
    orig.geo = { page: n, base, box, layer, ...pageChars(pdfLines(tc.items, true)) };
    markOrig(true);
  }
}

/* ---------- MP3 내보내기 ---------- */
async function exportMp3() {
  const title = doc.title;
  const recs = await runAll('mp3');
  if (!recs) return;
  showJob('MP3로 바꾸는 중…');
  const lame = await ensureLame();
  const rate = recs[0] ? new DataView(await recs[0].blob.slice(24, 28).arrayBuffer()).getUint32(0, true) : 22050;
  const enc = new lame.Mp3Encoder(1, rate, settings.kbps || 48);
  const out = [];
  for (let k = 0; k < recs.length; k++) {
    const pcm = new Int16Array((await recs[k].blob.arrayBuffer()).slice(44));
    for (let o = 0; o < pcm.length; o += 1152) { const b = enc.encodeBuffer(pcm.subarray(o, o + 1152)); if (b.length) out.push(new Uint8Array(b)); }
    if (k % 20 === 0) { showJob(`MP3로 바꾸는 중 ${k + 1}/${recs.length}`); await new Promise(r => setTimeout(r)); }
  }
  const end = enc.flush(); if (end.length) out.push(new Uint8Array(end));
  const name = safeName(title) + '.mp3';
  const blob = new Blob(out, { type: 'audio/mpeg' });
  const mb = (blob.size / 1048576).toFixed(1);
  // 아이폰은 버튼을 누른 직후에만 저장(공유) 창을 열 수 있으므로, 완성되면 저장 버튼을 따로 누르게 한다
  showJob(`MP3 준비 완료 (${mb}MB)`, [['저장하기', () => saveFile(blob, name), 'primary small'], ['닫기', () => showJob('')]]);
}

/* ---------- 문장·문단 반복 ---------- */
let rep = null;   // { unit: 'sent'|'para', times, done, block, sent }
function renderRep() {
  const b = $('#repBtn');
  b.classList.toggle('on', !!rep);
  b.textContent = rep ? `↻ ${rep.unit === 'para' ? '문단' : '문장'} ${rep.done + 1}/${rep.times === Infinity ? '∞' : rep.times}` : '반복';
}
function openRep() {
  $$('#repGrid button').forEach(b => b.classList.toggle('on', !!rep && b.dataset.p === `${rep.unit}:${rep.times === Infinity ? 0 : rep.times}`));
  $('#repOff').hidden = !rep;
  $('#repDlg').showModal();
}
function setRep(unit, times) {
  $('#repDlg').close();
  const u = nextUnit(cur.block, cur.sent);
  if (!unit || !u) { rep = null; renderRep(); if (playing) prepareNext(token); return; }
  rep = { unit, times: times || Infinity, done: 0, block: u[0], sent: u[1] };
  renderRep();
  if (playing) prepareNext(token);
  else {
    unlockAudio();
    const from = unit === 'para' ? nextUnit(u[0], 0) : u;   // 멈춰 있었으면 문단 처음부터
    play(...from);
  }
}

/* ---------- 인용 복사 ---------- */
let citeAt = null;   // { text, from, to, spans } — 창을 연 순간의 문장(재생이 넘어가도 그대로)
function quoteText(s) {
  return s.parts.filter(p => !(p.skip && /^\s*[⁽(]?[⁰¹²³⁴⁵⁶⁷⁸⁹\d*]{1,3}[⁾)]?\s*$/.test(p.t))).map(p => p.t).join('').replace(/\u2063/g, '').replace(/\s+/g, ' ').trim();
}
const solidLen = t => t.replace(/\s/g, '').length;
// 문장이 실린 PDF 쪽(0부터): [시작, 끝]
function sentPages(i, si) {
  const it = plan[i], b = doc.blocks[it.src];
  if (b.page == null) return null;
  const before = it.sentences.slice(0, si).filter(s => !s.note).reduce((a, s) => a + solidLen(textOf(s)), 0);
  const end = before + solidLen(textOf(it.sentences[si]));
  let from = b.page, to = b.page;
  for (const k of b.breaks || []) { if (k.n <= before) from = k.page; if (k.n < end) to = k.page; }
  return [from, to];
}
// 예전에 연 PDF에는 쪽이 바뀐 자리가 없으므로 원본에서 한 번 다시 읽는다
async function ensureBreaks(d = doc) {
  if (d.kind !== 'pdf' || d.paged || !d.file) return;
  try {
    const p = await parseFile(d.file, parseXml);
    if (p.blocks.length === d.blocks.length && p.blocks.every((b, k) => b.text === d.blocks[k].text)) {
      p.blocks.forEach((b, k) => { if (b.breaks) d.blocks[k].breaks = b.breaks; });
      d.paged = true;
      await store.putDoc(d);
    }
  } catch (e) { console.error(e); }
}
async function openCite() {
  const { block: i, sent: si } = cur, d = doc, s = plan[i]?.sentences[si];
  if (!s || s.note) { toast('본문 문장을 고른 뒤 눌러 주세요.'); return; }
  if (d.kind === 'pdf' && !d.paged && d.file) { toast('쪽수를 확인하는 중…', 0); await ensureBreaks(); toast(''); if (doc !== d || $('#reader').hidden) return; }
  const pg = d.kind === 'pdf' ? sentPages(i, si) : null, c = d.cite || {};
  citeAt = { text: quoteText(s), pg };
  $('#ciAuthor').value = c.author || ''; $('#ciYear').value = c.year || '';
  $('#ciPage').value = pg ? (c.off != null ? pg[0] + c.off : '') : '';
  $('#ciPageHint').textContent = pg
    ? `이 문장은 PDF ${pg[0] + 1}쪽${pg[1] > pg[0] ? `에서 ${pg[1] + 1}쪽에 걸쳐` : '에'} 있습니다. 지면에 인쇄된 ${pg[1] > pg[0] ? '시작 ' : ''}쪽수를 한 번 넣으면 이 문서의 다른 문장은 자동으로 계산합니다.` + (d.paged ? '' : ' 문단이 두 쪽에 걸치면 쪽수가 하나 어긋날 수 있으니 확인해 주세요.')
    : '이 파일에는 쪽 정보가 없어 직접 넣어야 합니다.';
  renderCite();
  $('#citeDlg').showModal();
}
function citeString() {
  const author = $('#ciAuthor').value.trim(), year = $('#ciYear').value.trim();
  let page = $('#ciPage').value.trim();
  if (citeAt.pg && citeAt.pg[1] > citeAt.pg[0] && /^\d+$/.test(page)) page += '-' + (+page + citeAt.pg[1] - citeAt.pg[0]);
  const src = [author, year].filter(Boolean).join(', ') + (page ? (author || year ? ': ' : '') + page : '');
  // 겹따옴표 안의 겹따옴표는 홑따옴표로
  const t = citeAt.text.replace(/“([^”]*)”/g, '‘$1’').replace(/"([^"]*)"/g, '‘$1’');
  return src ? `“${t.replace(/\.$/, '')}”(${src}).` : `“${t}”`;
}
function renderCite() { $('#ciPreview').textContent = citeString(); }
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch {}
  const a = document.createElement('textarea'); a.value = t; $('#citeDlg').appendChild(a); a.select();
  const ok = document.execCommand('copy'); a.remove(); return ok;
}
async function copyCite() {
  const page = $('#ciPage').value.trim(), c = { ...(doc.cite || {}), author: $('#ciAuthor').value.trim(), year: $('#ciYear').value.trim() };
  if (citeAt.pg) { if (/^\d+$/.test(page)) c.off = +page - citeAt.pg[0]; else if (!page) delete c.off; }
  doc.cite = c;
  const ok = await copyText(citeString());
  store.putDoc(doc);
  if (ok) { $('#citeDlg').close(); toast('인용문을 복사했습니다.', 2000); }
  else $('#ciPageHint').textContent = '복사하지 못했습니다. 위 글을 길게 눌러 직접 복사해 주세요.';
}

/* ---------- 형광펜만 이어 듣기 ---------- */
let hlOnly = null;   // 듣는 중이면 { back: 원래 읽던 위치 }
function isMarked(i, si) { const k = markKey(i, si); return !!(k && doc.marks?.[k]?.hl); }
function markedUnits() {
  const out = [];
  plan.forEach((it, i) => it.sentences.forEach((s, si) => { if (s.runs.length && isMarked(i, si)) out.push([i, si]); }));
  return out;
}
function renderHlOnly() { $('#hlOnlyBtn').hidden = !hlOnly; }
function startHlOnly() {
  const first = markedUnits()[0];
  if (!first) { toast('읽을 수 있는 형광펜 문장이 없습니다.'); return; }
  $('#notesDlg').close();
  if (playing) pause(); else savePos();
  unlockAudio();
  hlOnly = hlOnly || { back: { ...cur } };
  renderHlOnly();
  play(...first);
}
// 그만 듣고 원래 읽던 곳으로
function endHlOnly() {
  if (!hlOnly) return;
  if (playing) pause();
  cur = hlOnly.back; hlOnly = null;
  renderHlOnly();
  highlight(cur.block, cur.sent, true);
}
// 다른 문장을 직접 골랐을 때: 모드만 끈다
function leaveHlOnly() { if (hlOnly) { hlOnly = null; renderHlOnly(); toast('형광펜만 듣기를 끝냈습니다.', 1500); } }

/* ---------- 본문 검색 ---------- */
// 띄어쓰기와 대소문자를 무시하고 찾는다. 원문 글자 위치도 함께 돌려준다
function findAll(text, q) {
  let flat = ''; const at = [];
  for (let k = 0; k < text.length; k++) {
    if (/\s/.test(text[k])) continue;
    const c = text[k].toLowerCase();
    for (let j = 0; j < c.length; j++) at.push(k);
    flat += c;
  }
  const hits = [];
  for (let p = flat.indexOf(q); p >= 0; p = flat.indexOf(q, p + q.length)) hits.push([at[p], at[p + q.length - 1] + 1]);
  return hits;
}
function runSearch() {
  const q = $('#findText').value.normalize('NFC').replace(/\s+/g, '').toLowerCase();
  const ul = $('#findList'); ul.innerHTML = '';
  if (!q) { $('#findCount').textContent = '띄어쓰기와 대소문자는 구분하지 않습니다.'; return; }
  let total = 0, rows = 0;
  const MAX = 200;
  const add = (text, hits, where, go) => {
    total += hits.length;
    if (++rows > MAX) return;
    const li = document.createElement('li'), b = document.createElement('button');
    b.type = 'button';   // 엔터를 눌렀을 때 첫 결과로 넘어가지 않게
    const from = Math.max(0, hits[0][0] - 40);
    let pos = from;
    if (from) b.append('…');
    for (const [s, e] of hits) {
      b.append(text.slice(pos, s));
      const m = document.createElement('mark'); m.textContent = text.slice(s, e); b.append(m); pos = e;
    }
    b.append(text.slice(pos, pos + 80) + (text.length > pos + 80 ? '…' : ''));
    if (where) { const w = document.createElement('small'); w.textContent = where; b.append(w); }
    b.onclick = e => { e.preventDefault(); $('#findDlg').close(); go(); };
    li.append(b); ul.append(li);
  };
  plan.forEach((it, i) => {
    if (it.hiddenNote && noteNumber(doc.blocks[it.src].text) != null) return;   // 번호 있는 각주는 아래에서 한 번만
    it.sentences.forEach((s, si) => {
      if (typeof s.note === 'number') return;
      const t = textOf(s), hits = findAll(t, q);
      if (hits.length) add(t, hits, [it.page != null ? `${it.page + 1}쪽` : '', it.hiddenNote ? '각주' : ''].filter(Boolean).join(' · '),
        it.hiddenNote ? () => toast(t, 8000) : () => goSentence(i, si));
    });
  });
  for (const [n, body] of noteMap) { const hits = findAll(body, q); if (hits.length) add(body, hits, `각주 ${n}`, () => showNote(n)); }
  $('#findCount').textContent = total ? `${total}곳에서 찾았습니다.` + (rows > MAX ? ` 앞쪽 ${MAX}문장만 보여 줍니다.` : '') : '찾는 말이 없습니다.';
}
function goSentence(i, si) {
  leaveHlOnly();
  cur = { block: i, sent: si };
  if (playing && speakable(i)) play(i, si); else { highlight(i, si, true); savePos(); }
}
function openFind() { $('#findDlg').showModal(); runSearch(); $('#findText').focus(); $('#findText').select(); }

/* ---------- 백업·옮기기 ---------- */
async function openBackup() {
  const mb = await fileBytes() / 1048576;
  $('#bkSize').textContent = mb >= 0.1 ? `(약 ${mb.toFixed(1)}MB)` : '';
  $('#bkState').textContent = ''; $('#bkSave').hidden = true;
  $('#backupDlg').showModal();
}
async function flushDoc() { clearTimeout(saveTimer); if (doc) await store.putDoc(doc); }
async function exportBackup() {
  const btn = $('#bkMake');
  btn.disabled = true; $('#bkSave').hidden = true; $('#bkState').textContent = '백업을 만드는 중…';
  try {
    await flushDoc();
    const { blob, count } = await makeBackup({ withFiles: $('#bkFiles').checked, dict: settings.dict, version: APP_VERSION });
    const d = new Date(), name = `낭독 백업 ${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.zip`;
    $('#bkState').textContent = `문서 ${count}개를 담았습니다 (${(blob.size / 1048576).toFixed(1)}MB). 저장하기를 눌러 주세요.`;
    $('#bkSave').hidden = false;
    $('#bkSave').onclick = e => { e.preventDefault(); saveFile(blob, name); };
  } catch (e) { $('#bkState').textContent = '백업 실패: ' + e.message; }
  btn.disabled = false;
}
async function importBackup(file) {
  if (!$('#backupDlg').open) await openBackup();
  $('#bkState').textContent = '불러오는 중…';
  try {
    if (job) job.stop = true;
    await flushDoc();
    // 열려 있던 문서의 예전 내용이 합친 결과를 덮어쓰지 않게 비운다
    sumToken++; doc = null; plan = [];
    const r = await readBackup(file);
    const have = new Set((settings.dict || []).map(e => e.from));
    const extra = r.dict.filter(e => !have.has(e.from)).map(e => ({ from: e.from, to: e.to }));
    if (extra.length) { settings.dict = [...(settings.dict || []), ...extra]; saveSettings(); }
    $('#bkState').textContent = `불러왔습니다. 새 문서 ${r.added}개, 합친 문서 ${r.merged}개` + (extra.length ? `, 발음 ${extra.length}개` : '');
  } catch (e) { $('#bkState').textContent = '불러오기 실패: ' + e.message; }
  renderLibrary();
}

/* ---------- 넓은 화면: 목차·서재·노트 | 본문 | 원본 ---------- */
const wideMq = window.matchMedia('(min-width: 1000px)');
function isWide() { return wideMq.matches; }
let wasWide = null;
function syncLayout() {
  const wide = isWide(), changed = wasWide !== null && wasWide !== wide;
  wasWide = wide;
  document.body.classList.toggle('wide', wide);
  if (changed) closeOriginal();
  if ($('#reader').hidden || !doc) return;
  const view = canOrig() ? settings.view : 'text';
  $('#reader').dataset.view = wide ? view : 'text';
  $('#reader').classList.toggle('no-side', !settings.side);
  $('#reader').style.setProperty('--orig', settings.origW / 100);
  $('#viewSeg').hidden = !canOrig();
  $$('#viewSeg button').forEach(b => { b.classList.toggle('on', b.dataset.v === view); b.setAttribute('aria-pressed', b.dataset.v === view); });
  $('#side').hidden = !(wide && settings.side);
  $('#split').hidden = !(wide && view === 'both');
  renderTools();
  if (!wide) return;
  renderSide();
  if (view === 'text') closeOriginal();
  else if (orig.id !== doc.id) openOriginal();
  else renderOrigPage();
}
wideMq.addEventListener('change', () => { syncLayout(); if (doc && !$('#reader').hidden) highlight(cur.block, cur.sent, true); });
let resizeTimer = null;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (isWide() && orig.pdf) renderOrigPage(); }, 250); });
function openSide(tab) {
  settings.side = true; settings.sideTab = tab; saveSettings(); syncLayout();
}
async function renderSide() {
  const tab = settings.sideTab, body = $('#sideBody');
  $$('.side-tabs button').forEach(b => { b.classList.toggle('on', b.dataset.tab === tab); b.setAttribute('aria-selected', b.dataset.tab === tab); });
  $('#sideNoteBtns').hidden = tab !== 'notes'; $('#sideLibBtns').hidden = tab !== 'lib';
  const ul = document.createElement('ul');
  let empty = '';
  if (tab === 'toc') { ul.className = 'toc-list'; if (!renderToc(ul)) empty = '이 문서에서 절 제목을 찾지 못했습니다.'; }
  else if (tab === 'notes') { ul.className = 'notes-list'; if (!renderNotes(ul)) empty = '아직 형광펜이나 메모가 없습니다.'; }
  else {
    ul.className = 'toc-list';
    const docs = (await store.allDocs()).sort((a, b) => (b.opened || b.added) - (a.opened || a.added));
    if (settings.sideTab !== 'lib') return;
    for (const d of docs) {
      const li = document.createElement('li'), m = document.createElement('small');
      li.textContent = d.title; li.className = d.id === doc?.id ? 'now' : '';
      m.textContent = `${d.kind.toUpperCase()} · ${d.blocks.length ? Math.round(100 * (d.pos?.block || 0) / d.blocks.length) : 0}%`;
      li.append(m);
      li.onclick = () => { if (d.id !== doc?.id) openDoc(d.id); };
      ul.append(li);
    }
  }
  if (empty) { const p = document.createElement('p'); p.className = 'hint'; p.textContent = empty; body.replaceChildren(p); }
  else body.replaceChildren(ul);
  ul.querySelector('.now')?.scrollIntoView({ block: 'nearest' });
}
function markSideToc() {
  if (!isWide() || !settings.side || settings.sideTab !== 'toc') return;
  const now = String(currentSection()), old = $('#sideBody .now');
  if (old?.dataset.i === now) return;
  old?.classList.remove('now');
  const li = $(`#sideBody li[data-i="${now}"]`);
  if (li) { li.classList.add('now'); li.scrollIntoView({ block: 'nearest' }); }
}

/* ---------- 진행 막대·문장 이동 ---------- */
let units = null, seeking = false;   // 읽을 수 있는 문장 [문단, 문장] 전체
function unitList() {
  if (!units) { units = []; plan.forEach((it, i) => it.sentences.forEach((x, j) => { if (x.runs.length) units.push([i, j]); })); }
  return units;
}
function unitIndex() {
  const u = unitList(), at = ([i, j]) => i * 1e5 + j, now = at([cur.block, cur.sent]);
  let lo = 0, hi = u.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (at(u[m]) < now) lo = m + 1; else hi = m; }
  return Math.min(lo, Math.max(0, u.length - 1));
}
function renderSeek() {
  if (seeking) return;
  const n = unitList().length, k = unitIndex();
  $('#seek').max = Math.max(0, n - 1); $('#seek').value = k;
  $('#posNo').textContent = n ? `${k + 1}/${n}` : '';
}
function jumpSent(dir) {
  if (hlOnly) { jump(dir); return; }
  const u = unitList()[unitIndex() + dir];
  if (u) goSentence(...u);
}

/* ---------- 형광펜 색·바로 메모 ---------- */
const COLOR_NAMES = { y: '노랑', g: '초록', b: '파랑', p: '분홍' };
function renderTools() {
  $$('.color').forEach(b => { b.classList.toggle('on', b.dataset.c === settings.hlColor); });
  $('.hl-swatch').dataset.c = settings.hlColor;
  $('#fontNo').textContent = settings.fontSize;
}
let quickAt = null;   // 메모를 쓰기 시작한 문장. 쓰는 동안 재생이 넘어가도 그 문장에 남긴다
function quickStart() {
  if (!markKey(cur.block, cur.sent)) { quickAt = null; return; }
  quickAt = [cur.block, cur.sent];
  $('#quickMemo').value = markAt(...quickAt)?.memo || '';
  document.querySelector(`.sent[data-i="${quickAt[0]}"][data-s="${quickAt[1]}"]`)?.classList.add('memo-target');
}
function quickSave() {
  const v = $('#quickMemo').value.trim(), at = quickAt;
  $$('.memo-target').forEach(e => e.classList.remove('memo-target'));
  $('#quickMemo').value = ''; quickAt = null;
  if (!at || v === (markAt(...at)?.memo || '')) return;
  markAt(...at, true).memo = v;
  cleanupMark(...at); refreshSentence(...at); store.putDoc(doc);
  toast(v ? '메모를 저장했습니다.' : '메모를 지웠습니다.', 1500);
}

/* ---------- 목차 ---------- */
const tocItems = () => plan.map((it, i) => ({ it, i })).filter(x => x.it.toc && x.it.sentences.length);
const sectionEnd = i => { for (let k = i + 1; k < plan.length; k++) if (plan[k].toc) return k; return plan.length; };
function currentSection() { let s = -1; for (const { i } of tocItems()) { if (i <= cur.block) s = i; else break; } return s; }
function openToc() {
  if (isWide()) { openSide('toc'); return; }
  $('#tocEmpty').hidden = renderToc($('#tocList')) > 0;
  $('#tocDlg').showModal();
  $('#tocList .now')?.scrollIntoView({ block: 'center' });
}
function renderToc(ul) {
  ul.innerHTML = '';
  const items = tocItems();
  const now = currentSection();
  for (const { it, i } of items) {
    const li = document.createElement('li');
    li.className = i === now ? 'now' : ''; li.dataset.i = i;
    li.textContent = textOf(it.sentences[0]) + (it.sentences.length > 1 ? ' …' : '');
    li.onclick = () => { $('#tocDlg').close(); goBlock(i); };
    ul.appendChild(li);
  }
  return items.length;
}
function goBlock(i) {
  leaveHlOnly();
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
  updateBuffer();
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
    rebuild();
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
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('drag'); const f = e.dataTransfer.files[0]; if (f) /\.zip$/i.test(f.name) ? importBackup(f) : addFile(f); });

  $('#backBtn').onclick = () => show('home');
  $$('.settingsBtn').forEach(b => b.onclick = openSettings);
  $('#setClose').onclick = e => { e.preventDefault(); readSettings(); $('#settings').close(); };
  $('#settings').addEventListener('close', readSettings);
  $('#setSteps').oninput = e => $('#stepsVal').textContent = e.target.value;
  $('#previewBtn').onclick = e => { e.preventDefault(); previewVoice(); };
  $('#homeVer').textContent = `v${APP_VERSION} · 만든이 이차연`;
  $('#gemTest').onclick = async e => {
    e.preventDefault();
    const k = $('#setGemKey').value.trim();
    if (!k) { sumStatus('키를 먼저 넣어 주세요.'); return; }
    sumStatus('확인 중…');
    try { const m = await pickModel(k); sumStatus(`사용 가능 (${m})`); } catch (err) { sumStatus(err.message); }
  };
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
  for (const r of RATES) {
    const b = document.createElement('button');
    b.className = 'ghost'; b.dataset.r = r; b.textContent = rateText(r);
    b.onclick = e => {
      e.preventDefault(); $('#rateDlg').close();
      if (r === settings.rate) return;
      settings.rate = r;
      players.forEach(el => { el.playbackRate = r; });
      renderRate(); saveSettings();
      if (playing && !engineReady()) play(cur.block, cur.sent);
    };
    $('#rateGrid').appendChild(b);
  }
  $('#rateBtn').onclick = () => { $$('#rateGrid button').forEach(b => b.classList.toggle('on', +b.dataset.r === settings.rate)); $('#rateDlg').showModal(); };
  $('#rateClose').onclick = e => { e.preventDefault(); $('#rateDlg').close(); };
  for (const unit of ['sent', 'para']) for (const n of [2, 3, 5, 0]) {
    const b = document.createElement('button');
    b.className = 'ghost'; b.dataset.p = `${unit}:${n}`; b.textContent = n ? `${n}번` : '계속';
    b.setAttribute('aria-label', `${unit === 'sent' ? '이 문장' : '이 문단'} ${b.textContent}`);
    b.onclick = e => { e.preventDefault(); setRep(unit, n); };
    $(unit === 'sent' ? '#repSent' : '#repPara').appendChild(b);
  }
  $('#repBtn').onclick = () => openRep();
  $('#repOff').onclick = e => { e.preventDefault(); setRep(null); };
  $('#repClose').onclick = e => { e.preventDefault(); $('#repDlg').close(); };
  $('#citeBtn').onclick = () => openCite();
  ['#ciAuthor', '#ciYear', '#ciPage'].forEach(q => $(q).addEventListener('input', renderCite));
  $('#citeDlg form').addEventListener('submit', e => { e.preventDefault(); copyCite(); });
  $('#ciClose').onclick = () => $('#citeDlg').close();
  $('#findBtn').onclick = () => openFind();
  $('#findText').addEventListener('input', runSearch);
  $('#findDlg form').addEventListener('submit', e => { e.preventDefault(); $('#findText').blur(); });
  $('#findClose').onclick = e => { e.preventDefault(); $('#findDlg').close(); };
  $$('.hl-play').forEach(b => b.onclick = e => { e.preventDefault(); startHlOnly(); });
  $('#sideBtn').onclick = () => { settings.side = !settings.side; saveSettings(); syncLayout(); };
  $$('.side-tabs button').forEach(b => b.onclick = () => openSide(b.dataset.tab));
  $('#sideOpen').onclick = () => $('#fileInput').click();
  $$('#viewSeg button').forEach(b => b.onclick = () => { settings.view = b.dataset.v; saveSettings(); syncLayout(); highlight(cur.block, cur.sent, true); });
  $('#prevSent').onclick = () => jumpSent(-1);
  $('#nextSent').onclick = () => jumpSent(1);
  const seek = $('#seek');
  seek.addEventListener('input', () => { seeking = true; $('#posNo').textContent = `${+seek.value + 1}/${unitList().length}`; });
  seek.addEventListener('change', () => { seeking = false; const u = unitList()[+seek.value]; seek.blur(); if (u) goSentence(...u); });
  $$('.color').forEach(b => b.onclick = () => toggleHighlight(cur.block, cur.sent, b.dataset.c));
  const qm = $('#quickMemo');
  qm.addEventListener('focus', quickStart);
  qm.addEventListener('blur', quickSave);
  qm.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return;   // 한글 조합 중의 엔터는 무시
    if (e.key === 'Enter') qm.blur();
    else if (e.key === 'Escape') { quickAt = null; qm.blur(); }
  });
  // 원본 너비: 경계선을 끌거나 방향키로 조절
  const split = $('#split');
  const setW = v => { settings.origW = Math.round(Math.max(20, Math.min(60, v))); $('#reader').style.setProperty('--orig', settings.origW / 100); };
  const doneW = () => { saveSettings(); renderOrigPage(); };
  split.addEventListener('pointerdown', e => {
    e.preventDefault(); split.setPointerCapture(e.pointerId);
    const left = $('#center').getBoundingClientRect().left, w = window.innerWidth - left;
    const mv = ev => setW(100 * (window.innerWidth - ev.clientX) / w);
    split.addEventListener('pointermove', mv);
    const end = () => { split.removeEventListener('pointermove', mv); doneW(); };
    split.addEventListener('pointerup', end, { once: true });
  });
  split.addEventListener('keydown', e => { if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return; e.preventDefault(); e.stopPropagation(); setW(settings.origW + (e.key === 'ArrowLeft' ? 2 : -2)); doneW(); });
  $('#hlOnlyBtn').onclick = () => endHlOnly();
  $('#backupBtn').onclick = () => openBackup();
  $('#bkMake').onclick = e => { e.preventDefault(); exportBackup(); };
  $('#bkLoad').onclick = e => { e.preventDefault(); $('#bkInput').click(); };
  $('#bkInput').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) importBackup(f); });
  $('#bkClose').onclick = e => { e.preventDefault(); $('#backupDlg').close(); };
  $('#fontDown').onclick = () => { queueMicrotask(renderTools); settings.fontSize = Math.max(14, settings.fontSize - 1); $('#content').style.fontSize = settings.fontSize + 'px'; saveSettings(); };
  $('#fontUp').onclick = () => { queueMicrotask(renderTools); settings.fontSize = Math.min(28, settings.fontSize + 1); $('#content').style.fontSize = settings.fontSize + 'px'; saveSettings(); };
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
  $$('.md-out').forEach(b => b.onclick = e => { e.preventDefault(); saveFile(new Blob([toMarkdown()], { type: 'text/markdown' }), safeName(doc.title) + ' 노트.md'); });
  $('#noteRead').onclick = e => { e.preventDefault(); $('#noteDlg').close(); if (noteShown != null) speakAside(`각주 ${noteShown}. ` + (noteMap.get(noteShown) || '')); };
  $('#noteClose').onclick = e => { e.preventDefault(); $('#noteDlg').close(); };
  $('#mp3Btn').onclick = e => { e.preventDefault(); exportMp3(); };
  $('#logBtn').onclick = e => { e.preventDefault(); openChangelog(); };
  $('#diagBtn').onclick = e => { e.preventDefault(); $('#diagText').textContent = diagList().slice().reverse().join('\n') || '기록 없음'; $('#diagDlg').showModal(); };
  $('#diagClose').onclick = e => { e.preventDefault(); $('#diagDlg').close(); };
  $('#diagClear').onclick = e => { e.preventDefault(); try { localStorage.removeItem(DIAG); } catch {} $('#diagText').textContent = '기록 없음'; };
  $('#tocBtn').onclick = () => openToc();
  $('#tocClose').onclick = e => { e.preventDefault(); $('#tocDlg').close(); };
  $('#tocSkip').onclick = e => { e.preventDefault(); $('#tocDlg').close(); skipSection(); };
  $('#timerBtn').onclick = () => $('#timerDlg').showModal();
  $$('#timerDlg [data-t]').forEach(b => b.onclick = e => { e.preventDefault(); const [k, m] = b.dataset.t.split(':'); setTimer(k === 'off' ? null : k, +m); });
  $('#wordDlg form').addEventListener('submit', e => { e.preventDefault(); saveWord($('#wdKo').value.trim()); });
  $('#wdTry').onclick = () => tryWord();
  $('#wdReset').onclick = () => saveWord('');
  $('#wdPlay').onclick = () => { const { i, si } = wordAt; $('#wordDlg').close(); leaveHlOnly(); cur = { block: i, sent: si }; unlockAudio(); play(i, si); };
  $('#wdClose').onclick = () => $('#wordDlg').close();
  $('#setEngine').addEventListener('change', () => { fillVoices(); readSettings(); });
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
    const sb = e.target.closest('.sumBtn');
    if (sb) { e.stopPropagation(); toggleSum(+sb.dataset.i); return; }
    const fn = e.target.closest('.fn');
    if (fn) { e.stopPropagation(); showNote(+fn.dataset.n); return; }
    if (pressed) { pressed = false; return; }
    const wd = e.target.closest('.eng');
    if (wd) { openWord(wd); return; }
    const s = e.target.closest('.sent');
    if (!s) return;
    const i = +s.dataset.i, si = +s.dataset.s;
    if (!speakable(i)) return;
    leaveHlOnly();
    cur = { block: i, sent: si };
    unlockAudio();
    play(i, si);
  });
  document.addEventListener('keydown', e => {
    if ($('#reader').hidden || e.target.closest('input,textarea,select,dialog')) return;
    if (e.code === 'Space') { e.preventDefault(); playing ? pause() : play(); }
    else if (e.key === 'ArrowRight') e.shiftKey ? jumpSent(1) : jump(1);
    else if (e.key === 'ArrowLeft') e.shiftKey ? jumpSent(-1) : jump(-1);
    else if ('1234'.includes(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) toggleHighlight(cur.block, cur.sent, 'ygbp'[e.key - 1]);
    else if (e.key === 'h' || e.key === 'ㅗ') toggleHighlight();
    else if (e.key === 'm' || e.key === 'ㅡ') openMemo();
    else if (e.key === 't' || e.key === 'ㅅ') openToc();
    else if (e.ctrlKey || e.metaKey) return;
    else if (e.key === 'r' || e.key === 'ㄱ') openRep();
    else if (e.key === 'c' || e.key === 'ㅊ') { e.preventDefault(); openCite(); }
    else if ((e.key === 'f' || e.key === 'ㄹ') && !e.ctrlKey && !e.metaKey) { e.preventDefault(); openFind(); }
  });
  if ('speechSynthesis' in window) speechSynthesis.onvoiceschanged = () => {};
}
function rateText(r) { return r.toFixed(2).replace(/0$/, '').replace(/\.0$/, '') + '×'; }
function renderRate() { $('#rateBtn').textContent = rateText(settings.rate); }

wire();
renderRate();
renderPlayBtn();
initModelState();
syncLayout();
show('home');
setupUpdates();
if ('serviceWorker' in navigator && !self.crossOriginIsolated) {
  navigator.serviceWorker.ready.then(() => {
    if (self.crossOriginIsolated || !navigator.serviceWorker.controller) return;
    if (sessionStorage.getItem('nangdok-coi-reload')) return;   // 한 번만
    sessionStorage.setItem('nangdok-coi-reload', '1');
    location.reload();
  });
}
announceUpdate();

