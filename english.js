// 풀잎TTS용 영어 처리: 한두 낱말은 한글 발음으로 바꾸고, 세 낱말 이상 이어지면 건너뛴다.
// 순서: 내 발음 사전 → 학자 이름·개념어(names.js) → 영어 발음 사전(data/eng-ko.txt) → 철자로 어림
import { NAMES, FIRST, TERMS } from './names.js';
import { spellToHangul } from './eng2ko.js';

const plain = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').replace(/œ/g, 'oe').replace(/’/g, "'");
const names = new Map(), first = new Map(), terms = new Map(), phrases = [];
const addPhrase = (k, v) => phrases.push([k, v]);
for (const [k, v] of Object.values(NAMES).flat()) (/[ -]/.test(k) ? addPhrase : (a, b) => names.set(plain(a), b))(k, v);
for (const [k, v] of FIRST) (/ /.test(k) ? addPhrase : (a, b) => first.set(plain(a), b))(k, v);
for (const [k, v] of TERMS) (/[ -]/.test(k) ? addPhrase : (a, b) => terms.set(plain(a).toLowerCase(), b))(k, v);
phrases.sort((a, b) => b[0].length - a[0].length);
const phraseMap = new Map(phrases.map(([k, v]) => [plain(k).replace(/[\s-]+/g, ' ').toLowerCase(), v]));
const RE_PHRASE = new RegExp(`(?<![A-Za-z])(?:${phrases.map(([k]) => plain(k).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[\s-]+/g, '[\\s\\-‐‑]+')).join('|')})(?![A-Za-z])`, 'gi');

let table = null, loading = null;
export const englishReady = () => !!table;
export function loadEnglish() {
  if (!loading) loading = fetch('data/eng-ko.txt').then(r => { if (!r.ok) throw new Error(r.status); return r.text(); }).then(setTable)
    .catch(e => { loading = null; console.warn('영어 발음 사전을 받지 못했습니다', e); });
  return loading;
}
export function setTable(txt) { const m = new Map(); for (const l of txt.split('\n')) { const k = l.indexOf('\t'); if (k > 0) m.set(l.slice(0, k), l.slice(k + 1)); } table = m; }

const ROMAN = { II: '이', III: '삼', IV: '사', VI: '육', VII: '칠', VIII: '팔', IX: '구', XI: '십일', XII: '십이' };
export const isAcronym = w => /^[A-Z]{1,6}s?$/.test(w) && !/^[A-Z]s$/.test(w) ;
// 낱말 하나 → { ko, known }. known은 직접 적어 둔 발음이라는 뜻
export function readWord(raw, next = '') {
  const w = plain(raw).replace(/'s$/i, ''), low = w.toLowerCase();
  if (ROMAN[w]) return { ko: ROMAN[w], known: true };
  if (/^[A-ZÀ-Þ]/.test(raw)) {
    if (/^[A-ZÀ-Þ]/.test(next) && first.has(w)) return { ko: first.get(w), known: true };
    if (names.has(w)) return { ko: names.get(w), known: true };
    if (first.has(w)) return { ko: first.get(w), known: true };
  }
  if (isAcronym(w)) return { ko: w, known: true };         // 약어는 풀잎이 글자 이름으로 읽는다
  if (terms.has(low)) return { ko: terms.get(low), known: false };
  const hit = table?.get(low) || (low.endsWith('s') && table?.get(low.slice(0, -1)) && table.get(low.slice(0, -1)) + '스');
  return { ko: hit || byParts(low) || spellToHangul(low), known: false, guess: !hit };
}
// 사전에 없는 합성어: 앞가지 + 아는 낱말, 또는 아는 낱말 둘
const PREFIX = { hyper: '하이퍼', inter: '인터', post: '포스트', neo: '네오', anti: '안티', multi: '멀티', techno: '테크노', socio: '소시오', micro: '마이크로', macro: '매크로', meta: '메타', trans: '트랜스', cyber: '사이버', geo: '지오', bio: '바이오', eco: '에코', non: '논', sub: '서브', super: '슈퍼', counter: '카운터', over: '오버', under: '언더', auto: '오토', poly: '폴리', semi: '세미', ultra: '울트라', quasi: '콰지', pseudo: '슈도', intra: '인트라', infra: '인프라', de: '디', re: '리', pre: '프리', co: '코', un: '언', dis: '디스', data: '데이터' };
function byParts(w) {
  const get = x => terms.get(x) || table?.get(x);
  for (const p of Object.keys(PREFIX).sort((a, b) => b.length - a.length)) if (w.startsWith(p) && w.length - p.length >= 4 && get(w.slice(p.length))) return PREFIX[p] + get(w.slice(p.length));
  for (let k = w.length - 4; k >= 4; k--) { const a = get(w.slice(0, k)), b = get(w.slice(k)); if (a && b) return a + b; }
  return null;
}
export const WORD = "[A-Za-zÀ-ÖØ-öø-ɏ]+(?:['’][A-Za-z]+)*";
const RE_WORD = new RegExp(WORD, 'g');
const phraseRead = t => { const p = plain(t); return p.length === t.length ? [...p.matchAll(RE_PHRASE)].filter(m => { const v = m[0]; return /^[A-Z]/.test(v) || /^[a-z]/.test(v) && TERMS.some(([k]) => plain(k).toLowerCase().replace(/-/g, ' ') === v.toLowerCase().replace(/[\s\-‐‑]+/g, ' ')); }) : []; };

export function toKorean(text) {
  // 여러 낱말로 된 이름 먼저
  const t0 = text.normalize('NFC'), hits = phraseRead(t0);
  let t = '', at = 0;
  for (const m of hits) { t += t0.slice(at, m.index) + phraseMap.get(m[0].replace(/[\s\-‐‑]+/g, ' ').toLowerCase()); at = m.index + m[0].length; }
  t += t0.slice(at);
  t = t.replace(/\s*&\s*/g, (m, k, all) => /[A-Za-z]{2}$/.test(all.slice(0, k)) || /[가-힣]$/.test(all.slice(0, k)) ? ' 앤드 ' : m);
  t = t.replace(/(?<=[A-Za-zÀ-ɏ])[-‐‑](?=[A-Za-zÀ-ɏ])/g, ' ');
  return t.replace(RE_WORD, (w, k, all) => {
    if (/[0-9]/.test(all[k - 1] || '') || /[0-9]/.test(all[k + w.length] || '')) return w;   // 5G, 3D
    const nx = /^\s+([A-Za-zÀ-ɏ]+)/.exec(all.slice(k + w.length));
    return readWord(w, nx ? nx[1] : '').ko;
  });
}

// 세 낱말 이상 이어지는 영어 구간. 사람 이름이나 약어로만 된 구간은 읽는다
const UNIT = `${WORD}(?:[-‐‑]${WORD})*`;   // actor-network처럼 붙임표로 이은 말은 한 낱말로 센다
const RE_RUN = new RegExp(`${UNIT}(?:[\\s,.:;&'’"“”\\-–—/()0-9]*[\\s–—/&]${UNIT}){2,}[.!?]?`, 'g');
export function englishRuns(text, userDict = t => t) {
  const out = [];
  for (const m of text.matchAll(RE_RUN)) {
    // 이름만 이어지는 구간은 쉼표마다 끊어 본다
    let rest = userDict(m[0]).normalize('NFC');
    let cut = '', at = 0;
    for (const h of phraseRead(rest)) { cut += rest.slice(at, h.index); at = h.index + h[0].length; }
    rest = cut + rest.slice(at);
    const ws = rest.match(RE_WORD) || [];
    if (!ws.some((w, k) => !/^(and|et|de|von|van|le|la)$/i.test(w) && !readWord(w, ws[k + 1] || '').known)) continue;
    let s = m.index, e = m.index + m[0].length;
    if (/[“‘"'(（\[「『《〈<]/.test(text[s - 1] || '') && /[”’"')）\]」』》〉>]/.test(text[e] || '')) { s--; e++; }   // 따옴표·괄호째 뺀다
    else if (/[.!?]$/.test(m[0]) && !/^\s*$/.test(text.slice(e))) e--;
    out.push({ s, e, kind: 'eng' });
  }
  return out;
}
// 영어가 대부분인 문서인지
export function mostlyEnglish(blocks) {
  let lat = 0, han = 0;
  for (const b of blocks) { lat += (b.text.match(/[A-Za-z]/g) || []).length; han += (b.text.match(/[가-힣]/g) || []).length; }
  return lat > 500 && lat > han * 2.5;
}
