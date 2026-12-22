// IndexedDB: 문서와 생성된 음성 보관
const DB = 'nangdok', VER = 2;
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((ok, fail) => {
    const r = indexedDB.open(DB, VER);
    r.onupgradeneeded = e => {
      const d = r.result;
      if (e.oldVersion < 1) {
        d.createObjectStore('docs', { keyPath: 'id' });
        const a = d.createObjectStore('audio', { keyPath: 'key' });
        a.createIndex('doc', 'docId');
      }
      if (e.oldVersion < 2) {
        const m = d.createObjectStore('memos', { keyPath: 'id' });
        m.createIndex('doc', 'docId');
      }
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
  return dbp;
}
const req = r => new Promise((ok, fail) => { r.onsuccess = () => ok(r.result); r.onerror = () => fail(r.error); });
async function tx(store, mode, fn) {
  const d = await db();
  const t = d.transaction(store, mode);
  const res = await fn(t.objectStore(store));
  await new Promise((ok, fail) => { t.oncomplete = ok; t.onerror = () => fail(t.error); t.onabort = () => fail(t.error); });
  return res;
}
export const putDoc = doc => tx('docs', 'readwrite', s => req(s.put(doc)));
export const getDoc = id => tx('docs', 'readonly', s => req(s.get(id)));
export const allDocs = () => tx('docs', 'readonly', s => req(s.getAll()));
export async function deleteDoc(id) {
  await tx('docs', 'readwrite', s => req(s.delete(id)));
  await clearAudio(id);
  await tx('memos', 'readwrite', async s => { for (const k of await req(s.index('doc').getAllKeys(id))) s.delete(k); });
}
export const putMemo = rec => tx('memos', 'readwrite', s => req(s.put(rec)));
export const getMemo = id => tx('memos', 'readonly', s => req(s.get(id)));
export const allMemos = () => tx('memos', 'readonly', s => req(s.getAll()));
export const deleteMemo = id => tx('memos', 'readwrite', s => req(s.delete(id)));
export const getAudio = key => tx('audio', 'readonly', s => req(s.get(key)));
export const putAudio = rec => tx('audio', 'readwrite', s => req(s.put(rec)));
export async function clearAudio(docId) {
  await tx('audio', 'readwrite', async s => {
    const keys = docId ? await req(s.index('doc').getAllKeys(docId)) : await req(s.getAllKeys());
    for (const k of keys) s.delete(k);
  });
}
export async function audioCount(docId) {
  return tx('audio', 'readonly', s => req(s.index('doc').count(docId)));
}

export async function audioKeys(docId) {
  return tx('audio', 'readonly', s => req(s.index('doc').getAllKeys(docId)));
}
// 예전 방식(WAV)으로 만든 음성 정리
export async function dropLegacyAudio() {
  const d = await db();
  return new Promise(ok => {
    const t = d.transaction('audio', 'readwrite');
    const c = t.objectStore('audio').openCursor();
    let n = 0;
    c.onsuccess = () => { const cur = c.result; if (!cur) return; if (!cur.value.dur) { cur.delete(); n++; } cur.continue(); };
    t.oncomplete = () => ok(n); t.onerror = () => ok(n);
  });
}
