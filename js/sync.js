// 自建轻量服务器双向同步模块
import { DB } from "./db.js";

const LOCAL_ONLY_META = new Set(["syncCfg", "syncState", "timer", "seededSchools"]);
let busy = false;
let autoTimer = null;

export function getSyncCfg() {
  return DB.get("meta", "syncCfg") || { id: "syncCfg", serverUrl: "", token: "", autoSync: false };
}

export function saveSyncCfg(cfg) {
  return DB.put("meta", { ...getSyncCfg(), ...cfg, id: "syncCfg" });
}

export function getSyncState() {
  return DB.get("meta", "syncState") || { id: "syncState", lastSyncAt: "", status: "未同步", error: "" };
}

function setSyncState(patch) {
  return DB.put("meta", { ...getSyncState(), ...patch, id: "syncState" });
}

function resolveBaseUrl(cfg) {
  const raw = (cfg.serverUrl || "").trim().replace(/\/+$/, "");
  if (raw) return raw;
  if (location.protocol.startsWith("http")) return location.origin;
  return "";
}

async function apiFetch(baseUrl, path, token, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (token) headers["X-Sync-Token"] = token;
  if (options.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(baseUrl + path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

export async function syncNow({ manual = false, onDone = null } = {}) {
  const cfg = getSyncCfg();
  const baseUrl = resolveBaseUrl(cfg);
  if (!baseUrl) {
    if (manual) throw new Error("请填写服务器地址（例如 http://你的IP:8080）");
    return false;
  }
  if (!cfg.token && manual) {
    // 允许无口令测试，但不阻止
  }
  if (busy) return false;
  busy = true;

  try {
    // 1) 收集本地文档（排除仅本地配置）
    const docs = {};
    for (const col of DB.cols) {
      docs[col] = DB.raw(col).filter(o => !(col === "meta" && LOCAL_ONLY_META.has(o.id)));
    }
    const localPhotos = await DB.photoAll();
    const knownPhotos = localPhotos.map(p => p.id);

    // 2) 调用 /api/sync 进行双向合并
    const res = await apiFetch(baseUrl, "/api/sync", cfg.token, {
      method: "POST",
      body: JSON.stringify({ docs, knownPhotos })
    });

    // 3) 合并服务端返回的最新文档到本地 IndexedDB
    let changed = false;
    for (const [col, list] of Object.entries(res.docs || {})) {
      for (const obj of list || []) {
        if (col === "meta" && LOCAL_ONLY_META.has(obj.id)) continue;
        if (DB.mergeRaw(col, obj)) changed = true;
      }
    }

    // 4) 上传服务端缺少的本地照片
    for (const pid of res.needPhotos || []) {
      const p = localPhotos.find(x => x.id === pid);
      if (p && p.dataUrl) {
        await apiFetch(baseUrl, "/api/photo/upload", cfg.token, {
          method: "POST",
          body: JSON.stringify({ id: p.id, dataUrl: p.dataUrl })
        });
      }
    }

    // 5) 下载本地缺少的服务端照片
    for (const pid of res.missingPhotos || []) {
      const p = await apiFetch(baseUrl, `/api/photo?id=${encodeURIComponent(pid)}`, cfg.token);
      if (p && p.dataUrl) {
        await DB.photoPut(pid, p.dataUrl);
        changed = true;
      }
    }

    const nowStr = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    setSyncState({ lastSyncAt: nowStr, status: "同步成功", error: "" });
    if (onDone) onDone(changed);
    return true;
  } catch (err) {
    setSyncState({ status: "同步失败", error: err.message || String(err) });
    if (manual) throw err;
    return false;
  } finally {
    busy = false;
  }
}

export function initAutoSync(onDone) {
  DB.onChange((col, id) => {
    if (col === "meta" && LOCAL_ONLY_META.has(id)) return;
    const cfg = getSyncCfg();
    if (!cfg.autoSync) return;
    clearTimeout(autoTimer);
    autoTimer = setTimeout(() => {
      syncNow({ manual: false, onDone }).catch(() => {});
    }, 2200);
  });

  // 页面切回前台时自动拉取一次
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && getSyncCfg().autoSync) {
      syncNow({ manual: false, onDone }).catch(() => {});
    }
  });
}
