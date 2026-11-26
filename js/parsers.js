// レスポンス本文 → 共通形式 [{guid, title, body, link, publishedAt, keywordText, terms}]
// ブラウザ標準の DOMParser で RSS 2.0 / RSS 1.0(RDF) / Atom を読む（ライブラリ不要）
import { cleanText } from './keywords.js';

const child = (el, name) => (el ? [...el.children].find((c) => c.nodeName === name) : undefined);
const children = (el, name) => (el ? [...el.children].filter((c) => c.nodeName === name) : []);
const txt = (el, ...names) => {
  for (const n of names) {
    const v = child(el, n)?.textContent?.trim();
    if (v) return v;
  }
  return '';
};

async function sha1(s) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function toIso(v) {
  if (v == null || v === '') return null;
  const d = typeof v === 'number' || /^\d+$/.test(String(v))
    ? new Date(Number(v) * (Number(v) < 1e12 ? 1000 : 1))
    : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

async function finalize(items) {
  const out = [];
  for (const it of items) {
    const title = cleanText(it.title);
    const body = cleanText(it.body);
    if (!title && !body) continue;
    out.push({
      guid: String(it.guid || it.link || (await sha1(`${title}\n${body}`))),
      title,
      body: body.slice(0, it.bodyMax ?? 2000),
      link: it.link || null,
      publishedAt: toIso(it.date),
      keywordText: cleanText(it.keywordText ?? `${title}\n${body}`),
      terms: (it.terms ?? []).map((t) => cleanText(t)).filter(Boolean),
    });
  }
  return out;
}

// ---------- RSS 2.0 / RSS 1.0 (RDF) / Atom ----------
export function parseFeed(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('XML として解釈できませんでした（RSS ではない可能性）');
  const root = doc.documentElement;
  let raw;
  if (root.nodeName === 'rss') {
    raw = children(child(root, 'channel'), 'item').map((i) => ({
      guid: txt(i, 'guid'), title: txt(i, 'title'),
      body: txt(i, 'content:encoded', 'description'),
      link: txt(i, 'link'), date: txt(i, 'pubDate', 'dc:date'),
    }));
  } else if (root.nodeName === 'rdf:RDF') {
    raw = children(root, 'item').map((i) => ({
      guid: i.getAttribute('rdf:about') || txt(i, 'link'), title: txt(i, 'title'),
      body: txt(i, 'content:encoded', 'description'),
      link: txt(i, 'link'), date: txt(i, 'dc:date'),
    }));
  } else if (root.nodeName === 'feed') {
    raw = children(root, 'entry').map((e) => {
      const links = children(e, 'link');
      const alt = links.find((l) => !l.getAttribute('rel') || l.getAttribute('rel') === 'alternate') ?? links[0];
      return {
        guid: txt(e, 'id'), title: txt(e, 'title'), body: txt(e, 'content', 'summary'),
        link: alt?.getAttribute('href') ?? '', date: txt(e, 'published', 'updated'),
      };
    });
  } else {
    throw new Error('RSS / RDF / Atom として解釈できませんでした');
  }
  return finalize(raw);
}

// ---------- Qiita API v2（/api/v2/items）：コードと URL を除いた本文 + タグ（タグは 1 語） ----------
export function stripMarkdown(md) {
  return String(md ?? '')
    .replace(/^(```|~~~)[\s\S]*?^\1.*$/gm, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^:::.*$/gm, ' ')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/[*_~|]/g, ' ');
}

export function parseQiita(text) {
  const list = JSON.parse(text);
  if (!Array.isArray(list)) throw new Error(list?.message ?? 'Qiita API の応答が配列ではありません');
  return finalize(list.map((o) => {
    const body = stripMarkdown(o.body);
    return {
      guid: o.id, title: o.title, body, bodyMax: 1000, link: o.url, date: o.created_at,
      keywordText: `${o.title}\n${body}`,
      terms: (o.tags ?? []).map((t) => t.name),
    };
  }));
}

// ---------- 汎用 JSON API ----------
const pick = (obj, path) => (path ? String(path).split('.').reduce((o, k) => o?.[k], obj) : undefined);

export function parseJson(text, options = {}) {
  const data = JSON.parse(text);
  const list = options.itemsPath ? pick(data, options.itemsPath) : data;
  if (!Array.isArray(list)) throw new Error(`itemsPath "${options.itemsPath ?? ''}" が配列を指していません`);
  const f = { guid: 'id', title: 'title', body: 'body', link: 'url', date: 'date', ...(options.fields ?? {}) };
  return finalize(list.map((o) => ({
    guid: pick(o, f.guid), title: pick(o, f.title), body: pick(o, f.body), link: pick(o, f.link), date: pick(o, f.date),
  })));
}

export const FORMATS = {
  rss: { kind: 'rss', label: 'RSS / Atom / RDF' },
  qiita: { kind: 'api', label: 'Qiita API v2' },
  json: { kind: 'api', label: '汎用 JSON API' },
};

export function parseByFormat(format, text, options = {}) {
  switch (format) {
    case 'rss': return parseFeed(text);
    case 'qiita': return parseQiita(text);
    case 'json': return parseJson(text, options);
    default: throw new Error(`未対応の format: ${format}`);
  }
}
