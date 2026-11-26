// Worker の SQLite を呼ぶクライアント
const worker = new Worker(new URL('./db-worker.js', import.meta.url), { type: 'module' });
let seq = 0;
const pending = new Map();

worker.onmessage = (e) => {
  const { id, ok, result, error } = e.data;
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  ok ? p.resolve(result) : p.reject(new Error(error));
};
worker.onerror = (e) => {
  for (const p of pending.values()) p.reject(new Error(`DB Worker の起動に失敗しました: ${e.message ?? ''}`));
  pending.clear();
};

function call(op, args, transfer = []) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, op, args }, transfer);
  });
}

export const db = {
  info: () => call('info'),
  exec: (sql) => call('exec', { sql }),
  all: (sql, params) => call('all', { sql, params }),
  get: (sql, params) => call('get', { sql, params }),
  run: (sql, params) => call('run', { sql, params }),
  batch: (stmts) => call('batch', { stmts }),
  export: () => call('export'),
  import: (bytes) => call('import', { bytes }, [bytes.buffer]),
  wipe: () => call('wipe'),
};
