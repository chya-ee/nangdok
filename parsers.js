// 문서 → 블록 목록 [{type:'h'|'p'|'table'|'note', text, notes:[]}]
const CDN = 'https://cdn.jsdelivr.net/npm/';
export const LIBS = {
  jszip: CDN + 'jszip@3.10.2/dist/jszip.min.js',
  pdf: CDN + 'pdfjs-dist@6.5.438/legacy/build/pdf.min.mjs',
  pdfWorker: CDN + 'pdfjs-dist@6.5.438/legacy/build/pdf.worker.min.mjs',
  pdfCmaps: CDN + 'pdfjs-dist@6.5.438/cmaps/',
  pdfFonts: CDN + 'pdfjs-dist@6.5.438/standard_fonts/',
};

function loadScript(src) {
  return new Promise((ok, fail) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok; s.onerror = () => fail(new Error('라이브러리를 불러오지 못했습니다: ' + src));
    document.head.appendChild(s);
  });
}
async function getZip() {
  if (!globalThis.JSZip) await loadScript(LIBS.jszip);
  return globalThis.JSZip;
}

const kids = n => Array.from(n.childNodes || []).filter(c => c.nodeType === 1);
const ln = n => n.localName || (n.nodeName || '').split(':').pop();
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
  for (const el of kids(body)) {
    if (ln(el) === 'p') {
      const found = [];
      const text = clean(runText(el, found));
      const noteTexts = found.map(([k, id]) => notes[k][id]).filter(Boolean);
      out.push({ type: isDocxHeading(el) ? 'h' : 'p', text, notes: noteTexts });
    } else if (ln(el) === 'tbl') {
      out.push({ type: 'table', text: tableText(el, 'tr', 'tc', c => clean(Array.from(c.getElementsByTagName('w:p')).map(p => runText(p, null)).join(' '))), notes: [] });
    } else if (ln(el) === 'sdt') {
      for (const p of Array.from(el.getElementsByTagName('w:p'))) out.push({ type: 'p', text: clean(runText(p, null)), notes: [] });
    }
  }
  return out;
}
function runText(node, found) {
  let s = '';
  for (const c of kids(node)) {
    const n = ln(c);
    if (n === 't') s += c.textContent;
    else if (n === 'tab' || n === 'br' || n === 'cr') s += ' ';
    else if (n === 'footnoteReference' || n === 'endnoteReference') {
      if (found) found.push([n === 'footnoteReference' ? 'foot' : 'end', c.getAttribute('w:id')]);
    } else if (n === 'del' || n === 'pPr' || n === 'rPr' || n === 'instrText' || n === 'delText') continue;
    else s += runText(c, found);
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
  for (const path of secs) {
    const doc = parseXml(await zip.file(path).async('string'));
    const root = doc.documentElement;
    for (const p of kids(root)) if (ln(p) === 'p') hwpPara(p, out);
  }
  return out;
}
function hwpPara(p, out) {
  const st = { text: '', notes: [], after: [] };
  const walk = n => {
    for (const c of kids(n)) {
      const name = ln(c);
      if (name === 't') st.text += hwpT(c);
      else if (name === 'footNote' || name === 'endNote') {
        st.notes.push(clean(Array.from(c.getElementsByTagNameNS ? c.getElementsByTagNameNS('*', 'p') : []).map(x => hwpPlain(x)).join(' ')));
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
export async function parsePdf(buf) {
  if (!pdfjs) {
    pdfjs = await import(LIBS.pdf);
    pdfjs.GlobalWorkerOptions.workerSrc = LIBS.pdfWorker;
  }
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

export function pdfLines(items) {
  const its = items.filter(it => it.str && it.str.trim()).map(it => ({
    s: it.str, x: it.transform[4], y: it.transform[5],
    h: Math.abs(it.transform[3]) || it.height || 10, w: it.width,
  }));
  its.sort((a, b) => b.y - a.y || a.x - b.x);
  const lines = [];
  for (const it of its) {
    // 같은 줄이면서 x 범위가 겹치지 않는 줄을 찾는다(2단 편집 대비)
    let line = null;
    for (let k = lines.length - 1; k >= 0 && k >= lines.length - 6; k--) {
      const L = lines[k];
      if (Math.abs(L.y - it.y) < Math.max(L.h, it.h) * 0.5 && it.x >= L.x1 - 2 && it.x - L.x1 < L.h * 3) { line = L; break; }
    }
    if (!line) { lines.push({ y: it.y, h: it.h, x0: it.x, x1: it.x + it.w, items: [it] }); continue; }
    line.items.push(it);
    line.x1 = Math.max(line.x1, it.x + it.w);
    line.h = Math.max(line.h, it.h);
  }
  for (const L of lines) {
    L.items.sort((a, b) => a.x - b.x);
    let s = '', prevEnd = null;
    for (const it of L.items) {
      if (prevEnd !== null && it.x - prevEnd > it.h * 0.18 && !/\s$/.test(s) && !/^\s/.test(it.s)) s += ' ';
      s += it.s; prevEnd = it.x + it.w;
    }
    L.text = s.replace(/\s+/g, ' ').trim();
  }
  return lines.filter(L => L.text);
}

function median(a) { const b = [...a].sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : 10; }

export function pdfBlocks(pages) {
  const body = median(pages.flatMap(p => p.lines.map(l => l.h)));
  // 머리말·꼬리말: 위아래 끝에서 여러 쪽에 반복되는 줄
  const norm = t => t.replace(/\d+/g, '#').replace(/\s/g, '');
  const edge = {};
  for (const p of pages) for (const l of p.lines) {
    if (l.y > p.h * 0.92 || l.y < p.h * 0.08) edge[norm(l.text)] = (edge[norm(l.text)] || 0) + 1;
  }
  const minRep = Math.max(2, Math.ceil(pages.length * 0.3));
  const out = [];
  let cur = null;
  const flush = () => { if (cur) { out.push(cur); cur = null; } };
  for (const p of pages) {
    const mid = p.w / 2;
    let lines = p.lines.filter(l => {
      const atEdge = l.y > p.h * 0.92 || l.y < p.h * 0.08;
      if (atEdge && (/^[-–\s\d]+$/.test(l.text) || edge[norm(l.text)] >= minRep)) return false;
      return true;
    });
    const isNote = l => l.h < body * 0.86 && l.y < p.h * 0.35;   // 쪽 아래 작은 글씨 = 각주
    const noteLines = lines.filter(isNote);
    lines = lines.filter(l => !isNote(l));
    // 2단 편집이면 왼쪽 단 다음 오른쪽 단 순서로
    const left = lines.filter(l => l.x1 < mid + 5), right = lines.filter(l => l.x0 > mid - 5);
    if (left.length > 5 && right.length > 5 && left.length + right.length > lines.length * 0.7) {
      const full = lines.filter(l => !left.includes(l) && !right.includes(l));
      const ordered = [];
      const cuts = [Infinity, ...full.map(l => l.y), -Infinity];
      for (let k = 0; k < cuts.length - 1; k++) {
        const inBand = l => l.y < cuts[k] && l.y > cuts[k + 1];
        ordered.push(...left.filter(inBand), ...right.filter(inBand));
        if (k < full.length) ordered.push(full[k]);
      }
      lines = ordered;
    }
    lines = lines.concat(noteLines);
    const rightEdge = l => Math.max(...lines.filter(m => Math.abs(m.x0 - l.x0) < body * 3).map(m => m.x1));
    let prev = null;
    for (const l of lines) {
      const type = isNote(l) ? 'note' : (l.h > body * 1.25 ? 'h' : 'p');
      const gap = prev ? prev.y - l.y : 0;
      const ended = cur && /[.?!다]["”’)]?$/.test(cur.text);
      const newPara = !cur || cur.type !== type || type === 'h' && prev && Math.abs(prev.h - l.h) > 1 ||
        (prev && (gap > Math.max(prev.h, l.h) * 1.9 || (gap < -l.h && ended))) ||
        (prev && ended && l.x0 - prev.x0 > body * 1.2) ||
        (prev && ended && prev.x1 < rightEdge(prev) - body * 2) ||
        (type === 'note' && /^\d{1,3}[)\.]?\s/.test(l.text));
      if (newPara) { flush(); cur = { type, text: l.text, notes: [] }; }
      else cur.text = /[A-Za-z]-$/.test(cur.text) ? cur.text.slice(0, -1) + l.text : cur.text + ' ' + l.text;
      prev = l;
    }
    // 쪽이 바뀌어도 문장이 이어지면 문단을 이어 붙인다
    if (cur && cur.type === 'p' && !/[.?!다]["”’)]?$/.test(cur.text)) continue;
    flush();
  }
  flush();
  return out.map(b => ({ ...b, text: clean(b.text) }));
}
