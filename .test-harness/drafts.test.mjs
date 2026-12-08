import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const DRAFTS_URL = pathToFileURL(
  "/workspace/frontend/public/desk/drafts.js",
).href;

// ── 最小 localStorage / window 桩，两个模块实例共享同一份存储，模拟两个浏览器窗口 ──
function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
    key: (i) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
    _map: map,
  };
}

async function loadDrafts(storage, windowStub) {
  globalThis.localStorage = storage;
  globalThis.window = windowStub;
  return import(DRAFTS_URL + "?t=" + Math.random());
}

const win = () => ({ addEventListener() {} });

test("空表单不进注册表，任何窗口都不会唤回", async () => {
  const storage = makeMemoryStorage();
  const d = await loadDrafts(storage, win());
  const id = d.newObservationId();
  d.createDraft(id, "win-A");
  d.saveDraft(id, "win-A", { site: "", note: "", locationText: "" });
  assert.equal(storage.getItem("field-notebook-drafts"), null);
  assert.equal(d.getDraft(id), null);
  assert.deepEqual(d.listPending("win-B"), []);
});

test("有内容但未改动的旧页不算待续写；有改动才被另一窗口唤回", async () => {
  const storage = makeMemoryStorage();
  const d = await loadDrafts(storage, win());
  const id = d.newObservationId();
  const draft = d.createDraft(id, "win-A");
  // 新建后没动过：不是待续写
  assert.equal(d.isDirty(draft), false);
  assert.deepEqual(d.listPending("win-B"), []);

  // 旧窗口锁屏时敲入内容：相对建草稿时的空白基线属于改动
  d.saveDraft(id, "win-A", {
    site: "南坡二号样点",
    note: "锁屏时补了一句观察",
    locationText: "",
  });
  assert.equal(d.isDirty(d.getDraft(id)), true);
  const pending = d.listPending("win-B");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].observationId, id);
  assert.equal(pending[0].note, "锁屏时补了一句观察");
  // 自己的窗口不把自己列为待续写
  assert.deepEqual(d.listPending("win-A"), []);

  // 新窗口接管后，基线重置为当前内容：不再算改动
  const taken = d.takeOverDraft(id, "win-B");
  assert.equal(d.isDirty(taken), false, "接管瞬间旧页内容成为新基线");
  assert.deepEqual(d.listPending("win-A"), []);
  assert.deepEqual(d.listPending("win-B"), []);
});

test("后台保存保留原窗口未提交的定位说明，空值不覆盖", async () => {
  const storage = makeMemoryStorage();
  const d = await loadDrafts(storage, win());
  const id = d.newObservationId();
  d.createDraft(id, "win-A");
  d.saveDraft(id, "win-A", {
    site: "样点",
    note: "A 窗口写的笔记",
    locationText: "样点东侧三米水泥桩旁",
    point: { lat: 1, lon: 2, accuracy: 10 },
  });

  // 另一窗口后台保存，没有带定位说明
  const merged = d.saveDraft(id, "win-B", {
    site: "样点",
    note: "B 窗口续写的笔记",
    locationText: "",
  });
  assert.equal(merged.locationText, "样点东侧三米水泥桩旁", "原定位说明必须保留");
  assert.deepEqual(merged.point, { lat: 1, lon: 2, accuracy: 10 });

  // 新窗口带了新定位说明才覆盖
  const updated = d.saveDraft(id, "win-B", {
    site: "样点",
    note: "B 窗口续写",
    locationText: "改到西侧桩",
  });
  assert.equal(updated.locationText, "改到西侧桩");
});

test("接管草稿后归属转移，未提交定位与正文一起带走", async () => {
  const storage = makeMemoryStorage();
  const d = await loadDrafts(storage, win());
  const id = d.newObservationId();
  d.createDraft(id, "win-A");
  d.saveDraft(id, "win-A", {
    site: "样点",
    note: "锁屏前的改动",
    locationText: "东侧桩",
  });

  const taken = d.takeOverDraft(id, "win-B");
  assert.equal(taken.ownerWindowId, "win-B");
  assert.equal(taken.locationText, "东侧桩");
  assert.equal(taken.note, "锁屏前的改动");
  assert.deepEqual(d.listPending("win-A"), [], "接管后原窗口不再看到它作为待续写");
  assert.deepEqual(d.listPending("win-B"), []);
});

test("已提交的草稿不再是待续写，但仍可识别其已确认状态", async () => {
  const storage = makeMemoryStorage();
  const d = await loadDrafts(storage, win());
  const id = d.newObservationId();
  d.createDraft(id, "win-A");
  d.saveDraft(id, "win-A", { site: "样点", note: "改动", locationText: "" });
  assert.equal(d.listPending("win-B").length, 1);
  d.markSubmitted(id);
  assert.deepEqual(d.listPending("win-B"), []);
  assert.equal(d.getDraft(id).submitted, true);
});

test("内容清空后草稿从注册表移除", async () => {
  const storage = makeMemoryStorage();
  const d = await loadDrafts(storage, win());
  const id = d.newObservationId();
  d.createDraft(id, "win-A");
  d.saveDraft(id, "win-A", { site: "样点", note: "内容", locationText: "" });
  assert.ok(d.getDraft(id));
  d.saveDraft(id, "win-A", { site: "  ", note: "", locationText: "" });
  assert.equal(d.getDraft(id), null);
});

test("旧版单条草稿自动迁移到注册表", async () => {
  const legacy = {
    id: "legacy-obs",
    site: "旧样点",
    note: "旧笔记",
    point: { lat: 3, lon: 4, accuracy: 5 },
  };
  const storage = makeMemoryStorage({
    "field-notebook-draft": JSON.stringify(legacy),
  });
  const d = await loadDrafts(storage, win());
  const migrated = d.getDraft("legacy-obs");
  assert.ok(migrated);
  assert.equal(migrated.site, "旧样点");
  assert.equal(storage.getItem("field-notebook-draft"), null, "旧键迁移后删除");
});

test("两个窗口实例通过 BroadcastChannel 收到彼此的消息", async () => {
  const storage = makeMemoryStorage();
  const a = await loadDrafts(storage, win());
  const b = await loadDrafts(storage, win());
  const received = [];
  a.onMessage((msg) => received.push(msg));
  b.postMessage({ type: "takeover", observationId: "obs-x" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(received.length, 1);
  assert.equal(received[0].type, "takeover");
  assert.equal(received[0].observationId, "obs-x");
});
