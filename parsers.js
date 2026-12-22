// 문서 → 블록 목록 [{type:'h'|'p'|'table'|'note', text, notes:[]}]
const CDN = 'https://cdn.jsdelivr.net/npm/';
export const LIBS = {
  jszip: CDN + 'jszip@3.10.2/dist/jszip.min.js',
  docxPreview: CDN + 'docx-preview@0.4.1/dist/docx-preview.min.js',
  lame: CDN + 'lamejs@1.2.1/lame.min.js',
  pdf: CDN + 'pdfjs-dist@6.5.438/legacy/build/pdf.min.mjs',
  pdfWorker: CDN + 'pdfjs-dist@6.5.438/legacy/build/pdf.worker.min.mjs',
  pdfCmaps: CDN + 'pdfjs-dist@6.5.438/cmaps/',
  pdfFonts: CDN + 'pdfjs-dist@6.5.438/standard_fonts/',
};

export function loadScript(src) {
  return new Promise((ok, fail) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok; s.onerror = () => fail(new Error('라이브러리를 불러오지 못했습니다: ' + src));
    document.head.appendChild(s);
  });
}
export async function getZip() {
  if (!globalThis.JSZip) await loadScript(LIBS.jszip);
  return globalThis.JSZip;
}

const kids = n => Array.from(n.childNodes || []).filter(c => c.nodeType === 1);
const ln = n => n.localName || (n.nodeName || '').split(':').pop();
export const sup = n => String(n).replace(/\d/g, d => '⁰¹²³⁴⁵⁶⁷⁸⁹'[d]);
const clean = s => s.replace(/[\u00A0\u2002-\u200B]/g, ' ').replace(/\s+/g, ' ').trim();

export async function parseFile(file, parseXml) {
  const name = file.name;
  const ext = name.toLowerCase().split('.').pop();
  const buf = await file.arrayBuffer();
  let blocks;
  if (ext === 'docx') blocks = await parseDocx(buf, parseXml);
  else if (ext === 'hwpx') blocks = await parseHwpx(buf, parseXml);
  else if (ext === 'pdf') blocks = await parsePdf(buf);
  else if (ext === 'txt' || ext === 'md') blocks = parseText(new TextDecoder().decode(buf));
  else if (ext === 'hwp') throw new Error('HWP(옛 형식)는 읽을 수 없습니다. 한글에서 "다른 이름으로 저장 → HWPX"로 바꿔 주세요.');
  else throw new Error('지원하지 않는 파일 형식입니다: .' + ext);
  return { title: name.replace(/\.[^.]+$/, ''), kind: ext, blocks: blocks.filter(b => b.text) };
}

export function parseText(text) {
  return text.split(/\n\s*\n+/).map(p => ({ type: 'p', text: clean(p), notes: [] }));
}

/* ---------- DOCX ---------- */
export async function parseDocx(buf, parseXml) {
  const zip = await (await getZip()).loadAsync(buf);
  const xml = async p => { const f = zip.file(p); return f ? parseXml(await f.async('string')) : null; };
  const doc = await xml('word/document.xml');
  if (!doc) throw new Error('DOCX 본문을 찾지 못했습니다.');
  const notes = { foot: {}, end: {} };
  for (const [kind, path, tag] of [['foot', 'word/footnotes.xml', 'footnote'], ['end', 'word/endnotes.xml', 'endnote']]) {
    const d = await xml(path);
    if (!d) continue;
    for (const n of Array.from(d.getElementsByTagName('w:' + tag))) {
      const id = n.getAttribute('w:id');
      notes[kind][id] = clean(Array.from(n.getElementsByTagName('w:p')).map(p => runText(p, null)).join(' '));
    }
  }
  const body = doc.getElementsByTagName('w:body')[0];
  const out = [];
  const ctr = { n: 0 };
  for (const el of kids(body)) {
    if (ln(el) === 'p') {
      const found = [];
      const text = clean(runText(el, found, ctr));
      const noteTexts = found.filter(([k, id]) => notes[k][id]).map(([k, id, n]) => `${n}) ${notes[k][id]}`);
      out.push({ type: isDocxHeading(el) ? 'h' : 'p', text, notes: noteTexts });
    } else if (ln(el) === 'tbl') {
      out.push({ type: 'table', text: tableText(el, 'tr', 'tc', c => clean(Array.from(c.getElementsByTagName('w:p')).map(p => runText(p, null)).join(' '))), notes: [] });
    } else if (ln(el) === 'sdt') {
      for (const p of Array.from(el.getElementsByTagName('w:p'))) out.push({ type: 'p', text: clean(runText(p, null)), notes: [] });
    }
  }
  return out;
}
function runText(node, found, ctr) {
  let s = '';
  for (const c of kids(node)) {
    const n = ln(c);
    if (n === 't') s += c.textContent;
    else if (n === 'oMath') s += '\u2063' + runText(c, null) + '\u2063';   // 수식 개체: 낭독에서 통째로 뺄 수 있게 표시
    else if (n === 'num' && ln(node) === 'f') s += runText(c, null) + '/';    // 분수
    else if (n === 'tab' || n === 'br' || n === 'cr') s += ' ';
    else if (n === 'footnoteReference' || n === 'endnoteReference') {
      if (found && ctr) { ctr.n++; s += sup(ctr.n); found.push([n === 'footnoteReference' ? 'foot' : 'end', c.getAttribute('w:id'), ctr.n]); }
    } else if (n === 'del' || n === 'pPr' || n === 'rPr' || n === 'instrText' || n === 'delText') continue;
    else s += runText(c, found, ctr);
  }
  return s;
}
function isDocxHeading(p) {
  const st = p.getElementsByTagName('w:pStyle')[0];
  const v = st ? st.getAttribute('w:val') || '' : '';
  if (/heading|title|제목|subtitle/i.test(v)) return true;
  return !!p.getElementsByTagName('w:outlineLvl')[0];
}
function tableText(tbl, rowTag, cellTag, cellFn) {
  const rows = [];
  const walk = n => {
    for (const c of kids(n)) {
      if (ln(c) === rowTag) rows.push(kids(c).filter(x => ln(x) === cellTag).map(cellFn).join(' | '));
      else if (ln(c) !== 'tbl') walk(c);
    }
  };
  walk(tbl);
  return rows.join(' / ');
}

/* ---------- HWPX ---------- */
export async function parseHwpx(buf, parseXml) {
  const zip = await (await getZip()).loadAsync(buf);
  const secs = Object.keys(zip.files).filter(p => /^Contents\/section\d+\.xml$/i.test(p))
    .sort((a, b) => parseInt(a.match(/\d+/)[0]) - parseInt(b.match(/\d+/)[0]));
  if (!secs.length) throw new Error('HWPX 본문을 찾지 못했습니다.');
  const out = [];
  const ctr = { n: 0 };
  for (const path of secs) {
    const doc = parseXml(await zip.file(path).async('string'));
    const root = doc.documentElement;
    for (const p of kids(root)) if (ln(p) === 'p') hwpPara(p, out, ctr);
  }
  return out;
}
function hwpPara(p, out, ctr) {
  const st = { text: '', notes: [], after: [] };
  const walk = n => {
    for (const c of kids(n)) {
      const name = ln(c);
      if (name === 't') st.text += hwpT(c);
      else if (name === 'footNote' || name === 'endNote') {
        ctr.n++; st.text += sup(ctr.n);
        st.notes.push(`${ctr.n}) ` + clean(Array.from(c.getElementsByTagNameNS ? c.getElementsByTagNameNS('*', 'p') : []).map(x => hwpPlain(x)).join(' ')));
      } else if (name === 'tbl') {
        st.after.push({ type: 'table', text: tableText(c, 'tr', 'tc', cell => clean(hwpPlain(cell))), notes: [] });
      } else if (['secPr', 'colPr', 'linesegarray', 'pic', 'header', 'footer', 'pageNum', 'fieldBegin', 'fieldEnd'].includes(name)) continue;
      else walk(c);
    }
  };
  walk(p);
  const text = clean(st.text);
  if (text) out.push({ type: 'p', text, notes: st.notes.filter(Boolean) });
  out.push(...st.after);
}
function hwpT(t) {
  let s = '';
  for (const c of Array.from(t.childNodes)) {
    if (c.nodeType === 3) s += c.nodeValue;
    else if (c.nodeType === 1) { const n = ln(c); if (n === 'tab' || n === 'lineBreak') s += ' '; else if (n !== 'markpenEnd' && n !== 'markpenBegin') s += c.textContent; }
  }
  return s;
}
function hwpPlain(n) {
  let s = '';
  for (const c of kids(n)) {
    const name = ln(c);
    if (name === 't') s += hwpT(c);
    else if (name === 'footNote' || name === 'endNote' || name === 'linesegarray') continue;
    else { const inner = hwpPlain(c); s += inner; if (name === 'p') s += ' '; }
  }
  return s;
}

/* ---------- PDF ---------- */
let pdfjs = null;
export async function getPdfjs() {
  if (!pdfjs) {
    pdfjs = await import(LIBS.pdf);
    pdfjs.GlobalWorkerOptions.workerSrc = LIBS.pdfWorker;
  }
  return pdfjs;
}
export const pdfOpts = buf => ({ data: new Uint8Array(buf), isEvalSupported: false, cMapUrl: LIBS.pdfCmaps, cMapPacked: true, standardFontDataUrl: LIBS.pdfFonts });
export async function parsePdf(buf) {
  await getPdfjs();
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, cMapUrl: LIBS.pdfCmaps, cMapPacked: true, standardFontDataUrl: LIBS.pdfFonts }).promise;
  const pages = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    pages.push({ w: vp.width, h: vp.height, lines: pdfLines(tc.items) });
  }
  return pdfBlocks(pages);
}

// pdf.js가 주는 그리기 순서(대개 읽는 순서)를 그대로 따르며 줄을 만든다.
export function pdfLines(items, withPos = false) {
  const its = items.map(it => ({
    s: it.str || '', x: it.transform[4], y: it.transform[5],
    h: Math.abs(it.transform[3]) || it.height || 10, w: it.width || 0, eol: !!it.hasEOL,
  }));
  const lines = [];
  let L = null;
  const close = () => { if (L && L.items.some(i => i.s.trim())) lines.push(L); L = null; };
  for (const it of its) {
    const blank = !it.s.trim();
    if (!blank) {
      if (L) {
        const dy = Math.abs(it.y - L.y);
        const sameRow = dy < Math.max(L.h, it.h) * 0.55;
        const jumpBack = it.x < L.x1 - Math.max(L.h, it.h) * 2;   // 같은 높이라도 왼쪽으로 크게 돌아가면 다른 줄(단)
        const farRight = it.x > L.x1 + Math.max(L.h, it.h) * 3;   // 단 사이 간격
        if (!sameRow || jumpBack || farRight) close();
      }
      if (!L) L = { y: it.y, h: it.h, x0: it.x, x1: it.x + it.w, items: [] };
      L.items.push(it);
      L.x0 = Math.min(L.x0, it.x); L.x1 = Math.max(L.x1, it.x + it.w);
      if (it.h > L.h) { L.h = it.h; L.y = it.y; }
    } else if (L) {
      L.items.push({ ...it, space: true });
    }
    if (it.eol) close();
  }
  close();

  const SUP = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '(': '⁽', ')': '⁾' };
  for (const L of lines) {
    const real = L.items.filter(i => !i.space && i.s.trim());
    const big = real.filter(i => i.h >= L.h * 0.8);
    const base = big.length ? Math.min(...big.map(i => i.y)) : L.y;
    for (const it of real) {
      if (it.h < L.h * 0.8 && it.y > base + it.h * 0.2 && /^\s*\(?\d{1,3}\)?\s*$/.test(it.s)) {
        it.s = it.s.trim().replace(/[\d()]/g, c => SUP[c]);
        it.sup = true;
      }
    }
    let s = '', prevEnd = null, pendingSpace = false;
    for (const it of L.items) {
      if (it.space) { pendingSpace = true; continue; }
      if (!it.s) continue;
      const gap = prevEnd === null ? 0 : it.x - prevEnd;
      const needSpace = !it.sup && s && !/\s$/.test(s) && !/^\s/.test(it.s) && (pendingSpace || gap > it.h * 0.45);
      if (needSpace) s += ' ';
      s += it.s; prevEnd = it.x + it.w; pendingSpace = false;
    }
    L.text = s.replace(/\s+/g, ' ').trim();
    if (withPos) L.pos = charPos(L.items);
    L.items = null;
  }
  return lines.filter(L => L.text);
}

// 띄어쓰기를 뺀 글자마다 [글자, 왼쪽 x, 오른쪽 x]. 조각 안의 위치는 글자 폭을 어림해 나눈다
function charPos(items) {
  const out = [];
  for (const it of items) {
    if (it.space || !it.s) continue;
    const cs = [...it.s], w = cs.map(c => /[가-힣\u3400-\u9FFF]/.test(c) ? 1 : /\s/.test(c) ? 0.4 : /[.,;:'’‘·|!()\[\]il1]/.test(c) ? 0.38 : /[A-Z]/.test(c) ? 0.7 : 0.55);
    const k = it.w / w.reduce((a, b) => a + b, 0);
    let x = it.x;
    cs.forEach((c, j) => { if (!/[\s\u00A0\u2002-\u200B]/.test(c)) for (const u of c.split('')) out.push([u, x, x + w[j] * k]); x += w[j] * k; });
  }
  return out;
}

function median(a) { const b = [...a].sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : 10; }

function mode(vals, tol) {
  const bins = new Map();
  for (const v of vals) { const k = Math.round(v / tol); bins.set(k, (bins.get(k) || 0) + 1); }
  let best = null, n = -1;
  for (const [k, c] of bins) if (c > n) { n = c; best = k; }
  return best === null ? 0 : best * tol;
}
const ENDS = /[.?!다…]["”’)\]」』]?[⁰¹²³⁴⁵⁶⁷⁸⁹⁾]*$/;

const solid = t => t.replace(/[\s\u00A0\u2002-\u200B]/g, '').length;
export function pdfBlocks(pages) {
  const body = median(pages.flatMap(p => p.lines.map(l => l.h)));
  // 머리말·꼬리말: 여러 쪽에 반복되는 짧은 줄(쪽 번호만 다른 것 포함), 쪽 번호만 있는 줄
  const norm = t => t.replace(/\d+/g, '#').replace(/\s/g, '');
  const atEdge = (l, p) => l.y > p.h * 0.85 || l.y < p.h * 0.15;
  const count = {};
  for (const p of pages) for (const k of new Set(p.lines.filter(l => atEdge(l, p)).map(l => norm(l.text)))) count[k] = (count[k] || 0) + 1;
  const minRep = Math.max(2, Math.ceil(pages.length * 0.25));
  const isRunning = (l, p) => atEdge(l, p) && ((l.text.length < 80 && count[norm(l.text)] >= minRep) || /^[-–\s]*\d{1,4}[-–\s]*$/.test(l.text));

  const out = [];
  let cur = null;
  const flush = () => { if (cur) { out.push(cur); cur = null; } };
  const join = (a, b) => {
    if (/[A-Za-z]-$/.test(a)) return a.slice(0, -1) + b;
    if (/[가-힣\d]$/.test(a) && /^[가-힣]/.test(b)) {
      // 한글은 글자 단위로 줄이 바뀌므로 대개 붙이되, 조사·어미로 끝난 줄은 단어가 끝난 것으로 보고 띄운다
      if (/(는|을|를|에서|으로|에게|부터|까지|처럼|보다|에는|에도|로서|라는|하는|되는|있는|없는|적인|하고|하며|와는|과는)$/.test(a) && !/^데/.test(b)) return a + ' ' + b;
      return a + b;
    }
    return a + ' ' + b;
  };
  for (const [pi, p] of pages.entries()) {
    let lines = p.lines.filter(l => !isRunning(l, p));
    // 2단 편집이면 왼쪽 단 전체 → 오른쪽 단 순서로 다시 정렬 (단을 가로지르는 줄은 경계로 삼음)
    const mid = p.w / 2;
    const L = lines.filter(l => l.x1 < mid + 5), R = lines.filter(l => l.x0 > mid - 5);
    if (L.length > 5 && R.length > 5 && L.length + R.length > lines.length * 0.7) {
      const full = lines.filter(l => !L.includes(l) && !R.includes(l)).sort((a, b) => b.y - a.y);
      const cuts = [Infinity, ...full.map(l => l.y), -Infinity];
      const ordered = [];
      const byTop = (a, b) => b.y - a.y;
      for (let k = 0; k < cuts.length - 1; k++) {
        const band = l => l.y < cuts[k] && l.y > cuts[k + 1];
        ordered.push(...L.filter(band).sort(byTop), ...R.filter(band).sort(byTop));
        if (k < full.length) ordered.push(full[k]);
      }
      lines = ordered;
    }
    const bodyLines = lines.filter(l => Math.abs(l.h - body) < body * 0.15);
    const left = mode((bodyLines.length ? bodyLines : lines).map(l => l.x0), 2);
    const right = Math.max(...(bodyLines.length ? bodyLines : lines).map(l => l.x1), 0);

    // 각주 영역: 쪽 맨 아래에서부터 이어지는 작은 글씨 줄. 그 안에 큰 틈이 있으면 틈 아래만 각주
    const small = l => l.h < body * 0.88;
    const byY = [...lines].sort((a, b) => a.y - b.y);
    const tail = [];
    for (const l of byY) { if (!small(l)) break; tail.push(l); }
    const noteSet = new Set();
    if (tail.length) {
      const gaps = tail.slice(1).map((l, k) => l.y - tail[k].y);
      const typical = median(gaps.length ? gaps : [body]);
      let cut = tail.length;
      const MARK = /^(\*+|[⁰¹²³⁴⁵⁶⁷⁸⁹\d]{1,3}[)\.⁾]?)\s/;
      // 큰 틈(구분선) 바로 아래 줄이 각주 표시(*, 1) 등)로 시작하면 그 아래가 각주 영역. 가장 위쪽 것을 고른다
      for (let k = 0; k < gaps.length; k++) if (gaps[k] > typical * 1.8 && MARK.test(tail[k].text)) cut = k + 1;
      tail.slice(0, cut).forEach(l => noteSet.add(l));
    }

    let prev = null, note = null;
    const flushNote = () => {
      if (!note) return;
      if (cur) cur.notes.push(note.text); else out.push({ type: 'note', text: note.text, notes: [], page: pi });
      note = null;
    };
    for (const l of lines) {
      if (noteSet.has(l)) {
        const marker = /^(\*+|[⁰¹²³⁴⁵⁶⁷⁸⁹\d]{1,3}[)\.⁾]?)\s/.test(l.text);
        if (!note || marker) { flushNote(); note = { text: l.text }; }
        else note.text = join(note.text, l.text);
        continue;
      }
      const type = l.h > body * 1.15 ? 'h' : 'p';
      const ended = cur && ENDS.test(cur.text);
      let newPara = !cur || cur.type !== type;
      if (!newPara && type === 'h') newPara = !!prev && Math.abs(prev.h - l.h) > 1;
      if (!newPara && prev) {
        const gap = prev.y - l.y;
        const indented = l.x0 - prev.x0 > body * 0.6;
        const prevShort = prev.x1 < right - body * 2.5;
        newPara = gap > Math.max(prev.h, l.h) * 2.2 ||          // 빈 줄
          (indented && (ended || prevShort)) ||                  // 들여쓴 첫 줄
          (ended && prevShort);                                  // 짧게 끝난 앞 줄
      }
      if (!newPara && !prev && cur) newPara = ended && l.x0 - left > body * 0.6;   // 새 쪽 첫 줄
      if (newPara) { flush(); cur = { type, text: l.text, notes: [], page: pi }; }
      else {
        cur.text = join(cur.text, l.text);
        // 문단 중간에 쪽이 바뀐 자리(띄어쓰기를 뺀 글자 수). 인용할 때 문장이 실린 쪽을 찾는 데 쓴다
        if (pi !== (cur.breaks?.at(-1)?.page ?? cur.page)) (cur.breaks ||= []).push({ n: solid(cur.text) - solid(l.text), page: pi });
      }
      prev = l;
    }
    flushNote();
  }
  flush();
  return out.map(b => ({ ...b, text: clean(b.text), notes: b.notes.map(clean) }));
}
