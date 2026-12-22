// 수식과 용어 기호(가변자본 v) 찾기. 결과는 [{ s, e, kind: 'math'|'sym' }] — 문장 안 글자 위치

const GREEK = '\\u0391-\\u03C9\\u03D1\\u03D5\\u03D6\\u03F5\\u2206\\u2207';
const MATHL = '\\u{1D400}-\\u{1D7FF}\\u210E\\u2113\\u211D\\u2115\\u2124';   // 수학용 글자(𝑣 등)
const LET = `A-Za-z${GREEK}${MATHL}`;
const DEC = "(?:['′″‴*₀-₉ₐ-ₜ⁰¹²³⁴⁵⁶⁷⁸⁹ⁿⁱ⁺⁻0-9]|[_^](?:\\{[^{}]*\\}|[A-Za-z0-9]+))";
const VAR = `(?<![A-Za-z])[${LET}]{1,4}${DEC}{0,5}(?![A-Za-z])`;
const NUM = '(?:\\d[\\d,]*(?:\\.\\d+)?|\\.\\d+)%?';
const GROUP = '[(\\[{][^()\\[\\]{}가-힣]{1,60}[)\\]}]';
const PRE = '[-−√∑∏∫∂¬]*\\s?(?:(?:log|ln|exp|sin|cos|tan|max|min|lim)\\s?)?';
const OPERAND = `${PRE}(?:${NUM}|${VAR}|${GROUP})(?:${VAR}|${GROUP}|${DEC})*`;
const REL = '(?:[=≠≈≡≤≥<>∝→⇒↔∈∉⊂⊆≪≫]|:=)';
const OP = `(?:${REL}|\\.{3}|[-+−–—×·⋅*/÷±∓…∪∩|])`;
const RE_EXPR = new RegExp(`${OPERAND}(?:\\s{0,2}${OP}\\s{0,2}${OPERAND})+`, 'gu');
const RE_REL = new RegExp(REL, 'u');
const RE_URL = /(https?:\/\/\S+|www\.\S+|doi:\s?\S+|\b10\.\d{4,}\/\S+)/gi;
const RE_TEX = /\$\$[^$]{1,400}\$\$|\\\([^]{1,300}?\\\)|\\\[[^]{1,400}?\\\]|\$(?=[^$\n가-힣]*[\\^_=+]|[A-Za-z]\$)[^$\n가-힣]{1,200}\$/g;
const NOT_MATH = /^(a\/b|n\/a|w\/o|c\/o|b\/c|w\/e|i\/o|s\/he|t\/f|y\/n)$/i;

function isExpr(t) {
  if (NOT_MATH.test(t.trim())) return false;
  const words = t.match(new RegExp(`[${LET}]+`, 'gu')) || [];
  if (RE_REL.test(t)) return words.length > 0 || t.includes('=');
  if (!words.length || words.some(w => [...w].length > 1 && !/^(log|ln|exp|sin|cos|tan|max|min|lim)$/.test(w))) return false;
  if (/[+−×·⋅÷±∓∪∩]/.test(t)) return true;                         // c + v
  if (/^[^/]+\/[^/]+$/.test(t)) return words.every(w => !/[A-Z]/.test(w)) && words.length > 1;   // s/v (A/S 같은 말은 제외)
  if (/[-–—…]|\.{3}/.test(t)) return words.length > 1 && new Set(words).size < words.length;     // M-C-M′ (같은 글자가 되풀이될 때만)
  return false;
}

export function mathRanges(text) {
  const out = [], urls = [...text.matchAll(RE_URL)].map(m => [m.index, m.index + m[0].length]);
  const free = (s, e) => !urls.some(([a, b]) => s < b && e > a) && !out.some(r => s < r.e && e > r.s);
  // DOCX 수식 개체는 파서가 U+2063으로 감싸 둔다
  for (const m of text.matchAll(/\u2063[^\u2063]*\u2063/g)) out.push({ s: m.index, e: m.index + m[0].length, kind: 'math' });
  // 한글 없이 수식 기호가 있는 줄 전체
  if (!/[가-힣]/.test(text) && /[=≈≤≥∑∫∏√∝]/.test(text) && !/[A-Za-z]{5,}/.test(text) && !urls.length) return [{ s: 0, e: text.length, kind: 'math' }];
  for (const m of text.matchAll(RE_TEX)) if (free(m.index, m.index + m[0].length)) out.push({ s: m.index, e: m.index + m[0].length, kind: 'math' });
  for (const m of text.matchAll(RE_EXPR)) {
    if (!isExpr(m[0])) continue;
    let s = m.index + (m[0].length - m[0].trimStart().length), e = m.index + m[0].length;
    if (/[(（[]/.test(text[s - 1] || '') && /[)）\]]/.test(text[e] || '')) { s--; e++; }   // (C = c + v)
    const no = (text.slice(0, s).trim() ? /^\s*[(\[]\d+(?:[.-]\d+)*[)\]](?=\s*$)/ : /^\s*[(\[]\d+(?:[.-]\d+)*[)\]](?=\s|$)/).exec(text.slice(e));                  // 식 번호 (1)
    if (no) e += no[0].length;
    if (free(s, e)) out.push({ s, e, kind: 'math' });
  }
  return out.sort((a, b) => a.s - b.s);
}

// 조사·서술격: 기호 바로 뒤에 붙을 수 있는 것
const PARTS = ['으로부터', '로부터', '에서는', '으로서', '으로써', '이라는', '이라고', '이므로', '이었다', '으로는', '보다는', '에서', '에게', '에는', '에도', '으로', '로서', '로써', '로는', '라는', '라고', '므로', '였다', '와의', '과의', '와는', '과는', '이란', '이나', '이다', '이며', '이고', '이자', '이면', '이든', '보다', '부터', '까지', '마다', '처럼', '만큼', '조차', '만을', '만이', '은', '는', '이', '가', '을', '를', '과', '와', '로', '의', '에', '도', '만', '란', '나', '며', '고', '인', '일', '임', '라', '다'];
const PART = `(?:${PARTS.join('|')})(?![가-힣])`;
const RE_PART = new RegExp('^' + PART);
// 앞말이 이런 이름이면 글자가 구별 표시(참여자 A, 비타민 C, 변수 x)라 읽어야 한다
const LABEL = /(비타민|참여자|참가자|응답자|면접자|제보자|정보원|유형|집단|그룹|기업|회사|업체|기관|사례|학교|대학|대안|플랜|계획|등급|학점|지역|도시|마을|국가|인물|모델|시나리오|단계|구역|시리즈|버전|질문|문항|조건|실험|경로|변수|기호|문자|글자|알파벳|그림|도표|부록|항목|보기|세트|타입|클래스|지점|시점|교수|선생|학생|작가|감독|간염|독감)$/;
const NOT_TERM = /([을를은는의에와만로]|에서|부터|까지|하고|되고|이고|하면|되면|이면|하며|되며|이며|[된한운던할될]|그리고|또는|혹은|이때|여기|다시|경우|때문|것도|것이|것은|우리가|내가|네가|제가|누가|자가|들이|들과)$/;
const NOUN_GA = /(평가|국가|원가|단가|주가|물가|증가|추가|부가|정가|시가|차이|높이|길이|깊이|넓이|효과|결과|성과|초과|제한|권한|기한|한도|비로|도로|경로|진로|통로)$/;
const isTerm = w => w.length > 1 && !LABEL.test(w) && (NOUN_GA.test(w) || !(NOT_TERM.test(w) || /[이가과]$/.test(w)));
const RE_SYM = new RegExp(`([가-힣]+)(\\([^()]{1,60}\\))?( {0,2})([${LET}](?:['′″₀-₉]|\\d(?!\\d)){0,2})(?![-–@_.'’]?[A-Za-z0-9])(?=$|[\\s,.;:!?)\\]」』”’"'·/…⁰¹²³⁴⁵⁶⁷⁸⁹⁽]|${PART})`, 'gu');
const RE_PAREN = new RegExp(`([가-힣]+)([(（][${LET}](?:['′″₀-₉]|\\d){0,2}[)）])`, 'gu');
const isUpper = c => /^[A-Z\u0391-\u03A9]/.test(c.normalize('NFKC'));
const NAMING = /^(이?라고|이?라는|이?라\s|로\s*(표|나타|쓰|적|부르|놓|두))/;   // "가변자본 v라고 부른다"는 기호를 소개하는 말이라 읽는다

// 문서 전체에서 용어 기호로 쓰인 대문자(화폐(M), M-C-M′의 M) 모음
export function docSymbols(blocks) {
  const set = new Set();
  for (const { text } of blocks) {
    if (!/[A-Z\u{1D400}-\u{1D7FF}]/u.test(text)) continue;
    for (const m of text.matchAll(RE_PAREN)) if (isTerm(m[1]) && !/[IVX]/.test(m[2])) set.add(m[2].normalize('NFKC')[1]);
    for (const r of mathRanges(text)) for (const w of text.slice(r.s, r.e).normalize('NFKC').match(/(?<![A-Za-z])[A-Z](?![A-Za-z])/g) || []) set.add(w);
  }
  return set;
}
export function symbolRanges(text, symbols = new Set()) {
  const out = [];
  for (const m of text.matchAll(RE_PAREN)) if (isTerm(m[1]) && !/[IVX]/.test(m[2])) out.push({ s: m.index + m[1].length, e: m.index + m[0].length, kind: 'sym' });
  for (const m of text.matchAll(RE_SYM)) {
    const [, word, gloss = '', sp, sym] = m, s = m.index + word.length + gloss.length, e = m.index + m[0].length;
    if (!isTerm(word) || NAMING.test(text.slice(e))) continue;
    if (isUpper(sym) && !symbols.has(sym.normalize('NFKC')[0])) continue;
    out.push({ s, e, kind: 'sym' });   // 앞 띄어쓰기까지 함께 뺀다
  }
  return out;
}

// 기호를 뺀 뒤 앞말에 맞게 조사를 고친다: 가변자본 v는 → 가변자본은
function fixParticle(word, p) {
  const c = (word.charCodeAt(word.length - 1) - 0xAC00) % 28, has = c > 0;
  const pair = [['은', '는'], ['이', '가'], ['을', '를'], ['과', '와'], ['과의', '와의'], ['과는', '와는'], ['이란', '란'], ['이나', '나'], ['이며', '며'], ['이라는', '라는'], ['이라고', '라고'], ['이므로', '므로']].find(x => x.includes(p));
  if (pair) return has ? pair[0] : pair[1];
  if (/^(으로|로)/.test(p)) return (has && c !== 8 ? '으로' : '로') + p.replace(/^(으로|로)/, '');
  return p;
}
// before: 지금까지 읽을 글, next: 뺀 조각 다음 글 → 이어 붙일 [before, next]
export function mendAround(before, next, kind) {
  if (kind === 'math') next = next.replace(/^\s+(?=(이다|이며|이고|이었다)(?![가-힣]))/, '');
  const m = RE_PART.exec(next);
  if (!m) return [before, next];
  const head = before.replace(/\s+$/, ''), word = (/[가-힣]+$/.exec(head) || [''])[0];
  if (word && (kind === 'sym' || isTerm(word))) return [head, fixParticle(word, m[0]) + next.slice(m[0].length)];
  return [before, next.slice(m[0].length)];   // 앞에 붙을 말이 없으면 조사도 뺀다
}
