// 백업: 문서·형광펜·메모·읽던 위치·요약·발음 사전을 ZIP 하나로 내보내고, 다른 기기에서 합쳐 넣는다
import { getZip } from './parsers.js';
import * as store from './store.js';

const KINDS = ['pdf', 'docx', 'hwpx', 'txt', 'md'];
const contentKey = d => (d.blocks || []).map(b => b.text).join('\n');
const lastUsed = d => d.posAt || (d.pos?.block || d.pos?.sent ? d.opened || d.added || 0 : 0);   // 열기만 하고 듣지 않은 문서는 0

export async function fileBytes() {
  return (await store.allDocs()).reduce((a, d) => a + (d.file?.size || 0), 0);
}

export async function makeBackup({ withFiles, dict, version }) {
  const zip = new (await getZip())();
  const docs = [], memos = [];
  for (const d of await store.allDocs()) {
    const { file, ...rest } = d;
    if (file && withFiles) {
      rest.fileMeta = { name: file.name || d.title, type: file.type || '' };
      zip.file(`files/${docs.length}`, file, { compression: 'STORE' });
    }
    docs.push(rest);
  }
  for (const m of await store.allMemos()) {
    const { blob, ...rest } = m;
    if (!blob) continue;
    zip.file(`memos/${memos.length}`, blob, { compression: 'STORE' });
    memos.push({ ...rest, type: blob.type });
  }
  zip.file('backup.json', JSON.stringify({ app: 'nangdok', format: 1, version, date: Date.now(), docs, memos, dict }));
  return { blob: await zip.generateAsync({ type: 'blob', mimeType: 'application/zip', compression: 'DEFLATE' }), count: docs.length };
}

// 같은 문장에 양쪽 표시가 있으면 합친다. 서로 다른 메모는 둘 다 남긴다
function mergeMarks(a = {}, b = {}) {
  const out = { ...a };
  for (const [k, m] of Object.entries(b)) {
    const o = out[k];
    if (!o) { out[k] = m; continue; }
    const x = o.memo || '', y = m.memo || '';
    out[k] = { ...o, hl: !!(o.hl || m.hl), color: o.hl ? o.color : m.color, memo: x.includes(y) ? x : y.includes(x) ? y : `${x}\n\n${y}`, voices: [...new Set([...(o.voices || []), ...(m.voices || [])])] };
  }
  return out;
}

export async function readBackup(file) {
  let zip, data;
  try { zip = await (await getZip()).loadAsync(file); data = JSON.parse(await zip.file('backup.json').async('string')); }
  catch { throw new Error('낭독 백업 파일이 아닙니다.'); }
  if (data.app !== 'nangdok' || !Array.isArray(data.docs)) throw new Error('낭독 백업 파일이 아닙니다.');
  if (data.format > 1) throw new Error('더 새로운 버전에서 만든 백업입니다. 앱을 먼저 업데이트해 주세요.');

  const local = await store.allDocs();
  const byId = new Map(local.map(d => [d.id, d]));
  const byText = new Map(local.map(d => [contentKey(d), d]));
  const idMap = new Map();
  let added = 0, merged = 0;
  for (let k = 0; k < data.docs.length; k++) {
    const { fileMeta, ...d } = data.docs[k];
    if (typeof d.id !== 'string' || !Array.isArray(d.blocks) || !d.blocks.every(b => b && typeof b.text === 'string')) continue;
    d.title = String(d.title || '제목 없음');
    d.kind = KINDS.includes(d.kind) ? d.kind : 'txt';
    d.marks = d.marks || {};
    const z = fileMeta && zip.file(`files/${k}`);
    const orig = z ? new File([await z.async('blob')], String(fileMeta.name), { type: String(fileMeta.type) }) : null;
    // 같은 문서: 번호가 같거나, 두 기기에서 따로 연 같은 글
    const same = byText.get(contentKey(d));
    if (same) {
      const newer = lastUsed(d) > lastUsed(same) ? d : same;
      const out = { ...same, pos: newer.pos, posAt: newer.posAt, opened: Math.max(d.opened || 0, same.opened || 0),
        marks: mergeMarks(same.marks, d.marks), cite: same.cite || d.cite, sums: { ...(d.sums || {}), ...(same.sums || {}) } };
      if (!out.file && orig) out.file = orig;
      await store.putDoc(out);
      idMap.set(d.id, same.id); merged++;
    } else {
      const oldId = d.id;
      if (byId.has(d.id)) d.id += '-' + Math.random().toString(36).slice(2, 7);
      if (orig) d.file = orig;
      await store.putDoc(d);
      byId.set(d.id, d); byText.set(contentKey(d), d);
      idMap.set(oldId, d.id); added++;
    }
  }
  const memos = Array.isArray(data.memos) ? data.memos : [];
  for (let k = 0; k < memos.length; k++) {
    const { type, ...m } = memos[k];
    const z = zip.file(`memos/${k}`), docId = idMap.get(m.docId);
    if (z && docId && typeof m.id === 'string') await store.putMemo({ ...m, docId, blob: new Blob([await z.async('arraybuffer')], { type: String(type || '') }) });
  }
  return { added, merged, dict: Array.isArray(data.dict) ? data.dict.filter(e => e && typeof e.from === 'string' && typeof e.to === 'string') : [] };
}
