// スキーマと集計クエリ（PC 版 keyword-cloud の db.js と同じ設計を、端末内 SQLite で）
import { db } from './db.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('api', 'rss')),
  format TEXT NOT NULL, url TEXT NOT NULL UNIQUE, host TEXT NOT NULL,
  options TEXT NOT NULL DEFAULT '{}', interval_min INTEGER NOT NULL DEFAULT 30,
  enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS fetch_runs (
  id INTEGER PRIMARY KEY, source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, host TEXT NOT NULL, trigger TEXT NOT NULL, started_at TEXT NOT NULL,
  duration_ms INTEGER, status TEXT NOT NULL, http_status INTEGER, bytes INTEGER NOT NULL DEFAULT 0,
  item_count INTEGER NOT NULL DEFAULT 0, new_item_count INTEGER NOT NULL DEFAULT 0, error TEXT);
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY, source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, host TEXT NOT NULL, guid TEXT NOT NULL, title TEXT, body TEXT, link TEXT,
  published_at TEXT, fetched_at TEXT NOT NULL, UNIQUE (source_id, guid));
CREATE TABLE IF NOT EXISTS item_keywords (
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE, word TEXT NOT NULL, cnt INTEGER NOT NULL,
  PRIMARY KEY (item_id, word));
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_items_fetched ON items(fetched_at);
CREATE INDEX IF NOT EXISTS idx_items_host ON items(kind, host);
CREATE INDEX IF NOT EXISTS idx_runs_host ON fetch_runs(kind, host, started_at);
CREATE INDEX IF NOT EXISTS idx_runs_source ON fetch_runs(source_id, started_at);
CREATE INDEX IF NOT EXISTS idx_keywords_word ON item_keywords(word);
`;

// ブラウザから直接取得できる（CORS を許可している）ことを確認済みの取得元
const DEFAULT_SOURCES = [
  { name: 'Qiita「React」新着', format: 'qiita', url: 'https://qiita.com/api/v2/items',
    params: { page: '1', per_page: '20', query: 'tag:React' }, intervalMin: 30 },
  { name: 'NHKニュース 主要', format: 'rss', url: 'https://www3.nhk.or.jp/rss/news/cat0.xml', intervalMin: 30 },
];

const DEFAULT_DICT = '# 分割せずに 1 語として数えたい語（1 行 1 語）\n注意喚起\n鬼滅の刃\n推しの子\n生成AI\nゼロデイ\n';

export const PERIODS = { '1h': 3600e3, '24h': 86400e3, '7d': 7 * 86400e3, '30d': 30 * 86400e3, all: null };

/** 期間（24h など）または日本時間の日付（YYYY-MM-DD）→ [since, until) の ISO 文字列 */
export function range(f) {
  if (f.date) {
    const since = new Date(`${f.date}T00:00:00+09:00`);
    return { since: since.toISOString(), until: new Date(since.getTime() + 86400e3).toISOString() };
  }
  const ms = PERIODS[f.period] ?? PERIODS['24h'];
  return { since: ms == null ? '1970-01-01T00:00:00.000Z' : new Date(Date.now() - ms).toISOString(), until: '9999-12-31T00:00:00.000Z' };
}

export function jstToday(offsetDays = 0) {
  return new Date(Date.now() + 9 * 3600e3 + offsetDays * 86400e3).toISOString().slice(0, 10);
}

/** 入力 → DB に入れる形 */
export function normalizeSource(input) {
  const format = input.format ?? 'rss';
  const kind = format === 'rss' ? 'rss' : 'api';
  const u = new URL(input.url);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('http(s) の URL を指定してください');
  for (const [k, v] of Object.entries(input.params ?? {})) u.searchParams.set(k, String(v));
  const exclude = [...(input.excludeWords ?? [])];
  if (format === 'qiita' && u.searchParams.get('query')) {
    for (const m of u.searchParams.get('query').matchAll(/(?:^|\s)(?:tag:|title:|body:)?([^\s:]+)(?=\s|$)/g)) {
      if (!/^(OR|AND|-)$/i.test(m[1])) exclude.push(m[1]);
    }
  }
  return {
    name: input.name || u.hostname, kind, format, url: u.toString(), host: u.host,
    options: { excludeWords: [...new Set(exclude)], itemsPath: input.itemsPath, fields: input.fields, timeoutMs: 20000 },
    intervalMin: Math.max(0, Number(input.intervalMin ?? 30)), enabled: input.enabled ?? true,
  };
}

const parseSource = (s) => s && { ...s, options: JSON.parse(s.options), enabled: !!s.enabled };

export const store = {
  async init() {
    await db.exec(SCHEMA);
    const { n } = await db.get('SELECT COUNT(*) AS n FROM sources');
    const seeded = await this.getSetting('seeded');
    if (!n && !seeded) {
      for (const s of DEFAULT_SOURCES) await this.addSource(normalizeSource(s));
      await this.setSetting('userdict', DEFAULT_DICT);
      await this.setSetting('seeded', '1');
    }
    return db.info();
  },

  async getSetting(key, fallback = null) {
    const r = await db.get('SELECT value FROM settings WHERE key = ?', [key]);
    return r ? r.value : fallback;
  },
  setSetting: (key, value) => db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, String(value)]),

  async listSources() {
    return (await db.all(`
      SELECT s.*,
        (SELECT started_at FROM fetch_runs r WHERE r.source_id = s.id ORDER BY started_at DESC LIMIT 1) AS last_run,
        (SELECT status FROM fetch_runs r WHERE r.source_id = s.id ORDER BY started_at DESC LIMIT 1) AS last_status,
        (SELECT error FROM fetch_runs r WHERE r.source_id = s.id ORDER BY started_at DESC LIMIT 1) AS last_error,
        (SELECT COUNT(*) FROM items i WHERE i.source_id = s.id) AS item_total
      FROM sources s ORDER BY s.kind, s.host, s.name`)).map(parseSource);
  },
  async getSource(id) { return parseSource(await db.get('SELECT * FROM sources WHERE id = ?', [id])); },
  async addSource(s) {
    const r = await db.run(`INSERT INTO sources (name, kind, format, url, host, options, interval_min, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(url) DO NOTHING`,
      [s.name, s.kind, s.format, s.url, s.host, JSON.stringify(s.options), s.intervalMin, s.enabled ? 1 : 0, new Date().toISOString()]);
    return r.changes ? r.lastId : null;
  },
  async updateSource(id, { enabled, intervalMin }) {
    if (enabled !== undefined) await db.run('UPDATE sources SET enabled = ? WHERE id = ?', [enabled ? 1 : 0, id]);
    if (intervalMin !== undefined) await db.run('UPDATE sources SET interval_min = ? WHERE id = ?', [Math.max(0, intervalMin), id]);
  },
  deleteSource: (id) => db.run('DELETE FROM sources WHERE id = ?', [id]),

  /** 新規の記事だけ保存。キーワードは INSERT OR IGNORE なので既存記事には二重に入らない */
  async saveItems(source, items) {
    if (!items.length) return 0;
    const fetchedAt = new Date().toISOString();
    const stmts = [];
    const itemIdx = [];
    for (const it of items) {
      itemIdx.push(stmts.length);
      stmts.push({ sql: `INSERT INTO items (source_id, kind, host, guid, title, body, link, published_at, fetched_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(source_id, guid) DO NOTHING`,
        params: [source.id, source.kind, source.host, it.guid, it.title, it.body, it.link, it.publishedAt, fetchedAt] });
      for (const [word, cnt] of it.keywords) {
        stmts.push({ sql: `INSERT OR IGNORE INTO item_keywords (item_id, word, cnt)
          SELECT id, ?, ? FROM items WHERE source_id = ? AND guid = ? AND fetched_at = ?`,
          params: [word, cnt, source.id, it.guid, fetchedAt] });
      }
    }
    const res = await db.batch(stmts);
    return itemIdx.reduce((n, i) => n + (res[i].changes ? 1 : 0), 0);
  },

  saveRun: (r) => db.run(`INSERT INTO fetch_runs (source_id, kind, host, trigger, started_at, duration_ms, status,
      http_status, bytes, item_count, new_item_count, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [r.sourceId, r.kind, r.host, r.trigger, r.startedAt, r.durationMs, r.status, r.httpStatus, r.bytes, r.itemCount, r.newItemCount, r.error]),

  filter(f, alias = 'i', col = 'fetched_at') {
    const { since, until } = range(f);
    const where = [`${alias}.${col} >= $since`, `${alias}.${col} < $until`];
    const params = { $since: since, $until: until };
    if (f.kind) { where.push(`${alias}.kind = $kind`); params.$kind = f.kind; }
    if (f.host) { where.push(`${alias}.host = $host`); params.$host = f.host; }
    return { where: where.join(' AND '), params };
  },

  wordcloud(f) {
    const { where, params } = this.filter(f);
    const limit = Math.min(Math.max(Number(f.limit) || 120, 10), 400);
    return db.all(`SELECT k.word, COUNT(*) AS docs, SUM(k.cnt) AS total
      FROM item_keywords k JOIN items i ON i.id = k.item_id WHERE ${where}
      GROUP BY k.word HAVING docs >= $minDocs ORDER BY docs DESC, total DESC LIMIT ${limit}`,
    { ...params, $minDocs: Number(f.minDocs) || 1 });
  },

  itemsByWord(word, f) {
    const { where, params } = this.filter(f);
    return db.all(`SELECT i.*, s.name AS source_name FROM item_keywords k
      JOIN items i ON i.id = k.item_id JOIN sources s ON s.id = i.source_id
      WHERE k.word = $word AND ${where} ORDER BY i.fetched_at DESC LIMIT 100`, { ...params, $word: word });
  },

  async hostStats(f) {
    const { where, params } = this.filter({ ...f, kind: undefined, host: undefined }, 'r', 'started_at');
    const rows = await db.all(`SELECT r.kind, r.host, COUNT(DISTINCT r.source_id) AS sources, COUNT(*) AS runs,
        SUM(r.status = 'ok') AS ok_runs, CAST(ROUND(AVG(r.duration_ms)) AS INTEGER) AS avg_ms, MAX(r.duration_ms) AS max_ms,
        SUM(r.bytes) AS bytes, SUM(r.item_count) AS items_seen, SUM(r.new_item_count) AS new_items, MAX(r.started_at) AS last_run
      FROM fetch_runs r WHERE ${where} GROUP BY r.kind, r.host ORDER BY r.kind, new_items DESC, r.host`, params);
    for (const r of rows) {
      const p = { ...params, $kind: r.kind, $host: r.host };
      r.success_rate = r.runs ? Math.round((r.ok_runs / r.runs) * 1000) / 10 : null;
      r.last_error = (await db.get(`SELECT error FROM fetch_runs r WHERE ${where} AND r.kind = $kind AND r.host = $host
        AND r.status = 'error' ORDER BY r.started_at DESC LIMIT 1`, p))?.error ?? null;
      r.top_words = (await db.all(`SELECT k.word FROM item_keywords k JOIN items i ON i.id = k.item_id
        WHERE i.kind = $kind AND i.host = $host AND i.fetched_at >= $since AND i.fetched_at < $until
        GROUP BY k.word ORDER BY COUNT(*) DESC, SUM(k.cnt) DESC LIMIT 5`, p)).map((w) => w.word);
    }
    return rows;
  },

  recentRuns(f, limit = 40) {
    const { where, params } = this.filter({ ...f, kind: undefined, host: undefined }, 'r', 'started_at');
    return db.all(`SELECT r.*, s.name AS source_name FROM fetch_runs r JOIN sources s ON s.id = r.source_id
      WHERE ${where} ORDER BY r.started_at DESC LIMIT ${Number(limit)}`, params);
  },

  /** 古いデータの削除（端末の容量対策）。days 日より前の記事・実行記録を消す */
  async prune(days) {
    const cut = new Date(Date.now() - days * 86400e3).toISOString();
    const a = await db.run('DELETE FROM items WHERE fetched_at < ?', [cut]);
    await db.run('DELETE FROM fetch_runs WHERE started_at < ?', [cut]);
    return a.changes;
  },
};
