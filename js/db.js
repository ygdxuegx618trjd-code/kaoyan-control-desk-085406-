// 本机 IndexedDB 存储层（支持纯离线使用 + JSON 备份迁移）
const DB_NAME = "kaoyan-control-085406";
const DB_VERSION = 1;
const COLS = ["progress", "customKp", "mistakes", "exams", "sessions", "materials", "schools", "todos", "meta"];

let idb = null;
const mem = {};
COLS.forEach(c => (mem[c] = new Map()));
const listeners = new Set();

function notifyChange(col, id) {
  for (const fn of listeners) {
    try { fn(col, id); } catch {}
  }
}

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function tx(store, mode) {
  return idb.transaction(store, mode).objectStore(store);
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export const DB = {
  cols: COLS,

  async init() {
    idb = await new Promise((resolve, reject) => {
      const r = indexedDB.open(DB_NAME, DB_VERSION);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains("docs")) db.createObjectStore("docs", { keyPath: "key" });
        if (!db.objectStoreNames.contains("photos")) db.createObjectStore("photos", { keyPath: "id" });
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const allDocs = await reqPromise(tx("docs", "readonly").getAll());
    for (const row of allDocs) {
      if (row && row.col && mem[row.col] && row.obj && row.obj.id) {
        mem[row.col].set(row.obj.id, row.obj);
      }
    }
  },

  all(col) {
    return Array.from(mem[col].values()).filter(x => !x.deleted);
  },

  raw(col) {
    return Array.from(mem[col].values());
  },

  get(col, id) {
    const o = mem[col].get(id);
    return o && !o.deleted ? o : null;
  },

  put(col, obj) {
    const item = { ...obj, id: obj.id || uid(), updatedAt: Date.now(), deleted: false };
    mem[col].set(item.id, item);
    if (idb) {
      try {
        tx("docs", "readwrite").put({ key: `${col}/${item.id}`, col, obj: item });
      } catch (e) {
        console.warn("IndexedDB write failed", e);
      }
    }
    notifyChange(col, item.id);
    return item;
  },

  del(col, id) {
    const old = mem[col].get(id);
    if (!old) return;
    const item = { ...old, deleted: true, updatedAt: Date.now() };
    mem[col].set(id, item);
    if (idb) {
      try {
        tx("docs", "readwrite").put({ key: `${col}/${id}`, col, obj: item });
      } catch (e) {
        console.warn("IndexedDB delete failed", e);
      }
    }
    notifyChange(col, id);
  },

  mergeRaw(col, obj) {
    if (!mem[col] || !obj || !obj.id) return false;
    const cur = mem[col].get(obj.id);
    if (cur && (cur.updatedAt || 0) >= (obj.updatedAt || 0)) return false;
    mem[col].set(obj.id, obj);
    if (idb) {
      try {
        tx("docs", "readwrite").put({ key: `${col}/${obj.id}`, col, obj });
      } catch (e) {
        console.warn("IndexedDB merge failed", e);
      }
    }
    return true;
  },

  onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },

  async photoPut(id, dataUrl) {
    if (!idb) return;
    await reqPromise(tx("photos", "readwrite").put({ id, dataUrl, updatedAt: Date.now() }));
  },

  async photoGet(id) {
    if (!idb || !id) return null;
    const res = await reqPromise(tx("photos", "readonly").get(id));
    return res ? res.dataUrl : null;
  },

  async photoAll() {
    if (!idb) return [];
    return await reqPromise(tx("photos", "readonly").getAll());
  },

  async exportAll() {
    const docs = {};
    for (const c of COLS) docs[c] = this.raw(c);
    const photos = await this.photoAll();
    return { app: "kaoyan-control-085406", version: 1, exportedAt: new Date().toISOString(), docs, photos };
  },

  async importAll(data) {
    if (!data || !data.docs) throw new Error("无效的备份文件");
    for (const c of COLS) {
      mem[c].clear();
    }
    if (idb) {
      await reqPromise(tx("docs", "readwrite").clear());
      await reqPromise(tx("photos", "readwrite").clear());
    }
    for (const c of COLS) {
      const list = data.docs[c] || [];
      for (const obj of list) {
        if (!obj || !obj.id) continue;
        mem[c].set(obj.id, obj);
        if (idb) {
          tx("docs", "readwrite").put({ key: `${c}/${obj.id}`, col: c, obj });
        }
      }
    }
    for (const p of data.photos || []) {
      if (p && p.id && p.dataUrl) {
        await this.photoPut(p.id, p.dataUrl);
      }
    }
  },

  async clearAll() {
    for (const c of COLS) mem[c].clear();
    if (idb) {
      await reqPromise(tx("docs", "readwrite").clear());
      await reqPromise(tx("photos", "readwrite").clear());
    }
  }
};
