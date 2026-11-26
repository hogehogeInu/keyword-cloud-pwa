// 取得 → 解析 → キーワード抽出 → 保存。アプリを開いている間はタイマーでも動く
import { parseByFormat } from './parsers.js';
import { extractKeywords, addTerms } from './keywords.js';
import { store } from './store.js';

function decode(buf, contentType) {
  let charset = /charset=([^;]+)/i.exec(contentType ?? '')?.[1]?.trim().replace(/["']/g, '');
  if (!charset) {
    const head = new TextDecoder('latin1').decode(buf.slice(0, 2048));
    charset = /<\?xml[^>]*encoding=["']([^"']+)["']/i.exec(head)?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  }
  try { return new TextDecoder(charset || 'utf-8').decode(buf); } catch { return new TextDecoder('utf-8').decode(buf); }
}

export async function fetchSource(source, trigger) {
  const opts = source.options ?? {};
  const run = {
    sourceId: source.id, kind: source.kind, host: source.host, trigger, startedAt: new Date().toISOString(),
    status: 'ok', httpStatus: null, bytes: 0, itemCount: 0, newItemCount: 0, error: null,
  };
  const t0 = performance.now();
  try {
    let res;
    try {
      // ブラウザからは User-Agent などを変えられない。Accept だけ付ける（単純リクエストのまま＝プリフライトなし）
      res = await fetch(source.url, { signal: AbortSignal.timeout(opts.timeoutMs ?? 20000), cache: 'no-store' });
    } catch (e) {
      if (e.name === 'TimeoutError') throw new Error(`タイムアウト (${opts.timeoutMs ?? 20000}ms)`);
      throw new Error(navigator.onLine
        ? 'ブラウザからの取得が拒否されました（このサイトはCORS未対応の可能性）'
        : 'オフラインです');
    }
    run.httpStatus = res.status;
    const buf = await res.arrayBuffer();
    run.bytes = buf.byteLength;
    if (!res.ok) {
      const remain = res.headers.get('rate-remaining');
      throw new Error(`HTTP ${res.status}${remain != null ? `（レート制限 残り${remain}）` : ''}`);
    }
    const items = await parseByFormat(source.format, decode(buf, res.headers.get('content-type')), opts);
    run.itemCount = items.length;
    const exclude = opts.excludeWords ?? [];
    for (const it of items) {
      it.keywords = it.keywordText ? extractKeywords(it.keywordText, { exclude }) : new Map();
      addTerms(it.keywords, it.terms ?? [], { exclude });
    }
    run.newItemCount = await store.saveItems(source, items);
  } catch (e) {
    run.status = 'error';
    run.error = String(e?.message ?? e);
  }
  run.durationMs = Math.round(performance.now() - t0);
  await store.saveRun(run);
  return { ...run, sourceName: source.name };
}

/** アプリを開いている間だけ動くタイマー。閉じている間の分は、次に開いたときに取りに行く */
export class Scheduler {
  constructor(onRun) {
    this.onRun = onRun;
    this.timer = null;
    this.inFlight = new Set();
    this.running = false;
  }

  start() {
    this.running = true;
    clearInterval(this.timer);
    this.tick('timer');
    this.timer = setInterval(() => this.tick('timer'), 60_000); // 1 分ごとに「期限が来た取得元」を確認
  }

  stop() { this.running = false; clearInterval(this.timer); this.timer = null; }

  /** 最後の取得から interval_min 以上たった取得元だけ取りに行く */
  async tick(trigger) {
    if (document.visibilityState === 'hidden') return;
    const now = Date.now();
    const due = (await store.listSources()).filter((s) => s.enabled && s.interval_min > 0
      && (!s.last_run || now - Date.parse(s.last_run) >= s.interval_min * 60_000));
    if (due.length) await this.run(due, trigger);
  }

  async runOne(id, trigger = 'manual') {
    const s = await store.getSource(id);
    return (await this.run([s], trigger))[0];
  }

  async runAll(trigger = 'manual') {
    return this.run((await store.listSources()).filter((s) => s.enabled), trigger);
  }

  async run(sources, trigger) {
    // ホストごとに直列、ホスト間は並列
    const byHost = new Map();
    for (const s of sources) {
      if (this.inFlight.has(s.id)) continue;
      if (!byHost.has(s.host)) byHost.set(s.host, []);
      byHost.get(s.host).push(s);
    }
    const results = (await Promise.all([...byHost.values()].map(async (list) => {
      const out = [];
      for (const s of list) {
        this.inFlight.add(s.id);
        try { out.push(await fetchSource(s, trigger)); } finally { this.inFlight.delete(s.id); }
      }
      return out;
    }))).flat();
    if (results.length) this.onRun?.(results);
    return results;
  }
}
