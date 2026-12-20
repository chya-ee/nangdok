// Supertonic 3 추론 엔진 (브라우저 워커와 Node 테스트에서 함께 사용)
// 원본 예제(supertone-inc/supertonic web/helper.js, MIT)의 절차를 typed array로 다시 작성함.

export const LANGS = ['en', 'ko', 'ja', 'na'];

export function preprocess(text, lang) {
  text = text.normalize('NFKD');
  text = text.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]+/gu, '');
  const rep = {
    '–': '-', '‑': '-', '—': '-', '_': ' ', '\u201C': '"', '\u201D': '"',
    '\u2018': "'", '\u2019': "'", '´': "'", '`': "'", '[': ' ', ']': ' ',
    '|': ' ', '/': ' ', '#': ' ', '→': ' ', '←': ' ',
  };
  for (const [k, v] of Object.entries(rep)) text = text.split(k).join(v);
  text = text.replace(/[♥☆♡©\\]/g, '');
  const expr = { '@': ' at ', 'e.g.,': 'for example, ', 'i.e.,': 'that is, ' };
  for (const [k, v] of Object.entries(expr)) text = text.split(k).join(v);
  text = text.replace(/ ([,.!?;:'])/g, '$1');
  text = text.replace(/"{2,}/g, '"').replace(/'{2,}/g, "'");
  text = text.replace(/\s+/g, ' ').trim();
  if (!/[.!?;:,'"')\]}…。」』】〉》›»]$/.test(text)) text += '.';
  return `<${lang}>${text}</${lang}>`;
}

function randn() {
  const u1 = Math.max(1e-4, Math.random());
  const u2 = Math.random();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

export class Supertonic {
  // sessions: {dp, enc, est, voc} / indexer: 코드포인트 → id 표 / styles: {이름: {ttl, ttlDims, dp, dpDims}}
  constructor(ort, sessions, cfg, indexer, styles) {
    this.ort = ort;
    this.s = sessions;
    this.cfg = cfg;
    this.indexer = indexer;
    this.styles = styles;
    this.sampleRate = cfg.ae.sample_rate;
  }

  styleTensors(name) {
    const st = this.styles[name] || Object.values(this.styles)[0];
    const T = this.ort.Tensor;
    return {
      ttl: new T('float32', st.ttl, st.ttlDims),
      dp: new T('float32', st.dp, st.dpDims),
    };
  }

  // 한 덩어리(문장 몇 개, 한국어 기준 약 120자 이하)를 합성해 Float32Array 파형을 돌려준다.
  async synth(text, lang, voice, totalStep = 8, speed = 1.05) {
    const T = this.ort.Tensor;
    const p = preprocess(text, lang);
    const n = p.length;
    const ids = new BigInt64Array(n);
    for (let j = 0; j < n; j++) {
      const cp = p.codePointAt(j);
      const v = cp < this.indexer.length ? this.indexer[cp] : -1;
      ids[j] = BigInt(v);
    }
    const idsT = new T('int64', ids, [1, n]);
    const maskT = new T('float32', new Float32Array(n).fill(1), [1, 1, n]);
    const style = this.styleTensors(voice);

    const dpOut = await this.s.dp.run({ text_ids: idsT, style_dp: style.dp, text_mask: maskT });
    const dur = dpOut.duration.data[0] / speed;

    const encOut = await this.s.enc.run({ text_ids: idsT, style_ttl: style.ttl, text_mask: maskT });
    const textEmb = encOut.text_emb;

    const chunk = this.cfg.ae.base_chunk_size * this.cfg.ttl.chunk_compress_factor;
    const D = this.cfg.ttl.latent_dim * this.cfg.ttl.chunk_compress_factor;
    const wavLen = Math.floor(dur * this.sampleRate);
    const L = Math.max(1, Math.ceil(wavLen / chunk));
    let xt = new Float32Array(D * L);
    for (let i = 0; i < xt.length; i++) xt[i] = randn();
    const lmaskT = new T('float32', new Float32Array(L).fill(1), [1, 1, L]);
    const totT = new T('float32', new Float32Array([totalStep]), [1]);
    const wav = await this.denoise(xt, [1, D, L], textEmb, style.ttl, lmaskT, maskT, totT, totalStep, 1);
    const keep = Math.min(wav.length, wavLen > 0 ? wavLen : wav.length);
    return Float32Array.from(wav.subarray ? wav.subarray(0, keep) : wav.slice(0, keep));
  }

  // 잡음 제거 반복 + 보코더. 중간 결과는 텐서 그대로 넘겨서(WebGPU면 그래픽 메모리에 둔 채) 복사를 줄인다.
  async denoise(xt, dims, textEmb, ttl, lmaskT, maskT, totT, totalStep, B) {
    const T = this.ort.Tensor;
    let xtT = new T('float32', xt, dims);
    for (let step = 0; step < totalStep; step++) {
      const out = await this.s.est.run({
        noisy_latent: xtT, text_emb: textEmb, style_ttl: ttl, latent_mask: lmaskT, text_mask: maskT,
        current_step: new T('float32', new Float32Array(B).fill(step), [B]), total_step: totT,
      });
      if (xtT.location === 'gpu-buffer') xtT.dispose();
      xtT = out.denoised_latent;
    }
    const vo = await this.s.voc.run({ latent: xtT });
    if (xtT.location === 'gpu-buffer') xtT.dispose();
    const w = vo.wav_tts;
    return w.location === 'gpu-buffer' ? await w.getData(true) : w.data;
  }

  // 여러 덩어리를 한 번에 합성(배치). 그래픽 칩을 더 꽉 채워 쓰므로 하나씩보다 빠르다.
  // items: [{text, lang}] → Float32Array[]
  async synthBatch(items, voice, totalStep = 8, speed = 1.0) {
    if (items.length === 1) return [await this.synth(items[0].text, items[0].lang, voice, totalStep, speed)];
    const T = this.ort.Tensor;
    const B = items.length;
    const texts = items.map(it => preprocess(it.text, it.lang));
    const N = Math.max(...texts.map(t => t.length));
    const ids = new BigInt64Array(B * N);
    const tmask = new Float32Array(B * N);
    texts.forEach((p, b) => {
      for (let j = 0; j < p.length; j++) {
        const cp = p.codePointAt(j);
        ids[b * N + j] = BigInt(cp < this.indexer.length ? this.indexer[cp] : -1);
        tmask[b * N + j] = 1;
      }
    });
    const idsT = new T('int64', ids, [B, N]);
    const maskT = new T('float32', tmask, [B, 1, N]);
    const st = this.styles[voice] || Object.values(this.styles)[0];
    const rep = (arr, n) => { const o = new Float32Array(arr.length * n); for (let k = 0; k < n; k++) o.set(arr, k * arr.length); return o; };
    const ttl = new T('float32', rep(st.ttl, B), [B, st.ttlDims[1], st.ttlDims[2]]);
    const dp = new T('float32', rep(st.dp, B), [B, st.dpDims[1], st.dpDims[2]]);

    const dur = Array.from((await this.s.dp.run({ text_ids: idsT, style_dp: dp, text_mask: maskT })).duration.data).map(d => d / speed);
    const textEmb = (await this.s.enc.run({ text_ids: idsT, style_ttl: ttl, text_mask: maskT })).text_emb;

    const chunk = this.cfg.ae.base_chunk_size * this.cfg.ttl.chunk_compress_factor;
    const D = this.cfg.ttl.latent_dim * this.cfg.ttl.chunk_compress_factor;
    const wavLens = dur.map(d => Math.floor(d * this.sampleRate));
    const lats = wavLens.map(w => Math.max(1, Math.ceil(w / chunk)));
    const L = Math.max(...lats);
    const lmask = new Float32Array(B * L);
    lats.forEach((n, b) => lmask.fill(1, b * L, b * L + n));
    let xt = new Float32Array(B * D * L);
    for (let b = 0; b < B; b++) for (let d = 0; d < D; d++) for (let l = 0; l < lats[b]; l++) xt[(b * D + d) * L + l] = randn();
    const lmaskT = new T('float32', lmask, [B, 1, L]);
    const totT = new T('float32', new Float32Array(B).fill(totalStep), [B]);
    const wav = await this.denoise(xt, [B, D, L], textEmb, ttl, lmaskT, maskT, totT, totalStep, B);
    const per = wav.length / B;
    return wavLens.map((w, b) => Float32Array.from(wav.subarray ? wav.subarray(b * per, b * per + Math.min(w, per)) : wav.slice(b * per, b * per + Math.min(w, per))));
  }
}

export function styleFromJson(j) {
  return {
    ttl: Float32Array.from(j.style_ttl.data.flat(Infinity)),
    ttlDims: j.style_ttl.dims,
    dp: Float32Array.from(j.style_dp.data.flat(Infinity)),
    dpDims: j.style_dp.dims,
  };
}

export function encodeWav(samples, sampleRate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  let o = 44;
  for (let i = 0; i < samples.length; i++, o += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buf;
}
