import { store, normalizeSource, jstToday, range } from './store.js';
import { db } from './db.js';
import { Scheduler } from './fetcher.js';
import { setUserDict } from './keywords.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '-');
const fmtNum = (n) => (n == null ? '-' : Number(n).toLocaleString('ja-JP'));
const fmtBytes = (b) => (b == null ? '-' : b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 5000);
}
const banner = (msg) => { $('#banner').textContent = msg; $('#banner').hidden = !msg; };

const state = { words: [] };

function filters() {
  const p = $('#period').value;
  return {
    ...(p === 'date' ? { date: $('#date').value || jstToday() } : { period: p }),
    kind: $('#kind').value || undefined, host: $('#host').value || undefined,
    limit: $('#limit').value, minDocs: $('#minDocs').value,
  };
}

function rangeLabel() {
  const f = filters();
  return f.date ? `${f.date}（日本時間）に新しく取得した記事` : { '24h': '直近24時間', '7d': '直近7日', '30d': '直近30日', all: '全期間' }[f.period];
}

// ---------------- ワードクラウド ----------------
const PALETTE = ['#2563eb', '#db2777', '#059669', '#d97706', '#7c3aed', '#0891b2', '#dc2626', '#4d7c0f'];

function drawCloud(words) {
  const canvas = $('#cloud');
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.width = w * dpr; canvas.height = h * dpr;
  $('#cloudEmpty').hidden = words.length > 0;
  if (!words.length) { canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height); return; }
  const max = words[0].docs, min = words.at(-1).docs;
  const maxPx = Math.max(30, Math.min(84, w / 8)), minPx = Math.max(12, Math.round(maxPx * 0.3));
  const size = (d) => (max === min ? (minPx + maxPx) / 2 : minPx + (maxPx - minPx) * Math.sqrt((d - min) / (max - min)));
  const rank = new Map(words.map((x, i) => [x.word, i]));
  WordCloud(canvas, {
    list: words.map((x) => [x.word, size(x.docs) * dpr]),
    weightFactor: 1, gridSize: Math.round(6 * dpr),
    fontFamily: '"Hiragino Sans","Yu Gothic UI","Meiryo",sans-serif', fontWeight: 600,
    color: (word) => PALETTE[rank.get(word) % PALETTE.length],
    backgroundColor: 'rgba(0,0,0,0)', rotateRatio: 0, shuffle: false, drawOutOfBound: false, shrinkToFit: true,
    click: (item) => showWord(item[0]),
  });
}

async function loadCloud(force = true) {
  $('#rangeLabel').textContent = rangeLabel();
  const words = await store.wordcloud(filters());
  const changed = JSON.stringify(words) !== JSON.stringify(state.words);
  state.words = words;
  if (force || changed) drawCloud(words);
}

async function showWord(word) {
  const items = await store.itemsByWord(word, filters());
  const hl = (s) => esc(s).replaceAll(esc(word), `<mark>${esc(word)}</mark>`);
  $('#wordTitle').textContent = `「${word}」を含む記事 ${items.length}件`;
  $('#wordItems').innerHTML = items.map((i) => `<li>
      <div>${i.link ? `<a href="${esc(i.link)}" target="_blank" rel="noopener noreferrer">${hl(i.title || i.body.slice(0, 80))}</a>` : hl(i.title)}</div>
      ${i.body && i.title ? `<div>${hl(i.body.slice(0, 160))}${i.body.length > 160 ? '…' : ''}</div>` : ''}
      <div class="meta"><span class="tag">${i.kind.toUpperCase()}</span> ${esc(i.source_name)} · ${fmtTime(i.published_at || i.fetched_at)}</div></li>`).join('');
  $('#wordDetail').hidden = false;
  $('#wordDetail').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ---------------- 統計・記録 ----------------
function statsTable(rows) {
  if (!rows.length) return '<tr><td class="muted">この範囲の取得記録はありません</td></tr>';
  return '<tr><th>ホスト</th><th>取得元</th><th>実行</th><th>成功率</th><th>平均</th><th>受信</th><th>取得</th><th>新規</th><th>最終</th><th>上位キーワード</th><th>直近エラー</th></tr>' +
    rows.map((r) => `<tr>
      <td><a href="#" data-host="${esc(r.host)}" data-kind="${r.kind}">${esc(r.host)}</a></td>
      <td class="num">${r.sources}</td><td class="num">${fmtNum(r.runs)}</td>
      <td class="num ${r.success_rate < 80 ? 'err' : r.success_rate < 100 ? 'warn' : 'ok'}">${r.success_rate}%</td>
      <td class="num">${fmtNum(r.avg_ms)}ms</td><td class="num">${fmtBytes(r.bytes)}</td>
      <td class="num">${fmtNum(r.items_seen)}</td><td class="num">${fmtNum(r.new_items)}</td>
      <td>${fmtTime(r.last_run)}</td><td class="wrap">${r.top_words.map(esc).join(' / ')}</td>
      <td class="wrap err">${esc(r.last_error ?? '')}</td></tr>`).join('');
}

async function loadStats() {
  const rows = await store.hostStats(filters());
  $('#apiStats').innerHTML = statsTable(rows.filter((r) => r.kind === 'api'));
  $('#rssStats').innerHTML = statsTable(rows.filter((r) => r.kind === 'rss'));
}

async function loadRuns() {
  $('#runsLabel').textContent = rangeLabel();
  const runs = await store.recentRuns(filters(), 50);
  $('#runs').innerHTML = !runs.length ? '<tr><td class="muted">この範囲の取得記録はありません</td></tr>'
    : '<tr><th>時刻</th><th>契機</th><th>取得元</th><th>種別</th><th>結果</th><th>HTTP</th><th>件数</th><th>新規</th><th>受信</th><th>時間</th><th>エラー</th></tr>' +
      runs.map((r) => `<tr><td>${fmtTime(r.started_at)}</td><td>${{ manual: '手動', timer: 'タイマー', open: '起動時' }[r.trigger] ?? r.trigger}</td>
        <td>${esc(r.source_name)}</td><td><span class="tag">${r.kind.toUpperCase()}</span></td>
        <td class="${r.status === 'ok' ? 'ok' : 'err'}">${r.status === 'ok' ? '成功' : '失敗'}</td>
        <td class="num">${r.http_status ?? '-'}</td><td class="num">${r.item_count}</td><td class="num">${r.new_item_count}</td>
        <td class="num">${fmtBytes(r.bytes)}</td><td class="num">${fmtNum(r.duration_ms)}ms</td><td class="wrap err">${esc(r.error ?? '')}</td></tr>`).join('');
}

// ---------------- 取得元 ----------------
async function loadSources() {
  const sources = await store.listSources();
  const hosts = [...new Set(sources.map((s) => s.host))].sort();
  const cur = $('#host').value;
  $('#host').innerHTML = '<option value="">すべて</option>' + hosts.map((h) => `<option ${h === cur ? 'selected' : ''}>${esc(h)}</option>`).join('');
  $('#sources').innerHTML = !sources.length ? '<tr><td class="muted">取得元がありません。「＋ 追加」から登録してください。</td></tr>'
    : '<tr><th>有効</th><th>名前</th><th>種別</th><th>ホスト</th><th>間隔(分)</th><th>最終取得</th><th>件数</th><th></th></tr>' +
      sources.map((s) => `<tr data-id="${s.id}">
        <td><input type="checkbox" data-act="toggle" ${s.enabled ? 'checked' : ''} aria-label="有効"></td>
        <td class="wrap" title="${esc(s.url)}">${esc(s.name)}</td>
        <td><span class="tag">${s.kind.toUpperCase()}</span> <span class="muted">${esc(s.format)}</span></td>
        <td>${esc(s.host)}</td>
        <td><input type="number" min="0" value="${s.interval_min}" data-act="interval" style="width:4.5em" aria-label="間隔（分）"></td>
        <td class="${s.last_status === 'error' ? 'err' : ''}" title="${esc(s.last_error ?? '')}">${fmtTime(s.last_run)}</td>
        <td class="num">${fmtNum(s.item_total)}</td>
        <td><button class="small" data-act="fetch">取得</button> <button class="small danger" data-act="delete">削除</button></td></tr>`).join('');
}

$('#sources').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = Number(btn.closest('tr').dataset.id);
  if (btn.dataset.act === 'fetch') {
    btn.disabled = true;
    try { toast(resultText([await scheduler.runOne(id, 'manual')])); } finally { btn.disabled = false; }
  }
  if (btn.dataset.act === 'delete') {
    const s = await store.getSource(id);
    if (!confirm(`「${s.name}」と、その取得データ・記録をすべて削除します。元に戻せません。よろしいですか？`)) return;
    await store.deleteSource(id);
    await refreshAll();
  }
});
$('#sources').addEventListener('change', async (e) => {
  const el = e.target;
  const id = Number(el.closest('tr')?.dataset.id);
  if (!id) return;
  if (el.dataset.act === 'toggle') await store.updateSource(id, { enabled: el.checked });
  if (el.dataset.act === 'interval') await store.updateSource(id, { intervalMin: Number(el.value) });
  await loadSources();
});

const syncForm = () => {
  const f = $('#addForm').format.value;
  for (const el of $('#addForm').querySelectorAll('[data-for]')) el.hidden = el.dataset.for !== f;
  if (f === 'qiita' && !$('#addForm').url.value) $('#addForm').url.value = 'https://qiita.com/api/v2/items';
};
$('#addToggle').onclick = () => { $('#addForm').hidden = !$('#addForm').hidden; syncForm(); };
$('#addForm').format.onchange = syncForm;
$('#addForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  const format = f.format.value;
  const input = {
    format, url: f.url.value.trim(), name: f.name.value.trim(), intervalMin: Number(f.intervalMin.value),
    excludeWords: f.excludeWords.value.split(/\s+/).filter(Boolean),
  };
  if (format === 'qiita') {
    const query = f.query.value.trim();
    input.params = { page: '1', per_page: '20', ...(query ? { query } : {}) };
    if (!input.name) input.name = `Qiita${query ? `「${query}」` : ' 新着'}`;
    if (input.intervalMin > 0 && input.intervalMin < 5) return toast('Qiita は認証なしだと 1 時間 60 回までです。間隔は 5 分以上にしてください');
  }
  if (format === 'json') {
    input.itemsPath = f.itemsPath.value.trim() || undefined;
    if (f.fields.value.trim()) { try { input.fields = JSON.parse(f.fields.value); } catch { return toast('フィールド対応の JSON が不正です'); } }
  }
  try {
    const id = await store.addSource(normalizeSource(input));
    if (!id) return toast('同じ URL が登録済みです');
    f.reset(); f.hidden = true;
    const r = await scheduler.runOne(id, 'manual');
    toast(r.status === 'ok' ? `追加しました。${r.itemCount}件取得（新規 ${r.newItemCount}）` : `追加しましたが取得に失敗しました：${r.error}`);
  } catch (err) { toast(err.message); }
};

// ---------------- 設定とデータ ----------------
$('#saveDict').onclick = async () => {
  await store.setSetting('userdict', $('#userdict').value);
  setUserDict($('#userdict').value);
  toast('辞書を保存しました。次の取得から反映されます');
};
$('#exportDb').onclick = async () => {
  const bytes = await db.export();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.sqlite3' }));
  a.download = `keyword-cloud-${jstToday()}.sqlite3`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
};
$('#importDb').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (!confirm('今のデータを、選んだファイルの内容で置き換えます。よろしいですか？')) { e.target.value = ''; return; }
  try {
    await db.import(new Uint8Array(await file.arrayBuffer()));
    await store.init();
    setUserDict(await store.getSetting('userdict', ''));
    $('#userdict').value = await store.getSetting('userdict', '');
    toast('読み込みました');
    await refreshAll();
  } catch (err) { toast(err.message); }
  e.target.value = '';
};
$('#prune').onclick = async () => {
  const days = Number($('#pruneDays').value);
  if (!confirm(`${days}日より前の記事と取得記録を削除します。元に戻せません。よろしいですか？`)) return;
  toast(`${await store.prune(days)}件の記事を削除しました`);
  await refreshAll();
};
$('#wipe').onclick = async () => {
  if (!confirm('取得元・記事・記録・設定をすべて消去します。元に戻せません。よろしいですか？')) return;
  await db.wipe();
  await store.init();
  location.reload();
};

// ---------------- 全体 ----------------
const resultText = (rs) => rs.map((r) => (r.status === 'ok'
  ? `✓ ${r.sourceName}: ${r.itemCount}件（新規 ${r.newItemCount}）`
  : `✗ ${r.sourceName}: ${r.error}`)).join('\n');

async function refreshAll(auto = false) {
  await loadSources();
  await loadCloud(!auto);
  await loadStats();
  await loadRuns();
}

const scheduler = new Scheduler(async (results) => {
  await refreshAll(true);
  if (results.some((r) => r.trigger !== 'timer' || r.newItemCount)) toast(resultText(results));
});

$('#fetchAll').onclick = async () => {
  const b = $('#fetchAll'); b.disabled = true; b.textContent = '取得中…';
  try { const rs = await scheduler.runAll('manual'); if (!rs.length) toast('有効な取得元がありません'); }
  finally { b.disabled = false; b.textContent = 'すべて今すぐ取得'; }
};
$('#timerBtn').onclick = async () => {
  scheduler.running ? scheduler.stop() : scheduler.start();
  await store.setSetting('timer', scheduler.running ? 'on' : 'off');
  $('#timerBtn').textContent = `タイマー: ${scheduler.running ? 'ON' : 'OFF'}`;
};

function onRangeChange() {
  const isDate = $('#period').value === 'date';
  $('#dateNav').hidden = !isDate;
  if (isDate && !$('#date').value) $('#date').value = jstToday();
  $('#wordDetail').hidden = true;
  loadCloud(); loadStats(); loadRuns();
}
$('#period').onchange = onRangeChange;
$('#date').onchange = onRangeChange;
const shiftDay = (n) => {
  const d = new Date(`${$('#date').value || jstToday()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  $('#date').value = d.toISOString().slice(0, 10);
  onRangeChange();
};
$('#prevDay').onclick = () => shiftDay(-1);
$('#nextDay').onclick = () => shiftDay(1);
for (const id of ['#kind', '#host', '#limit', '#minDocs']) $(id).onchange = () => loadCloud();
$('#wordClose').onclick = () => ($('#wordDetail').hidden = true);
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-host]');
  if (!a) return;
  e.preventDefault();
  $('#kind').value = a.dataset.kind; $('#host').value = a.dataset.host;
  loadCloud(); window.scrollTo({ top: 0, behavior: 'smooth' });
});
let resizeTimer;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => drawCloud(state.words), 250); });
// 画面に戻ってきたら、期限の来た取得元を取りに行く
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && scheduler.running) scheduler.tick('open'); });

// ---------------- 起動 ----------------
(async () => {
  try {
    const info = await store.init();
    window.__kcReady = info; // 動作確認用
    $('#storageInfo').textContent = info.storage === 'opfs'
      ? `この端末に保存しています（SQLite ${info.version}、OPFS）。`
      : `この端末では永続保存が使えないため、閉じるとデータが消えます（${info.storageError ?? ''}）。`;
    if (info.storage !== 'opfs') {
      banner('このブラウザでは端末への保存ができません。別のタブで開いていないか確認してください。iPhone は Safari 16.4 以降が必要です。');
    }
    navigator.storage?.persist?.().catch(() => {});
    const dict = await store.getSetting('userdict', '');
    setUserDict(dict);
    $('#userdict').value = dict;
    await refreshAll();
    if ((await store.getSetting('timer', 'on')) === 'on') scheduler.start();
    $('#timerBtn').textContent = `タイマー: ${scheduler.running ? 'ON' : 'OFF'}`;
  } catch (e) {
    banner(`起動に失敗しました：${e.message}`);
    window.__kcReady = { error: e.message };
  }
})();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
