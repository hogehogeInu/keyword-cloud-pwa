// キーワード抽出（外部辞書なし：Intl.Segmenter + 漢字/カタカナ連結 + ストップワード + ユーザー辞書）
// PC 版 keyword-cloud の keywords.js をブラウザ用にしたもの（ユーザー辞書はファイルではなく設定から渡す）

const segmenter = new Intl.Segmenter('ja', { granularity: 'word' });

const RE_HAN = /^[\p{Script=Han}々〆ヶ]+$/u;
const RE_KATAKANA = /^[\p{Script=Katakana}ー・]+$/u;
const RE_HIRAGANA_ONLY = /^[\p{Script=Hiragana}ー]+$/u;
const RE_OKURIGANA = /^[\p{Script=Han}々]+[\p{Script=Hiragana}]+$/u;
const RE_NUMERIC = /^[\d.,:%/年月日時分秒万億円件回個人歳]+$/u;
const RE_SYMBOL_ONLY = /^[\p{P}\p{S}_]+$/u;
const RE_URL = /https?:\/\/[^\s"'<>）)]+/g;
const RE_MENTION = /@[A-Za-z0-9_]+/g;
const RE_HASHTAG = /[#＃]([\p{L}\p{N}_ー]+)/gu;

const STOPWORDS = new Set(`
こと もの これ それ あれ どれ ここ そこ ため よう さん ちゃん くん 様 たち 等 達
今日 明日 昨日 今回 前回 最近 本日 今年 去年 今月 先日 今後 現在 以上 以下 場合 感じ 自分 本当 時間
皆さん 皆様 みんな ところ ほう 方 人 中 前 後 上 下 時 日 月 年 回 件 個 円 位 的 化 者 等
記事 情報 詳細 続き 公式 発表 掲載 更新 関連 ニュース 写真 動画 画像 投稿 リンク 一覧 配信
www com co jp http https html amp rt via the a an and or of to in on for with at by from is are was were be been
it its this that these those as not no yes you your we our they them he she his her i me my
will can just more new about all also than but if so up out what when how which who
`.trim().split(/\s+/));

// ユーザー辞書（設定画面の 1 行 1 語）。長い語から優先して照合
let dictWords = [];
export function setUserDict(text) {
  const words = String(text ?? '').split(/\r?\n/)
    .map((l) => l.replace(/#.*/, '').trim().normalize('NFKC'))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  dictWords = [...new Set(words)];
}
export function userDict() { return dictWords; }

function normalize(s) {
  return s.normalize('NFKC').toLowerCase().trim();
}

function keep(word, minLen) {
  const len = [...word].length;
  if (len < minLen || len > 30) return false;
  if (STOPWORDS.has(word)) return false;
  if (RE_HIRAGANA_ONLY.test(word)) return false;
  if (RE_OKURIGANA.test(word)) return false; // 作る・始め・美味しい など動詞/形容詞の活用形
  if (RE_NUMERIC.test(word)) return false;
  if (RE_SYMBOL_ONLY.test(word)) return false;
  return true;
}

export function cleanText(text) {
  return String(text ?? '')
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * トレンド語・タグなど「すでに 1 語になっている語」を counts に加える（分かち書きしない）
 * 例: "LAST TAKE"、"8割減"、"React" はそのまま 1 語（英字は小文字化）
 */
export function addTerms(counts, terms, { exclude = [] } = {}) {
  const excludeSet = new Set(exclude.map(normalize));
  for (const t of terms) {
    const word = normalize(t).replace(/\s+/g, ' ');
    if (!word || [...word].length > 40 || excludeSet.has(word) || STOPWORDS.has(word) || RE_SYMBOL_ONLY.test(word)) continue;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return counts;
}

/**
 * テキストから キーワード → 出現回数 の Map を返す
 * @param {string} text
 * @param {{exclude?: string[], minLen?: number}} opts
 */
export function extractKeywords(text, { exclude = [], minLen = 2 } = {}) {
  const excludeSet = new Set(exclude.map(normalize));
  const counts = new Map();
  const add = (w) => {
    const word = normalize(w);
    if (!keep(word, minLen) || excludeSet.has(word)) return;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  };

  let t = cleanText(text).replace(RE_URL, ' ').replace(RE_MENTION, ' ');

  // ハッシュタグはそのまま 1 語として扱う
  t = t.replace(RE_HASHTAG, (_, tag) => { add(tag); return ' '; });

  // ユーザー辞書の語（例: 注意喚起、鬼滅の刃）は分割せず 1 語として数える
  t = t.normalize('NFKC');
  for (const w of userDict()) {
    if (!t.includes(w)) continue;
    t = t.split(w).map((part, i) => { if (i > 0) add(w); return part; }).join(' ');
  }

  // 分かち書きの結果を連結して複合語に戻す
  //   カタカナ同士は常に連結         : ラン+サム+ウェア → ランサムウェア、フリー+レン → フリーレン
  //   漢字同士は 1 文字の接辞だけ連結 : 脆弱+性 → 脆弱性、呪術+廻+戦 → 呪術廻戦（脆弱性+情報 は別語のまま）
  //   漢字とカタカナはまたがない     : ランサムウェア / 被害
  let buf = '', bufType = null, bufEnd = -1;
  const flush = () => { if (buf) add(buf); buf = ''; bufType = null; bufEnd = -1; };

  for (const s of segmenter.segment(t)) {
    if (!s.isWordLike) { flush(); continue; }
    const w = s.segment;
    const type = RE_KATAKANA.test(w) ? 'kata' : RE_HAN.test(w) ? 'han' : null;
    if (!type) { flush(); add(w); continue; }

    const adjacent = buf && bufEnd === s.index && bufType === type;
    const join = adjacent && (type === 'kata' || [...w].length === 1 || [...buf].length === 1);
    if (join) buf += w;
    else { flush(); buf = w; bufType = type; }
    bufEnd = s.index + w.length;
  }
  flush();
  return counts;
}
