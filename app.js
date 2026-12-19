// 낭독 — 논문을 소리 내어 읽어 주는 웹앱
import { parseFile, parseText } from './parsers.js';
import { prepareBlock, chunkForSynth, DEFAULT_FILTERS } from './textproc.js';
import { encodeWav } from './engine.js';
import * as store from './store.js';

const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const parseXml = s => new DOMParser().parseFromString(s, 'application/xml');
const ENGINE_VER = 'st3-v1';
const VOICE_NAMES = { F1: '여성 1', F2: '여성 2', F3: '여성 3', F4: '여성 4', F5: '여성 5', M1: '남성 1', M2: '남성 2', M3: '남성 3', M4: '남성 4', M5: '남성 5' };
const RATES = [0.8, 0.9, 1.0, 1.1, 1.2, 1.35, 1.5, 1.75, 2.0];

/* ---------- 설정 ---------- */
const DEFAULTS = { engine: 'supertonic', voice: 'F1', steps: 8, rate: 1.0, noteMode: 'skip', tableMode: 'skip', fontSize: 18, filters: { ...DEFAULT_FILTERS } };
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
function startWorker() {
  if (worker) return;
  worker = new Worker('./tts-worker.js', { type: 'module' });
  worker.onmessage = e => {
    const m = e.data;
    if (m.type === 'audio') { pending.get(m.id)?.ok({ wav: m.wav, sr: m.sr }); pending.delete(m.id); }
    else if (m.type === 'synth-error') { pending.get(m.id)?.fail(new Error(m.msg)); pending.delete(m.id); }
    else if (m.type === 'progress') setModel('downloading', { p: m.p });
    else if (m.type === 'loading') setModel('loading');
    else if (m.type === 'ready') setModel('ready', { backend: m.backend });
    else if (m.type === 'need-download') setModel('need');
    else if (m.type === 'error') { setModel('error', { err: m.msg }); toast('음성 모델 오류: ' + m.msg); }
    else if (m.type === 'log') console.log('[tts]', m.msg);
  };
  worker.onerror = e => { setModel('error', { err: e.message }); };
  worker.postMessage({ type: 'init', download: false });
}
function downloadModel() {
  startWorker();
  if (navigator.storage?.persist) navigator.storage.persist();
  setModel('downloading', { p: 0 });
  worker.postMessage({ type: 'init', download: true });
}
function synth(text, lang) {
  return new Promise((ok, fail) => {
    const id = ++reqId;
    pending.set(id, { ok, fail });
    worker.postMessage({ type: 'synth', id, text, lang, voice: settings.voice, steps: settings.steps });
  });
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
  toast('문서를 읽는 중…', 0);
  try {
    const parsed = await parseFile(file, parseXml);
    if (!parsed.blocks.length) throw new Error(parsed.kind === 'pdf'
      ? '글자를 찾지 못했습니다. 스캔한 PDF는 아직 지원하지 않습니다.' : '본문을 찾지 못했습니다.');
    const doc = { id: Date.now().toString(36), ...parsed, added: Date.now(), pos: { block: 0, sent: 0 } };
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

function buildPlan() {
  const f = settings.filters;
  const opts = { noteMarks: doc.kind === 'pdf' };
  plan = [];
  doc.blocks.forEach((b, src) => {
    let item;
    if (b.type === 'table') {
      const text = b.text.replace(/ \| /g, ', ').replace(/ \/ /g, '. ');
      item = settings.tableMode === 'read'
        ? { type: 'table', src, sentences: prepareBlock({ text }, { ...f, numeric: false }, opts) }
        : { type: 'table', src, sentences: [{ parts: [{ t: '[표] ' + b.text, skip: true }], runs: [] }] };
    } else if (b.type === 'note') {
      item = settings.noteMode === 'after'
        ? { type: 'note', src, sentences: prepareBlock({ text: '각주. ' + b.text }, f, opts) }
        : { type: 'note', src, sentences: [{ parts: [{ t: b.text, skip: true }], runs: [] }] };
    } else {
      item = { type: b.type, src, sentences: prepareBlock(b, f, opts) };
    }
    plan.push(item);
    if (b.notes?.length && b.type !== 'note') {
      for (const n of b.notes) {
        plan.push(settings.noteMode === 'after'
          ? { type: 'note', src, sentences: prepareBlock({ text: '각주. ' + n }, f, opts) }
          : { type: 'note', src, hiddenNote: true, sentences: [{ parts: [{ t: n, skip: true }], runs: [] }] });
      }
    }
  });
}
const speakable = i => plan[i] && plan[i].sentences.some(s => s.runs.length);

function renderDoc() {
  const box = $('#content');
  box.innerHTML = '';
  box.style.fontSize = settings.fontSize + 'px';
  plan.forEach((it, i) => {
    const el = document.createElement(it.type === 'h' ? 'h3' : 'p');
    el.className = 'blk ' + it.type + (speakable(i) ? '' : ' mute') + (it.hiddenNote ? ' hidden-note' : '');
    el.dataset.i = i;
    it.sentences.forEach((s, si) => {
      const sp = document.createElement('span');
      sp.className = 'sent'; sp.dataset.i = i; sp.dataset.s = si;
      for (const p of s.parts) {
        if (p.skip) { const k = document.createElement('span'); k.className = 'skip'; k.textContent = p.t; sp.appendChild(k); }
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
const unitKey = (i, si) => hash([ENGINE_VER, settings.voice, settings.steps, plan[i].type,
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
  const p = (async () => {
    const hit = await store.getAudio(key);
    if (hit) return hit;
    const runs = plan[i].sentences[si].runs;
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
    const endOfBlock = si === lastSpeakableSent(i);
    silence(plan[i].type === 'h' ? 0.7 : endOfBlock ? 0.55 : 0.3);
    const all = new Float32Array(t);
    let o = 0;
    for (const x of pieces) { all.set(x, o); o += x.length; }
    const blob = new Blob([encodeWav(downsample(all), sr / 2)], { type: 'audio/wav' });
    const rec = { key, docId: doc.id, blob };
    await store.putAudio(rec).catch(e => console.warn('저장 실패', e));
    return rec;
  })();
  inflight.set(key, p);
  p.finally(() => inflight.delete(key));
  return p;
}

/* ---------- 재생 ---------- */
const audio = $('#audio');
let playing = false, token = 0, url = null;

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
function* upcoming(i, si, n) {
  let u = nextUnit(i, si + 1);
  while (u && n-- > 0) { yield u; u = nextUnit(u[0], u[1] + 1); }
}

async function play(fromBlock = cur.block, fromSent = cur.sent) {
  const my = ++token;
  playing = true;
  renderPlayBtn();
  const u = nextUnit(fromBlock, fromSent);
  if (!u) { stop(); toast('끝까지 읽었습니다.'); return; }
  const [i, si] = u;
  cur = { block: i, sent: si };
  highlight(i, si);
  savePos();
  if (settings.engine === 'supertonic' && model.state !== 'ready' && !warnedDevice) {
    warnedDevice = true;
    toast(model.state === 'downloading' || model.state === 'loading'
      ? '음성 모델을 준비하는 동안 기기 음성으로 읽습니다.'
      : '음성 모델이 없어 기기 음성으로 읽습니다. 설정에서 모델을 받을 수 있습니다.', 4000);
  }
  if (!useSupertonic()) return speakWithDevice(i, si, my);

  const cachedAlready = await store.getAudio(unitKey(i, si));
  if (!cachedAlready) setStatus('음성 만드는 중…');
  let rec;
  try { rec = cachedAlready || await unitAudio(i, si); }
  catch (e) { console.error(e); toast('음성 생성 실패: ' + e.message, 5000); stop(); return; }
  if (my !== token) return;
  setStatus('');
  if (url) URL.revokeObjectURL(url);
  url = URL.createObjectURL(rec.blob);
  audio.src = url;
  audio.playbackRate = settings.rate;
  audio.preservesPitch = true;
  try { await audio.play(); } catch (e) { if (my === token) { playing = false; renderPlayBtn(); } return; }
  // 다음 문장들을 미리 만든다
  (async () => { for (const [k, j] of upcoming(i, si, 6)) { if (my !== token) break; await unitAudio(k, j).catch(() => {}); } })();
}
let warnedDevice = false;

audio.addEventListener('ended', () => {
  if (!playing) return;
  play(cur.block, cur.sent + 1);
});
audio.addEventListener('playing', () => setStatus(''));
audio.addEventListener('waiting', () => setStatus('불러오는 중…'));

function pause() {
  playing = false; token++;
  audio.pause();
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  renderPlayBtn(); savePos();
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
  navigator.mediaSession.setActionHandler('play', () => play());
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
let prebuilding = false;
async function prebuildAll() {
  if (!useSupertonic()) { toast('먼저 설정에서 음성 모델을 받아 주세요.'); return; }
  if (prebuilding) { prebuilding = false; return; }
  prebuilding = true;
  $('#prebuildBtn').textContent = '미리 만들기 멈춤';
  const units = [];
  for (let u = nextUnit(0, 0); u; u = nextUnit(u[0], u[1] + 1)) units.push(u);
  let done = 0;
  for (const [i, si] of units) {
    if (!prebuilding || !doc) break;
    try { await unitAudio(i, si); } catch (e) { toast('생성 실패: ' + e.message); break; }
    done++;
    $('#prebuildState').textContent = `음성 미리 만들기 ${done}/${units.length} 문장`;
  }
  if (done === units.length) $('#prebuildState').textContent = '이 문서의 음성을 모두 만들었습니다. 오프라인에서도 들을 수 있습니다.';
  prebuilding = false;
  $('#prebuildBtn').textContent = '전체 음성 미리 만들기';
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
    downloading: `받는 중 ${Math.round((model.p || 0) * 100)}%`, loading: '불러오는 중…',
    ready: `준비됨 (${model.backend === 'webgpu' ? 'WebGPU 가속' : 'CPU'})`, error: '오류: ' + (model.err || ''),
  };
  el.textContent = map[model.state] || '';
  btn.hidden = !(model.state === 'need' || model.state === 'error');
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
  $('#setTable').value = settings.tableMode;
  for (const k of Object.keys(DEFAULT_FILTERS)) { const c = $('#f_' + k); if (c) c.checked = !!f[k]; }
  $('#prebuildRow').hidden = !doc || $('#reader').hidden;
  $('#settings').showModal();
}
function readSettings() {
  const before = JSON.stringify(settings);
  settings.engine = $('#setEngine').value;
  settings.voice = $('#setVoice').value;
  if (+$('#setSteps').value !== settings.steps) { settings.steps = +$('#setSteps').value; settings.stepsUser = true; }
  settings.noteMode = $('#setNote').value;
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

  $('#playBtn').onclick = () => playing ? pause() : play();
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
  $('#content').addEventListener('click', e => {
    const s = e.target.closest('.sent');
    if (!s) return;
    const i = +s.dataset.i, si = +s.dataset.s;
    if (!speakable(i)) return;
    cur = { block: i, sent: si };
    play(i, si);
  });
  document.addEventListener('keydown', e => {
    if ($('#reader').hidden || e.target.closest('input,textarea,select,dialog')) return;
    if (e.code === 'Space') { e.preventDefault(); playing ? pause() : play(); }
    else if (e.key === 'ArrowRight') jump(1);
    else if (e.key === 'ArrowLeft') jump(-1);
  });
  if ('speechSynthesis' in window) speechSynthesis.onvoiceschanged = () => {};
}
function renderRate() { $('#rateBtn').textContent = settings.rate.toFixed(2).replace(/0$/, '').replace(/\.0$/, '') + '×'; }

wire();
renderRate();
renderPlayBtn();
startWorker();
show('home');
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
