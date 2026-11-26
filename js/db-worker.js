// SQLite（WASM）を Worker で動かす。保存先は OPFS の SAHPool（COOP/COEP ヘッダー不要＝GitHub Pages で動く）
import sqlite3InitModule from '../vendor/sqlite3.mjs';

const FILE = '/keyword-cloud.sqlite3';
let sqlite3, db, pool = null, storage = 'memory', storageError = null;

async function open() {
  if (pool) db = new pool.OpfsSAHPoolDb(FILE);
  else db = new sqlite3.oo1.DB(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
}

const ready = (async () => {
  sqlite3 = await sqlite3InitModule();
  try {
    pool = await sqlite3.installOpfsSAHPoolVfs({ name: 'kc-pool' });
    storage = 'opfs';
  } catch (e) {
    // OPFS が使えない（古いブラウザ・プライベートモード・別タブで使用中など）→ メモリ上で動かす
    storageError = String(e?.message ?? e);
  }
  await open();
})();

const changesInfo = () => ({
  changes: db.changes(),
  lastId: Number(db.selectValue('SELECT last_insert_rowid()')),
});

const handlers = {
  info: () => ({ storage, storageError, version: sqlite3.version.libVersion }),
  exec: ({ sql }) => { db.exec(sql); },
  all: ({ sql, params }) => db.exec({ sql, bind: params, rowMode: 'object', returnValue: 'resultRows' }),
  get: ({ sql, params }) => db.exec({ sql, bind: params, rowMode: 'object', returnValue: 'resultRows' })[0],
  run: ({ sql, params }) => { db.exec({ sql, bind: params }); return changesInfo(); },
  // 複数の文を 1 トランザクションで。各文の changes を返す
  batch: ({ stmts }) => {
    const out = [];
    db.transaction(() => {
      for (const s of stmts) { db.exec({ sql: s.sql, bind: s.params }); out.push(changesInfo()); }
    });
    return out;
  },
  export: () => {
    const bytes = pool ? pool.exportFile(FILE) : sqlite3.capi.sqlite3_js_db_export(db);
    return bytes;
  },
  import: async ({ bytes }) => {
    if (!pool) throw new Error('この端末では永続保存（OPFS）が使えないため、取り込みできません');
    db.close();
    await pool.importDb(FILE, bytes);
    await open();
  },
  wipe: async () => {
    db.close();
    if (pool) await pool.wipeFiles();
    await open();
  },
};

self.onmessage = async (e) => {
  const { id, op, args } = e.data;
  try {
    await ready;
    const result = await handlers[op](args ?? {});
    const transfer = result instanceof Uint8Array ? [result.buffer] : [];
    self.postMessage({ id, ok: true, result }, transfer);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message ?? err) });
  }
};
