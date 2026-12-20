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

    for (let step = 0; step < totalStep; step++) {
      const out = await this.s.est.run({
        noisy_latent: new T('float32', xt, [1, D, L]),
        text_emb: textEmb,
        style_ttl: style.ttl,
        latent_mask: lmaskT,
        text_mask: maskT,
        current_step: new T('float32', new Float32Array([step]), [1]),
        total_step: totT,
      });
      xt = Float32Array.from(out.denoised_latent.data);
    }
    const vocOut = await this.s.voc.run({ latent: new T('float32', xt, [1, D, L]) });
    const wav = vocOut.wav_tts.data;
    const keep = Math.min(wav.length, wavLen > 0 ? wavLen : wav.length);
    return Float32Array.from(wav.subarray ? wav.subarray(0, keep) : wav.slice(0, keep));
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
