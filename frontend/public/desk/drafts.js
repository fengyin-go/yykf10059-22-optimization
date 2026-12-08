// 跨窗口续写协调层：
// 草稿按「同一份观察」的 observationId 存进 localStorage 注册表，两个窗口续写同一份草稿时
// 通过 BroadcastChannel（不支持时回退 storage 事件）同步接管、提交、补记与退出信号。
// 只有内容真的改过、且还没提交的草稿才会出现在待续写里；空表单和没改过的旧页不唤回。

const DRAFT_KEY = "field-notebook-drafts";
const LEGACY_KEY = "field-notebook-draft";
const WINDOW_ID_KEY = "field-notebook-window-id";
const CHANNEL_NAME = "field-notebook-draft-sync";

function randomId(prefix) {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// 窗口标识存 sessionStorage：同一标签页刷新后保持不变，不同标签页各自独立，
// 这样旧窗口刷新后仍能找回自己拥有的草稿（含已提交、待退出的观察）。
export function newWindowId() {
  try {
    const existing = sessionStorage.getItem(WINDOW_ID_KEY);
    if (existing) return existing;
    const id = randomId("win");
    sessionStorage.setItem(WINDOW_ID_KEY, id);
    return id;
  } catch {
    return randomId("win");
  }
}

export function newObservationId() {
  return randomId("obs");
}

function readAll() {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch {
    /* 损坏的注册表当作空表处理 */
  }
  return {};
}

function writeAll(map) {
  if (Object.keys(map).length === 0) {
    localStorage.removeItem(DRAFT_KEY);
  } else {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(map));
  }
}

// 旧版本只存了单条 field-notebook-draft，首次升级时迁移成按观察 id 索引的注册表
function migrateLegacy() {
  const raw = localStorage.getItem(LEGACY_KEY);
  if (!raw) return;
  try {
    const legacy = JSON.parse(raw);
    if (legacy && (legacy.site || legacy.note)) {
      const map = readAll();
      const id = legacy.id || newObservationId();
      if (!map[id]) {
        map[id] = {
          observationId: id,
          site: legacy.site || "",
          note: legacy.note || "",
          point: legacy.point || null,
          locationText: legacy.locationText || "",
          ownerWindowId: "",
          updatedAt: Date.now(),
          submitted: false,
          baseline: {
            site: legacy.site || "",
            note: legacy.note || "",
            point: legacy.point || null,
            locationText: legacy.locationText || "",
            meter: "",
            reading: "",
          },
        };
        writeAll(map);
      }
    }
  } catch {
    /* 旧草稿损坏则忽略 */
  }
  localStorage.removeItem(LEGACY_KEY);
}

migrateLegacy();

export function getAllDrafts() {
  return readAll();
}

export function getDraft(observationId) {
  return readAll()[observationId] || null;
}

// 空表单（没有任何可提交内容）不写入注册表，自然不会被唤回
export function isBlank(draft) {
  if (!draft) return true;
  return (
    !String(draft.site || "").trim() &&
    !String(draft.note || "").trim() &&
    !String(draft.locationText || "").trim() &&
    !draft.point
  );
}

// 与首次建立草稿/接管时的基线比对，没改过的旧页不算待续写
export function isDirty(draft) {
  if (!draft || draft.submitted) return false;
  const base = draft.baseline || {};
  return (
    String(draft.site || "") !== String(base.site ?? "") ||
    String(draft.note || "") !== String(base.note ?? "") ||
    String(draft.locationText || "") !== String(base.locationText ?? "") ||
    String(draft.meter || "") !== String(base.meter ?? "") ||
    String(draft.reading || "") !== String(base.reading ?? "") ||
    JSON.stringify(draft.point || null) !==
      JSON.stringify(base.point || null)
  );
}

export function hasContent(draft) {
  return Boolean(draft) && !isBlank(draft);
}

// 其它窗口留下、已改动且尚未提交的草稿，才是可接续的待写
export function listPending(windowId) {
  return Object.values(readAll())
    .filter(
      (draft) =>
        hasContent(draft) &&
        isDirty(draft) &&
        !draft.submitted &&
        draft.ownerWindowId !== windowId,
    )
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function snapshot(draft) {
  return {
    site: draft.site || "",
    note: draft.note || "",
    point: draft.point || null,
    locationText: draft.locationText || "",
    meter: draft.meter || "",
    reading: draft.reading || "",
  };
}

export function createDraft(observationId, windowId) {
  const map = readAll();
  if (map[observationId]) return map[observationId];
  const draft = {
    observationId,
    site: "",
    note: "",
    point: null,
    locationText: "",
    meter: "",
    reading: "",
    ownerWindowId: windowId,
    windowLabel: "",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    submitted: false,
    baseline: { site: "", note: "", point: null, locationText: "", meter: "", reading: "" },
  };
  map[observationId] = draft;
  writeAll(map);
  return draft;
}

/**
 * 后台保存：只更新本窗口拥有的草稿。
 * 定位说明按字段合并——原窗口已写的定位不被另一个窗口的空值覆盖。
 */
export function saveDraft(observationId, windowId, patch) {
  const map = readAll();
  const current =
    map[observationId] || createDraft(observationId, windowId);
  const merged = {
    ...current,
    ...patch,
    point: patch.point !== undefined ? patch.point : current.point,
    locationText:
      patch.locationText !== undefined && String(patch.locationText).length
        ? patch.locationText
        : current.locationText || "",
    ownerWindowId: windowId,
    updatedAt: Date.now(),
  };
  if (isBlank(merged)) {
    // 仍是空表单：不写进注册表，别的窗口不会把它当待续写；
    // 已有内容被清空时同步移除该草稿。
    if (map[observationId]) {
      delete map[observationId];
      writeAll(map);
    }
    return merged;
  }
  map[observationId] = merged;
  writeAll(map);
  return merged;
}

// 另一个窗口接管续写：保留原窗口未提交的定位说明，只把可编辑字段交出去
export function takeOverDraft(observationId, windowId) {
  const map = readAll();
  const draft = map[observationId];
  if (!draft) return null;
  const taken = {
    ...draft,
    ownerWindowId: windowId,
    updatedAt: Date.now(),
    baseline: snapshot(draft),
  };
  map[observationId] = taken;
  writeAll(map);
  return taken;
}

export function markSubmitted(observationId) {
  const map = readAll();
  const draft = map[observationId];
  if (!draft) return null;
  draft.submitted = true;
  draft.updatedAt = Date.now();
  // 已确认的观察不再是待续写；注册表保留一行占位，供旧窗口识别只读状态
  map[observationId] = draft;
  writeAll(map);
  return draft;
}

export function removeDraft(observationId) {
  const map = readAll();
  delete map[observationId];
  writeAll(map);
}

// ── 跨窗口消息：BroadcastChannel 优先，storage 事件兜底 ──

let channel = null;
const listeners = new Set();

export function onMessage(handler) {
  listeners.add(handler);
  return () => listeners.delete(handler);
}

function deliver(message) {
  for (const handler of [...listeners]) {
    try {
      handler(message);
    } catch (error) {
      console.error(error);
    }
  }
}

if (typeof BroadcastChannel !== "undefined") {
  channel = new BroadcastChannel(CHANNEL_NAME);
  channel.onmessage = (event) => deliver(event.data);
  // Node 测试环境下不让通道挂住事件循环；浏览器无此方法时忽略
  if (typeof channel.unref === "function") channel.unref();
}

window.addEventListener("storage", (event) => {
  if (event.key === DRAFT_KEY) {
    deliver({ type: "registry-changed", at: Date.now() });
  }
});

export function postMessage(message) {
  const payload = { at: Date.now(), fromWindow: window.__fieldWindowId || "", ...message };
  if (channel) {
    try {
      channel.postMessage(payload);
    } catch {
      /* 回退到 storage 触发 */
    }
  }
  // 同一浏览器里的其它窗口同时监听 storage：写一次带时间戳的标记
  try {
    localStorage.setItem(
      "field-notebook-signal",
      JSON.stringify(payload),
    );
  } catch {
    /* 存储不可用时消息尽力而为 */
  }
  return payload;
}
