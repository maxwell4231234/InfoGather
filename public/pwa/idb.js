/* IndexedDB 封装：projects / drafts / uploaded / meta 四个仓库 */

const DB_NAME = 'infogather-pwa';
const DB_VERSION = 1;
let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('projects')) {
        db.createObjectStore('projects', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('drafts')) {
        const s = db.createObjectStore('drafts', { keyPath: 'id' });
        s.createIndex('project_id', 'project_id');
        s.createIndex('status', 'status');
      }
      if (!db.objectStoreNames.contains('uploaded')) {
        const s = db.createObjectStore('uploaded', { keyPath: 'id' });
        s.createIndex('project_id', 'project_id');
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function store(name, mode = 'readonly') {
  const db = await openDB();
  return db.transaction(name, mode).objectStore(name);
}

function wrap(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** 写操作：等事务 commit 完成再返回，避免刷新/关闭时数据尚未落盘 */
function writeStore(storeObj, request) {
  return new Promise((resolve, reject) => {
    const t = storeObj.transaction;
    request.onerror = () => reject(request.error);
    t.oncomplete = () => resolve(request.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('本地事务已中止'));
  });
}

export async function put(name, value) {
  const s = await store(name, 'readwrite');
  return writeStore(s, s.put(value));
}
export async function get(name, key) {
  const s = await store(name);
  return wrap(s.get(key));
}
export async function del(name, key) {
  const s = await store(name, 'readwrite');
  return writeStore(s, s.delete(key));
}
export async function all(name) {
  const s = await store(name);
  return wrap(s.getAll());
}
export async function byIndex(name, index, value) {
  const s = await store(name);
  return wrap(s.index(index).getAll(value));
}
export async function clear(name) {
  const s = await store(name, 'readwrite');
  return writeStore(s, s.clear());
}

export async function setMeta(key, value) { return put('meta', { key, value }); }
export async function getMeta(key, fallback = null) {
  const row = await get('meta', key);
  return row ? row.value : fallback;
}

export const uid = () => (crypto.randomUUID
  ? crypto.randomUUID()
  : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`);
