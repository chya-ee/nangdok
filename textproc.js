// 낭독용 텍스트 처리: 괄호 인용·병기 생략, 문장 나누기, 한영 구분

import { englishRuns, toKorean } from './english.js';
import { mathRanges, symbolRanges, mendAround } from './mathskip.js';

export const DEFAULT_FILTERS = {
  citation: true,   // (이승철, 2026: 14), (Barad, 2007: 12)
  dash: false,      // 대시 사이 삽입구 — 이런 부분 —
  hanja: true,      // 자유주의(自由主義)
  gloss: true,      // 수행성(performativity)
  math: true,       // 수식 C = c + v, M-C-M′
  symbol: true,     // 용어 기호 가변자본 v
  url: true,        // URL, DOI
  noteMarks: true,  // 본문에 붙은 각주 번호 (PDF)
  numeric: true,    // 숫자·기호가 대부분인 줄(표 행, 수식)
  langSwitch: true, // 영어 구간은 영어 음성으로
  matter: true,     // 논문 부속 정보(투고일, 키워드, 서지·저자 정보, 참고문헌 이후, 영문 초록)
};

// 논문 부속 정보로 보이는 블록 번호 모음
export function matterSkips(blocks) {
  const skip = new Set();
  const REF = /^[<\[〈《【]?\s*(참\s*고\s*문\s*헌|인\s*용\s*문\s*헌|References?|Bibliography|Works\s+Cited)\s*[>\]〉》】]?$/i;
  const DATES = /((최초|최종)\s*)?(투고|접수|심사|수정|게재\s*확정|게재\s*승인|게재)\s*(일|일자)\s*[:：]|^(Received|Revised|Accepted)\b/i;
  const KEYS = /^(주제어|핵심어|키워드|주요어|핵심\s*용어|Key\s*-?\s*words?)\s*[:：]/i;
  const BIB = /doi\.org|^DOI\b|e?ISSN|\(\s*\d+\s*권\s*\d+\s*호\s*\)|제\s*\d+\s*권\s*제?\s*\d+\s*호|Vol\.\s*\d+|학회,\s*\d{4}\s*년/i;
  const MAIL = /[\w.+-]+@[\w-]+\.[\w.]+/;
  const AFFIL = /(대학교|대학원|연구원|연구소|교수|강사|박사|석사|Univ|Institute|Professor|Ph\.\s?D)/i;
  let refFrom = -1;
  blocks.forEach((b, i) => {
    const t = b.text.trim();
    if (refFrom < 0 && REF.test(t)) refFrom = i;
    if (refFrom >= 0 && i >= refFrom) { skip.add(i); return; }
    if (KEYS.test(t) || (DATES.test(t) && t.length < 200)) { skip.add(i); return; }
    if (t.length < 160 && (BIB.test(t) || MAIL.test(t))) { skip.add(i); return; }
    if (t.length < 200 && AFFIL.test(t) && (/^[^가-힣]*[(（]/.test(t) || /^[가-힣A-Za-z .]{2,30}\*+/.test(t))) { skip.add(i); return; }
  });
  // 앞부분의 영문 초록: "Abstract"로 시작하는 블록과 이어지는 영어 블록
  blocks.forEach((b, i) => {
    if (!/^(Abstract|ABSTRACT)\b/.test(b.text.trim())) return;
    for (let k = i; k < blocks.length; k++) {
      const t = blocks[k].text;
      const lat = (t.match(/[A-Za-z]/g) || []).length, han = (t.match(/[가-힣]/g) || []).length;
      if (k > i && han > lat * 0.3) break;
      skip.add(k);
    }
  });
  return skip;
}

const HANJA = '\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF';
const RE_HANJA_ONLY = new RegExp(`^[${HANJA}\\s·,、]+$`);
const LAT = 'A-Za-z\u00C0-\u024F';   // 프랑스어·독일어 글자(é, ü 등) 포함
const RE_HANJA_LATIN = new RegExp(`^[${HANJA}${LAT}\\s·,、.'’&\\-;]+$`);
const RE_LATIN_ONLY = new RegExp(`^[${LAT}\\s.,'’&\\-:;/]+$`);
const RE_YEAR = /(?:^|[^\d])(1[5-9]\d\d|20\d\d)[a-z]?(?!\d)/;

function isCitation(inner, prevChar) {
  const s = inner.trim();
  if (!s) return false;
  if (/^(ibid\.?|op\.? ?cit\.?|같은 (책|글|곳)|위의 (책|글))/i.test(s)) return true;
  const m = RE_YEAR.exec(s);
  if (!m) return false;
  const after = s.slice(m.index + m[0].length);
  if (/^\s*년/.test(after)) return false;                  // (2024년) 같은 날짜
  if (/^\s*[-–~]\s*\d/.test(after) && !/[A-Za-z가-힣]/.test(s)) return false; // (1997-2001)
  const before = s.slice(0, m.index + (m[0].length - m[1].length - (m[0].match(/[a-z]$/) ? 1 : 0)));
  if (/[A-Za-z가-힣]/.test(before)) return true;             // 저자명 + 연도
  if (/[:;]|p\.|pp\./.test(s)) return true;                  // (2007: 12)
  if (/^\d{4}[a-z]?$/.test(s) && /[A-Za-z가-힣]/.test(prevChar || '')) return true; // 칼롱(1998)
  return false;
}

function isGloss(inner, prevChar, f) {
  const s = inner.trim();
  if (!s) return false;
  if (f.hanja && RE_HANJA_ONLY.test(s)) return true;
  const afterHangul = /[가-힣]/.test(prevChar || '');
  if (f.gloss && afterHangul && s.length <= 80) {
    if (RE_LATIN_ONLY.test(s) && /[A-Za-z\u00C0-\u024F]{2}/.test(s)) return true;
    if (f.hanja && RE_HANJA_LATIN.test(s)) return true;
  }
  return false;
}

// 문장 하나를 [{t, skip}] 조각으로 나눈다. skip 조각은 화면에는 흐리게, 소리로는 읽지 않음.
export function markSkips(text, f, opts = {}) {
  const cut = f.math ? mathRanges(text) : [];
  if (f.symbol) for (const r of symbolRanges(text, opts.symbols)) if (!cut.some(c => r.s < c.e && r.e > c.s)) cut.push(r);
  // 풀잎: 세 낱말 이상 이어지는 영어는 읽지 않는다
  if (opts.eng) {
    const url = [...text.matchAll(/(https?:\/\/\S+|www\.\S+|doi:\s?\S+)/gi)].map(m => ({ s: m.index, e: m.index + m[0].length }));
    for (const r of englishRuns(text, opts.dict ? t => applyDict(t, opts.dict) : undefined)) {
      if (f.url && url.some(u => r.s < u.e && r.e > u.s)) continue;
      for (let k = cut.length - 1; k >= 0; k--) if (cut[k].s < r.e && cut[k].e > r.s) { r.s = Math.min(r.s, cut[k].s); r.e = Math.max(r.e, cut[k].e); cut.splice(k, 1); }
      cut.push(r);
    }
  }
  if (!cut.length) return markRest(text, f, opts);
  cut.sort((a, b) => a.s - b.s);
  const out = [];
  let at = 0;
  for (const r of cut) {
    if (r.s > at) out.push(...markRest(text.slice(at, r.s), f, opts));
    out.push({ t: text.slice(r.s, r.e), skip: true, kind: r.kind });
    at = r.e;
  }
  if (at < text.length) out.push(...markRest(text.slice(at), f, opts));
  return out;
}
function markRest(text, f, opts) {
  const out = [];
  let i = 0, buf = '';
  const push = (t, skip) => {
    if (!t) return;
    const last = out[out.length - 1];
    if (last && last.skip === skip) last.t += t; else out.push({ t, skip });
  };
  while (i < text.length) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '（') {
      const close = c === '(' ? ')' : c === '[' ? ']' : '）';
      let depth = 0, j = i;
      for (; j < text.length; j++) {
        if (text[j] === c) depth++;
        else if (text[j] === close) { depth--; if (depth === 0) break; }
      }
      if (j < text.length) {
        const inner = text.slice(i + 1, j);
        const prev = (buf || (out.length ? out[out.length - 1].t : '')).replace(/\s+$/, '').slice(-1);
        if ((f.citation && isCitation(inner, prev)) || isGloss(inner, prev, f)) {
          // "수행성 (performativity)은"처럼 괄호 앞 띄어쓰기가 있고 뒤에 조사가 붙으면 그 띄어쓰기도 함께 뺀다
          const sp = /[가-힣]/.test(text[j + 1] || '') ? (buf.match(/\s+$/) || [''])[0] : '';
          push(buf.slice(0, buf.length - sp.length), false); buf = '';
          if (sp) { push(sp + text.slice(i, j + 1), true); i = j + 1; continue; }
          push(text.slice(i, j + 1), true);
          i = j + 1;
          continue;
        }
      }
    }
    buf += c;
    i++;
  }
  push(buf, false);

  // URL·DOI, 각주 번호 처리
  const res = [];
  for (const p of out) {
    if (p.skip) { res.push(p); continue; }
    let re = [];
    if (f.url) re.push(/(https?:\/\/\S+|www\.\S+|doi:\s?\S+|\b10\.\d{4,}\/\S+)/gi);
    if (f.dash) re.push(/(?:—|―|–|--)[^—―–\n]{1,150}?(?:—|―|–|--)|(?<=\S)\s-\s[^\n]{1,150}?\s-\s(?=\S)/g);   // 대시 사이 삽입구
    if (f.noteMarks) re.push(/[⁽]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+[⁾)]?/g);            // 윗첨자 각주 번호 ²³
    if (f.noteMarks) re.push(/(?<=\S)\*+(?=\s|$)/g);                  // 별표 각주 표시 *, **
    if (f.noteMarks) re.push(/(?<=\S)\s\d{1,2}\)$/g);                   // 제목 끝에 남은 각주 번호 " 1)"
    if (f.noteMarks && opts.noteMarks) re.push(/(?<=[가-힣a-zA-Z.,)”"’])\d{1,3}(?=\s|$)/g);
    if (!re.length) { res.push(p); continue; }
    const big = new RegExp(re.map(r => r.source).join('|'), 'gi');
    let last = 0, m;
    while ((m = big.exec(p.t))) {
      if (m.index > last) res.push({ t: p.t.slice(last, m.index), skip: false });
      res.push({ t: m[0], skip: true });
      last = m.index + m[0].length;
    }
    if (last < p.t.length) res.push({ t: p.t.slice(last), skip: false });
  }
  return res;
}

const ABBR = /(?:\b(?:et al|e\.g|i\.e|cf|vs|pp?|ch|chap|vol|no|ed|eds|trans|Dr|Mr|Mrs|Ms|Prof|St|Fig|fig|Eq|eq|ibid|op\. ?cit)\.|\b[A-Z]\.)$/;

// 문단을 문장으로 나눈다(괄호 안에서는 나누지 않음).
export function splitSentences(text) {
  const res = [];
  let depth = 0, start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '[') depth++;
    else if ((c === ')' || c === ']') && depth > 0) depth--;
    else if (depth === 0 && /[.?!。]/.test(c)) {
      let j = i + 1;
      while (j < text.length && /["'”’)\]⁰¹²³⁴⁵⁶⁷⁸⁹⁽⁾]/.test(text[j])) j++;
      if (j >= text.length) break;
      if (!/\s/.test(text[j])) continue;
      const head = text.slice(start, j);
      if (/^\s*[\dIVXivx]+(\.\d+)*\.$/.test(head) || head.trim().length < 3) continue; // "1." 같은 절 번호
      if (c === '.' && (ABBR.test(head) || /\d\.$/.test(head) && /^\s*\d/.test(text.slice(j)))) continue;
      res.push(text.slice(start, j).trim());
      while (j < text.length && /\s/.test(text[j])) j++;
      start = j; i = j - 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) res.push(tail);
  return res.filter(s => s.length);
}

// 읽을 문자열을 언어 구간으로 나눈다: [{text, lang}]
export function langRuns(text, langSwitch = true) {
  const s = text.replace(/\s+/g, ' ').trim();
  if (!s) return [];
  const hangul = (s.match(/[가-힣ㄱ-ㅎ]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  if (!langSwitch) return [{ text: s, lang: hangul >= latin * 0.2 && hangul > 0 ? 'ko' : 'en' }];
  if (hangul === 0) return [{ text: s, lang: latin ? 'en' : 'ko' }];
  if (latin === 0) return [{ text: s, lang: 'ko' }];

  // 단어 단위 분류: 한글 포함 → ko, 라틴 문자만 → en, 그 외 → 앞 단어에 붙임
  const words = s.split(' ');
  const tagged = words.map(w => /[가-힣]/.test(w) ? 'ko' : /[A-Za-z]/.test(w) ? 'en' : null);
  const runs = [];
  for (let k = 0; k < words.length; k++) {
    const lang = tagged[k] || (runs.length ? runs[runs.length - 1].lang : 'ko');
    const last = runs[runs.length - 1];
    if (last && last.lang === lang) last.words.push(words[k]);
    else runs.push({ lang, words: [words[k]] });
  }
  // 영어 3단어 미만 구간은 한국어 구간에 합친다
  const merged = [];
  for (const r of runs) {
    const lang = r.lang === 'en' && r.words.length < 3 ? 'ko' : r.lang;
    const last = merged[merged.length - 1];
    if (last && last.lang === lang) last.words.push(...r.words);
    else merged.push({ lang, words: [...r.words] });
  }
  return merged.map(r => ({ text: r.words.join(' '), lang: r.lang }));
}

// 합성 단위 길이 제한(한국어 120자, 영어 300자)에 맞춰 자른다
export function chunkForSynth(text, lang) {
  const max = lang === 'ko' ? 120 : 300;
  if (text.length <= max) return [text];
  const parts = [];
  let rest = text;
  while (rest.length > max) {
    let cut = -1;
    for (const re of [/[,;:]\s/g, /(?<=[가-힣])(고|며|면서|지만|는데|으나|여|서)\s/g, /\s/g]) {
      let m; re.lastIndex = 0;
      while ((m = re.exec(rest)) && m.index + m[0].length <= max) cut = m.index + m[0].length;
      if (cut > max * 0.4) break;
    }
    if (cut <= 0) cut = max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

// 숫자·기호 위주 줄인지 (표 행, 수식 등)
export function isNumericLine(text) {
  const t = text.replace(/\s/g, '');
  if (t.length < 6) return false;
  if (/[가-힣][.?!]?$/.test(t)) return false;            // 한국어 문장 끝이면 본문
  const letters = (t.match(/[가-힣A-Za-z]/g) || []).length;
  return letters <= 6 && letters / t.length < 0.25;
}

// 블록 하나를 문장 목록으로: [{parts:[{t,skip}], runs:[{text,lang}]}]
export function prepareBlock(block, f, opts = {}) {
  const sentences = splitSentences(block.text);
  return sentences.map(s => {
    const parts = markSkips(s, f, opts);
    // 대시 삽입구를 뺀 자리는 띄어 읽는다
    let speak = '', gone = null;
    for (const p of parts) {
      if (p.kind) { gone = p.kind; continue; }   // 수식·기호: 다음 조각의 조사를 앞말에 맞춘다
      if (p.skip) { if (/^\s*(—|―|–|--|-\s)/.test(p.t)) speak += ' '; continue; }
      let t = p.t;
      if (gone) { [speak, t] = mendAround(speak, t, gone); gone = null; }
      speak += t;
    }
    speak = speak.replace(/\u2063/g, '');
    speak = speak.replace(/\s+([,.;:!?])/g, '$1').replace(/\s{2,}/g, ' ').trim();
    if (f.numeric && isNumericLine(speak)) return { parts: [{ t: s, skip: true }], runs: [] };
    if (!/[가-힣A-Za-z0-9]/.test(speak)) return { parts: parts.map(p => ({ t: p.t, skip: true })), runs: [] };
    if (opts.dict) speak = applyDict(speak, opts.dict);
    if (opts.eng) {
      speak = toKorean(speak).replace(/[“‘「『(\[《〈]\s*[”’」』)\]》〉]/g, '').replace(/\s{2,}/g, ' ').trim();
      return { parts, runs: /[가-힣A-Za-z0-9]/.test(speak) ? [{ text: speak, lang: 'ko' }] : [] };
    }
    return { parts, runs: langRuns(speak, f.langSwitch) };
  });
}


// 각주 번호: 문장 속 윗첨자(¹²) → [12], 각주 본문 "12) ..." → 12
const SUPD = '⁰¹²³⁴⁵⁶⁷⁸⁹';
export function noteRefs(text) {
  return (text.match(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+/g) || []).map(m => +[...m].map(c => SUPD.indexOf(c)).join(''));
}
export function noteNumber(text) {
  const m = /^\s*(\d{1,3})\s*[)\.]/.exec(text) || /^\s*([⁰¹²³⁴⁵⁶⁷⁸⁹]{1,3})/.exec(text);
  if (!m) return null;
  return /\d/.test(m[1]) ? +m[1] : +[...m[1]].map(c => SUPD.indexOf(c)).join('');
}
export function noteBody(text) {
  return text.replace(/^\s*(\d{1,3}\s*[)\.]|[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,3}[⁾)]?)\s*/, '');
}

// 발음 사전: [{from, to}] — 영문·숫자로 된 낱말은 낱말 단위로만 바꾼다
const esc = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function compileDict(entries) {
  return (entries || []).filter(e => e.from && e.from.trim()).map(e => {
    const from = e.from.trim();
    const wordy = /^[A-Za-z0-9]/.test(from), wordyEnd = /[A-Za-z0-9]$/.test(from);
    const re = new RegExp((wordy ? '(?<![A-Za-z0-9])' : '') + esc(from) + (wordyEnd ? '(?![A-Za-z0-9])' : ''), 'g');
    return { re, to: e.to || '' };
  });
}
export function applyDict(text, compiled) {
  for (const { re, to } of compiled) text = text.replace(re, to);
  return text.replace(/\s{2,}/g, ' ').trim();
}
export const DEFAULT_DICT = [
  { from: 'STS', to: '에스티에스' },
  { from: 'et al.', to: '외' },
  { from: 'cf.', to: '참조' },
  { from: 'Callon', to: '칼롱' },
];

// 절 제목처럼 보이는 짧은 문단(번호로 시작하고 문장으로 끝나지 않음)
export function looksLikeHeading(text) {
  const t = text.trim();
  if (t.length > 60 || /[.?!]["”’)]?$/.test(t) && /다\.$/.test(t)) return false;
  return /^([IVX]+\.|\d+(\.\d+)*\.?\)?|[가-하]\.|[①-⑳]|제\s?\d+\s?[장절])\s*\S/.test(t) || /^[<〈《【].{1,40}[>〉》】]$/.test(t);
}
