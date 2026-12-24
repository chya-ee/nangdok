// 영어 발음 기호(ARPAbet)·철자 → 한글. data/eng-ko.txt를 만들 때와, 사전에 없는 낱말을 어림할 때 쓴다.
const CHO = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ', JUNG = 'ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ', JONG = ['', ...'ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ'];
const syl = ([c, v, t]) => String.fromCharCode(0xAC00 + CHO.indexOf(c) * 588 + JUNG.indexOf(v) * 28 + JONG.indexOf(t));
const V = { AA: 'ㅏ', AE: 'ㅐ', AH: 'ㅓ', AO: 'ㅗ', EH: 'ㅔ', ER: 'ㅓ', IH: 'ㅣ', IY: 'ㅣ', UH: 'ㅜ', UW: 'ㅜ', AW: 'ㅏㅜ', AY: 'ㅏㅣ', EY: 'ㅔㅣ', OW: 'ㅗ', OY: 'ㅗㅣ' };
const C = { B: 'ㅂ', CH: 'ㅊ', D: 'ㄷ', DH: 'ㄷ', F: 'ㅍ', G: 'ㄱ', HH: 'ㅎ', JH: 'ㅈ', K: 'ㅋ', L: 'ㄹ', M: 'ㅁ', N: 'ㄴ', P: 'ㅍ', R: 'ㄹ', S: 'ㅅ', SH: 'ㅅ', T: 'ㅌ', TH: 'ㅅ', V: 'ㅂ', Z: 'ㅈ', ZH: 'ㅈ' };
const Y = { ㅏ: 'ㅑ', ㅐ: 'ㅒ', ㅓ: 'ㅕ', ㅔ: 'ㅖ', ㅗ: 'ㅛ', ㅜ: 'ㅠ', ㅣ: 'ㅣ' }, W = { ㅏ: 'ㅘ', ㅐ: 'ㅙ', ㅓ: 'ㅝ', ㅔ: 'ㅞ', ㅣ: 'ㅟ', ㅗ: 'ㅝ', ㅜ: 'ㅜ' };
const isV = p => p && /\d$/.test(p);

export function phonesToHangul(ph, word = '') {
  const vs = ph.filter(isV);
  const groups = word.replace(/(?<=[^aeiouy])es?$/, m => m === 'es' ? 's' : '').match(/[aeiouy]+/g) || [];
  const al = groups.length === vs.length ? groups : null;
  const out = [];
  let on = 'ㅇ', glide = '', k = 0;
  const tail = t => { const l = out[out.length - 1]; if (l && !l[2]) l[2] = t; else out.push([t === 'ㅇ' ? 'ㅇ' : t, 'ㅡ', '']); };
  for (let i = 0; i < ph.length; i++) {
    const p = ph[i], nx = ph[i + 1], pv = ph[i - 1];
    if (isV(p)) {
      const b = p.slice(0, -1), weak = p.endsWith('0'), g = al ? al[k] : '', L = g[0] || '', last = k === vs.length - 1;
      let v = V[b];
      if (b === 'AA' && L === 'o') v = 'ㅗ';
      if (b === 'AH' && weak) {
        const soft = /^(SH|CH|JH|ZH)$/.test(pv || '');
        if (pv === 'Z' && nx === 'M' && /sms?$/.test(word || 'sm') && last) v = 'ㅡ';   // -ism 이즘
        else if (glide === 'Y') v = L === 'u' ? 'ㅜ' : 'ㅓ';
        else if (last && nx === 'L' && /le[sd]?$/.test(word)) v = 'ㅡ';
        else if (soft || g.length > 1 && L !== 'a') v = nx === 'JH' ? 'ㅣ' : 'ㅓ';
        else if (nx === 'JH') v = 'ㅣ';
        else if (L === 'o') v = last && nx === 'N' && /^[SZDT]$/.test(pv || '') ? 'ㅡ' : 'ㅗ';
        else if (L === 'e') v = nx === 'N' ? 'ㅓ' : 'ㅔ';
        else if (L === 'i' || L === 'y') v = 'ㅣ';
        else if (last && !nx) v = 'ㅏ';
      }
      k++;
      let vv = [...v];
      if (glide === 'Y' || glide === 'SH') vv[0] = Y[vv[0]] || vv[0];
      if (glide === 'W') vv[0] = W[vv[0]] || vv[0];
      if (b === 'AW' && nx === 'ER0') { out.push([on, 'ㅏ', '']); out.push(['ㅇ', 'ㅝ', '']); i++; k++; on = 'ㅇ'; glide = ''; continue; }   // power 파워
      out.push([on, vv[0], '']);
      for (const x of vv.slice(1)) out.push(['ㅇ', x, '']);
      on = b === 'ER' && isV(nx) ? 'ㄹ' : 'ㅇ'; glide = '';   // camera 캐머라
      if (nx === 'R' && /^(EH|IH|IY|UH|AE)$/.test(b) && !isV(ph[i + 2])) out.push(['ㅇ', 'ㅓ', '']);   // care 케어
      if (nx === 'R' && b === 'AO' && i === ph.length - 2) out.push(['ㅇ', 'ㅓ', '']);   // store 스토어
      continue;
    }
    const vowelNext = isV(nx) || nx === 'Y' || (nx === 'W' && /^(K|G|HH)$/.test(p));
    if (p === 'Y' || p === 'W') { glide = p; continue; }
    if (p === 'R' && !vowelNext) continue;
    if (p === 'NG') { tail('ㅇ'); if (isV(nx)) on = 'ㅇ'; continue; }
    if ((p === 'M' || p === 'N') && !vowelNext) { tail(C[p]); continue; }
    if (p === 'L') { const l = out[out.length - 1]; if (l && !l[2]) l[2] = 'ㄹ'; if (vowelNext) on = 'ㄹ'; continue; }
    if (vowelNext) { on = C[p]; if (p === 'SH') glide = 'SH'; continue; }
    if (p === 'T' && nx === 'S' && !isV(ph[i + 2])) { out.push(['ㅊ', 'ㅡ', '']); i++; continue; }     // markets 마케츠
    if (p === 'D' && nx === 'Z' && !isV(ph[i + 2])) { out.push(['ㅈ', 'ㅡ', '']); i++; continue; }
    const short = isV(pv) && /^(AE|AH|EH|IH|UH|AA|AO)/.test(pv) && !(pv.startsWith('AO') && !nx && p !== 'K');
    const l = out[out.length - 1];
    if (/^[PTK]$/.test(p) && short && l && !l[2] && !/^(L|R|M|N|W|Y)$/.test(nx || '')) l[2] = { P: 'ㅂ', T: 'ㅅ', K: 'ㄱ' }[p];
    else if (/^(CH|JH|ZH|SH)$/.test(p)) out.push([C[p], p === 'SH' && nx ? 'ㅠ' : 'ㅣ', '']);
    else out.push([C[p], 'ㅡ', '']);
  }
  return out.map(syl).join('');
}

const RULES = [['ization', 'AY1 Z EY1 SH AH1 N'], ['isation', 'AY1 Z EY1 SH AH1 N'], ['fication', 'F IH1 K EY1 SH AH1 N'], ['ation', 'EY1 SH AH1 N'], ['ality', 'AE1 L IH1 T IY1'], ['tion', 'SH AH1 N'], ['sion', 'ZH AH1 N'], ['ology', 'AA1 L AA1 JH IY1'], ['eaux', 'OW1'], ['eau', 'OW1'], ['ault', 'OW1'], ['ity', 'IH1 T IY1'], ['ism', 'IH1 Z AH0 M'], ['ize', 'AY1 Z'], ['sch', 'SH'], ['tch', 'CH'], ['ch', 'CH'], ['sh', 'SH'], ['ph', 'F'], ['th', 'TH'], ['ck', 'K'], ['qu', 'K W'], ['ng', 'NG'], ['ou', 'UW1'], ['oo', 'UW1'], ['ee', 'IY1'], ['ea', 'IY1'], ['ie', 'IY1'], ['ei', 'AY1'], ['ai', 'EY1'], ['ay', 'EY1'], ['au', 'AW1'], ['eu', 'OY1'], ['oi', 'OY1'], ['x', 'K S'], ['ce', 'S EH1'], ['ci', 'S IH1'], ['cy', 'S IH1']];
const ONE = { a: 'AA1', e: 'EH1', i: 'IH1', o: 'AO1', u: 'UW1', b: 'B', c: 'K', d: 'D', f: 'F', g: 'G', h: 'HH', j: 'JH', k: 'K', l: 'L', m: 'M', n: 'N', p: 'P', q: 'K', r: 'R', s: 'S', t: 'T', v: 'V', w: 'W', z: 'Z' };
export function spellToHangul(word) {
  const s = word.toLowerCase().replace(/[^a-z]/g, '').replace(/(?<=[^aeiouy]{1}[a-z]*)(?<=[^aeiouy])e$/, '');
  const ph = [];
  for (let i = 0; i < s.length;) {
    const r = RULES.find(([k]) => s.startsWith(k, i));
    if (r) { ph.push(...r[1].split(' ')); i += r[0].length; continue; }
    const c = s[i];
    if (c === 'y') ph.push(/[aeiou]/.test(s[i + 1] || '') && i === 0 ? 'Y' : 'IH1');
    else if (c === 'w' && !/[aeiou]/.test(s[i + 1] || '')) ph.push('UW1');
    else if (c === 'h' && !/[aeiouy]/.test(s[i + 1] || '')) { /* 소리 없음 */ }
    else if (!(i && c === s[i - 1] && !/[aeiou]/.test(c))) ph.push(ONE[c]);
    i++;
  }
  return phonesToHangul(ph) || word;
}
