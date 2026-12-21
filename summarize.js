// 문단 요약: 앱 안 핵심 문장 뽑기(무료·오프라인) + Gemini API 요약(키가 있을 때)

// ---------- 핵심 문장 뽑기 ----------
function grams(s) {
  const t = s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ');
  const g = new Set();
  for (const w of t.split(' ')) {
    if (!w) continue;
    if (/^[a-z0-9]+$/.test(w)) { if (w.length > 2) g.add(w); continue; }
    for (let i = 0; i < w.length - 1; i++) g.add(w.slice(i, i + 2));
  }
  return g;
}
// sentences: 문장 문자열 배열 → 핵심 문장(원래 순서) 배열
export function extractive(sentences) {
  const ss = sentences.map(s => s.trim()).filter(s => s.length > 8);
  if (ss.length <= 2) return ss.slice(0, 1);
  const G = ss.map(grams);
  const score = ss.map((_, i) => {
    let sum = 0;
    for (let j = 0; j < ss.length; j++) {
      if (i === j) continue;
      let inter = 0; for (const x of G[i]) if (G[j].has(x)) inter++;
      sum += inter / (Math.log(G[i].size + 2) + Math.log(G[j].size + 2));
    }
    // 주제문(첫 문장)과 마무리 문장에 가산점
    const pos = i === 0 ? 1.25 : i === ss.length - 1 ? 1.1 : 1;
    // 너무 짧거나 너무 긴 문장은 감점
    const len = ss[i].length < 25 ? 0.7 : ss[i].length > 220 ? 0.85 : 1;
    return sum * pos * len;
  });
  const k = ss.length >= 7 ? 2 : 1;
  return score.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]).slice(0, k).map(x => x[1]).sort((a, b) => a - b).map(i => ss[i]);
}

// ---------- Gemini ----------
const API = 'https://generativelanguage.googleapis.com/v1beta';
const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function pickModel(key) {
  const r = await fetch(`${API}/models?pageSize=200`, { headers: { 'x-goog-api-key': key } });
  if (!r.ok) throw new Error(r.status === 400 || r.status === 403 ? 'API 키가 올바르지 않습니다.' : `모델 목록을 받지 못했습니다 (${r.status}).`);
  const j = await r.json();
  const ok = (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => m.name.replace(/^models\//, ''))
    .filter(n => /^gemini-/.test(n) && !/(image|tts|audio|live|embedding|thinking|exp)/.test(n));
  const rank = n => (/flash-lite/.test(n) ? 0 : /flash/.test(n) ? 1 : 5) + (/preview/.test(n) ? 0.5 : 0) + (/latest/.test(n) ? 0.2 : 0);
  // 같은 등급이면 버전이 높은 것
  const ver = n => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  ok.sort((a, b) => rank(a) - rank(b) || ver(b) - ver(a));
  if (!ok.length) throw new Error('쓸 수 있는 Gemini 모델이 없습니다.');
  return ok[0];
}

const PROMPT = `다음은 학술 문헌의 문단들이다. 각 문단을 한국어 한두 문장으로 요약하라.
- 원문에 없는 내용을 덧붙이지 말 것.
- 문단의 주장(무엇을 말하는가)을 먼저 쓰고, 필요하면 근거나 예를 짧게 덧붙일 것.
- 인용 표시(저자, 연도: 쪽)는 빼고, 핵심 개념어는 원문 표기를 살릴 것.
- 입력 순서대로, 문단 수와 같은 길이의 JSON 문자열 배열로만 답할 것.`;

// texts: 문단 문자열 배열 → 요약 문자열 배열
export async function geminiBatch(key, model, texts, signal) {
  const body = {
    contents: [{ role: 'user', parts: [{ text: PROMPT + '\n\n' + texts.map((t, i) => `[${i + 1}]\n${t}`).join('\n\n') }] }],
    generationConfig: { temperature: 0.2, responseMimeType: 'application/json', responseSchema: { type: 'ARRAY', items: { type: 'STRING' } } },
  };
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`${API}/models/${model}:generateContent`, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body),
    });
    if (r.status === 429 || r.status >= 500) {
      if (attempt >= 4) { const e = new Error(r.status === 429 ? '사용량 한도에 걸렸습니다. 잠시 뒤 이어서 만듭니다.' : `서버 오류 (${r.status})`); e.retry = true; throw e; }
      await sleep(15000 * (attempt + 1));
      continue;
    }
    if (!r.ok) {
      let msg = `요약 실패 (${r.status})`;
      try { msg = (await r.json()).error?.message || msg; } catch {}
      throw new Error(msg);
    }
    const j = await r.json();
    const txt = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
    let arr;
    try { arr = JSON.parse(txt); } catch { throw new Error('요약 응답을 읽지 못했습니다.'); }
    if (!Array.isArray(arr)) throw new Error('요약 응답 형식이 다릅니다.');
    return texts.map((_, i) => typeof arr[i] === 'string' ? arr[i].trim() : '');
  }
}
