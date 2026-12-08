import { $, notify, action } from "./client.js";
import {
  UNIT,
  basisOf,
  listObservations,
  getObservation,
  getObservationByNo,
  confirmObservation,
  listReadings,
  listSupplements,
  getSupplement,
  upsertSupplement,
  listHandovers,
  transcribeBySubmission,
} from "./store.js";
import {
  newWindowId,
  newObservationId,
  createDraft,
  getDraft,
  getAllDrafts,
  saveDraft,
  takeOverDraft,
  markSubmitted,
  listPending,
  isBlank,
  isDirty,
  hasContent,
  onMessage,
  postMessage,
} from "./drafts.js";

// ── 本窗口状态 ──
const windowId = newWindowId();
window.__fieldWindowId = windowId;
const state = {
  windowId,
  observationId: newObservationId(),
  draft: null,
  // 这份观察在本机已确认的日志（存在即只读，不能重复成单）
  confirmed: null,
  retired: false,
  // 补记面板当前查回的日志
  supplementTarget: null,
};

const SUPPLEMENT_DRAFT_PREFIX = "field-notebook-supplement:";

function coordinates(point) {
  return point
    ? `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}（±${Math.round(
        point.accuracy,
      )} 米）`
    : "尚未定位";
}

// ── 表单与草稿 ──

function hydrateForm(draft) {
  $("site").value = draft.site || "";
  $("note").value = draft.note || "";
  $("meter").value = draft.meter || "";
  $("reading").value = draft.reading || "";
  $("locationText").value = draft.locationText || "";
  $("location").textContent = coordinates(draft.point || null);
}

function formPatch() {
  return {
    site: $("site").value,
    note: $("note").value,
    meter: $("meter").value,
    reading: $("reading").value,
    locationText: $("locationText").value,
  };
}

function autosave() {
  if (state.retired || state.confirmed) return;
  const patch = formPatch();
  if (state.draft && state.draft.point) patch.point = state.draft.point;
  const saved = saveDraft(state.observationId, windowId, patch);
  state.draft = saved;
  renderDraftMeta();
  renderPending();
}

function renderDraftMeta() {
  const meta = $("draft-meta");
  if (state.confirmed) {
    meta.textContent = `已确认 · ${basisOf(state.confirmed)}`;
    return;
  }
  const draft = getDraft(state.observationId);
  if (!draft || isBlank(draft)) {
    meta.textContent = "空表单尚未写入本机，锁屏或后台不会唤回这份草稿。";
  } else if (!isDirty(draft)) {
    meta.textContent = `草稿已保存（观察编号 ${state.observationId.slice(0, 8)}…），内容未改动，不会作为待续写唤回。`;
  } else {
    meta.textContent = `草稿已保存且有改动（观察编号 ${state.observationId.slice(
      0,
      8,
    )}…），本窗口编号 ${windowId.slice(0, 8)}…，其它窗口可接续。`;
  }
}

function setReadonly(observation) {
  state.confirmed = observation;
  $("readonly-banner").classList.remove("hidden");
  $("readonly-text").textContent = `观察 ${observation.logNo} 已确认成单（提交编号 ${observation.submissionId}），只能查回原日志，不能重复成单。`;
  for (const id of ["site", "note", "meter", "reading", "locationText", "locate", "submit"]) {
    $(id).disabled = true;
  }
  hydrateForm(observation);
  $("location").textContent = coordinates(observation.point || null);
  renderDraftMeta();
}

function setRetired(message) {
  state.retired = true;
  $("retired-banner").classList.remove("hidden");
  if (message) $("retired-text").textContent = message;
  for (const id of ["site", "note", "meter", "reading", "locationText", "locate", "submit"]) {
    $(id).disabled = true;
  }
}

// 初次进入：优先恢复本窗口之前拥有的草稿（含已提交、待退出的观察），
// 其次展示其它窗口的待续写；已提交草稿会由 syncObservationState 置为只读或退出。
function enterForm() {
  const drafts = Object.values(getAllDrafts());
  const mine = drafts
    .filter((d) => d.ownerWindowId === windowId && hasContent(d))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  if (mine) {
    state.observationId = mine.observationId;
    state.draft = getDraft(mine.observationId);
    hydrateForm(state.draft);
  } else {
    state.draft = createDraft(state.observationId, windowId);
    hydrateForm(state.draft);
  }
  void syncObservationState();
  renderDraftMeta();
  renderPending();
}

// 从本机日志反查这份观察是否已经确认（旧页重新进入时只读）；
// 若接班人已凭提交编号抄录，旧窗口即使错过跨窗口消息、重开后也要恢复退出状态。
async function syncObservationState() {
  const all = await listObservations();
  const confirmed = all.find(
    (row) =>
      row.id === state.observationId ||
      (state.draft && row.submissionId === state.draft.submissionId),
  );
  if (!confirmed) return;
  setReadonly(confirmed);

  const handovers = await listHandovers();
  const handover = handovers.find((row) => row.logId === confirmed.id);
  if (handover && handover.status === "已抄录") {
    setRetired(
      `接班人已凭提交编号 ${confirmed.submissionId} 完成抄录，本窗口退出编辑，可查回原日志。`,
    );
  }
}

function startNewDraft() {
  state.observationId = newObservationId();
  state.confirmed = null;
  state.retired = false;
  state.draft = createDraft(state.observationId, windowId);
  $("retired-banner").classList.add("hidden");
  $("readonly-banner").classList.add("hidden");
  for (const id of ["site", "note", "meter", "reading", "locationText", "locate", "submit"]) {
    $(id).disabled = false;
  }
  $("form").reset();
  $("location").textContent = coordinates(null);
  hydrateForm(state.draft);
  renderDraftMeta();
  renderPending();
}

// ── 待续写列表（空表单、未改动旧页、已提交都不会出现） ──

function renderPending() {
  const panel = $("pending-panel");
  const items = listPending(windowId);
  if (!items.length) {
    panel.classList.add("hidden");
    $("pending-items").replaceChildren();
    return;
  }
  panel.classList.remove("hidden");
  const nodes = items.map((draft) => {
    const article = document.createElement("article");
    article.dataset.testid = "pending-item";
    article.dataset.observationId = draft.observationId;

    const title = document.createElement("strong");
    title.textContent = draft.site || "未命名点位";
    const text = document.createElement("p");
    text.textContent = draft.note || "";
    const meta = document.createElement("small");
    meta.textContent = `观察编号 ${draft.observationId.slice(0, 8)}… · 原窗口 ${
      draft.ownerWindowId ? draft.ownerWindowId.slice(0, 8) + "…" : "未知"
    } · 更新于 ${new Date(draft.updatedAt).toLocaleString()} · 定位：${
      draft.locationText || coordinates(draft.point || null)
    }`;

    const button = document.createElement("button");
    button.className = "secondary";
    button.type = "button";
    button.dataset.testid = "takeover";
    button.textContent = "接续这份草稿";
    button.addEventListener("click", () => takeOver(draft.observationId));

    article.append(title, text, meta, button);
    return article;
  });
  $("pending-items").replaceChildren(...nodes);
}

async function takeOver(observationId) {
  const draft = takeOverDraft(observationId, windowId);
  if (!draft) {
    notify("这份草稿已被处理或提交", true);
    renderPending();
    return;
  }
  state.observationId = observationId;
  state.draft = draft;
  state.confirmed = null;
  state.retired = false;
  $("retired-banner").classList.add("hidden");
  $("readonly-banner").classList.add("hidden");
  for (const id of ["site", "note", "meter", "reading", "locationText", "locate", "submit"]) {
    $(id).disabled = false;
  }
  hydrateForm(draft);
  postMessage({
    type: "takeover",
    observationId,
    byWindow: windowId,
  });
  notify("已接续原窗口的草稿，未提交的定位说明已保留");
  await syncObservationState();
  renderDraftMeta();
  renderPending();
}

// ── 表单事件 ──

$("form").addEventListener("input", autosave);
$("form").addEventListener("change", autosave);
window.addEventListener("pagehide", () => {
  if (!state.retired && !state.confirmed) autosave();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && !state.retired && !state.confirmed) {
    autosave();
  }
});

action($("locate"), "click", async () => {
  if (!navigator.geolocation) throw new Error("此设备无法定位，可以手工填写点位");
  const activeId = state.observationId;
  const pos = await new Promise((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      timeout: 10000,
      enableHighAccuracy: true,
    }),
  );
  if (activeId !== state.observationId || state.retired || state.confirmed) return;
  const point = {
    lat: pos.coords.latitude,
    lon: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
  };
  const saved = saveDraft(activeId, windowId, {
    ...formPatch(),
    point,
  });
  state.draft = saved;
  $("location").textContent = coordinates(point);
  renderDraftMeta();
  renderPending();
  notify("定位已加入草稿，后台保存时会保留定位说明");
});

action($("new-draft"), "click", () => {
  startNewDraft();
  notify("已新建一份空白观察，原草稿仍保留在待续写里（若有改动）");
});

// ── 首次确认：现场日志 → 读数台账 + 交班待办（同一事务，防重复成单） ──

action($("form"), "submit", async () => {
  autosave();
  const draft = getDraft(state.observationId);
  if (!draft || !String(draft.site || "").trim() || !String(draft.note || "").trim()) {
    throw new Error("请填写点位和笔记");
  }
  if (!String(draft.reading || "").trim()) {
    throw new Error("请填写本次读数");
  }

  const result = await confirmObservation({
    observationId: state.observationId,
    site: draft.site,
    note: draft.note,
    point: draft.point || null,
    locationText: draft.locationText || "",
    meter: draft.meter || "",
    reading: draft.reading,
    windowId,
  });

  if (result.duplicated) {
    notify(`该观察此前已确认，按原编号查回：${result.observation.logNo}，不重复成单`, true);
    setReadonly(result.observation);
    location.hash = `#/detail/${result.observation.id}`;
    return;
  }

  markSubmitted(state.observationId);
  postMessage({
    type: "observation-submitted",
    observationId: state.observationId,
    logNo: result.observation.logNo,
    submissionId: result.observation.submissionId,
    byWindow: windowId,
  });
  setReadonly(result.observation);
  await Promise.all([renderReadings(), renderHandover(), renderLogs()]);
  notify(
    `现场日志 ${result.observation.logNo} 已确认并转入读数台账，提交编号 ${result.observation.submissionId}`,
  );
});

// ── 读数台账 ──

async function renderReadings() {
  const [readings, supplements] = await Promise.all([
    listReadings(),
    listSupplements(),
  ]);
  const box = $("readings-items");
  if (!readings.length) {
    box.replaceChildren("台账还没有已确认的读数。");
    return;
  }
  const nodes = readings.map((row) => {
    const article = document.createElement("article");
    article.dataset.testid = "reading-row";
    article.dataset.logId = row.logId;
    const supplement = supplements.find((item) => item.logId === row.logId);

    const title = document.createElement("strong");
    title.textContent = `仪表 ${row.meter} · 首次登记 ${row.reading}${row.unit}`;
    const basis = document.createElement("p");
    basis.dataset.testid = "reading-basis";
    basis.textContent = `抄表依据：${row.basis}`;
    const meta = document.createElement("small");
    meta.textContent = `登记时间 ${new Date(row.registeredAt).toLocaleString()} · 状态：${row.status}`;
    article.append(title, basis, meta);

    if (supplement) {
      const extra = document.createElement("p");
      extra.dataset.testid = "supplement-reading";
      extra.className = "supplement";
      extra.textContent = `补测补记：${supplement.reading}${supplement.unit}（与首次登记 ${row.reading}${row.unit} 分开）`;
      article.append(extra);
    }
    return article;
  });
  box.replaceChildren(...nodes);
}

action($("refresh-readings"), "click", () => renderReadings());

// ── 交班清单：抄表依据与台账完全一致 ──

async function renderHandover() {
  const handovers = await listHandovers();
  const box = $("handover-items");
  if (!handovers.length) {
    box.replaceChildren("暂无交班待办。");
    return;
  }
  const nodes = handovers.map((row) => {
    const article = document.createElement("article");
    article.dataset.testid = "handover-row";
    article.dataset.logId = row.logId;

    const title = document.createElement("strong");
    title.textContent = `仪表 ${row.meter} · ${row.task}`;
    const basis = document.createElement("p");
    basis.dataset.testid = "handover-basis";
    basis.textContent = `抄表依据：${row.basis}`;
    const meta = document.createElement("small");
    meta.textContent = `状态：${row.status} · 读数 ${row.reading}${row.unit}${
      row.hasSupplement ? ` · 补记 ${row.supplementReading}${row.unit}（${row.supplementBasis}）` : ""
    }`;
    article.append(title, basis, meta);
    return article;
  });
  box.replaceChildren(...nodes);
}

action($("refresh-handover"), "click", () => renderHandover());

// 接班人凭提交编号抄录：成功后通知旧窗口退出
action($("transcribe-btn"), "click", async () => {
  const submissionId = $("transcribe-submission").value;
  const result = await transcribeBySubmission(submissionId, windowId);
  postMessage({
    type: "transcribed",
    logId: result.reading.logId,
    submissionId: result.reading.submissionId,
    byWindow: windowId,
  });
  await renderHandover();
  await renderReadings();
  notify(
    result.duplicated
      ? `提交编号 ${result.reading.submissionId} 已抄录过，不重复登记`
      : `已按台账核对并抄录仪表 ${result.reading.meter} 读数 ${result.reading.reading}${UNIT}，旧窗口随即退出`,
  );
  $("transcribe-submission").value = "";
});

// ── 离线补记 ──

function supplementDraftKey(logId) {
  return SUPPLEMENT_DRAFT_PREFIX + logId;
}

async function openSupplement(target) {
  state.supplementTarget = target;
  $("supplement-editor").classList.remove("hidden");

  const source = $("supplement-source");
  source.replaceChildren();
  const title = document.createElement("strong");
  title.textContent = `原日志 ${target.logNo} · 仪表 ${target.meter}`;
  const text = document.createElement("p");
  text.textContent = target.note;
  const meta = document.createElement("small");
  meta.dataset.testid = "supplement-source-basis";
  meta.textContent = `已登记读数 ${target.reading}${target.unit} · 抄表依据：${basisOf(target)} · 定位：${
    target.locationText || coordinates(target.point || null)
  }`;
  source.append(title, text, meta);

  const existing = await getSupplement(target.id);
  let local = null;
  const localRaw = localStorage.getItem(supplementDraftKey(target.id));
  if (localRaw) {
    try {
      local = JSON.parse(localRaw);
    } catch {
      localStorage.removeItem(supplementDraftKey(target.id));
    }
  }
  const data = existing || local || {};
  $("supplement-reading").value = data.reading || "";
  $("supplement-note").value = data.note || "";
  $("supplement-location").value = data.locationText || "";
  $("supplement-state").textContent = existing
    ? `已存在一条有效补记（${existing.reading}${existing.unit}），再次提交只会更新这一条，不会重复成单。`
    : local
      ? "检测到上次中断留下的补记草稿，可接着填写。"
      : "补记与已登记读数分开保存，提交中断后可凭原编号继续。";
}

function closeSupplement() {
  state.supplementTarget = null;
  $("supplement-editor").classList.add("hidden");
  $("supplement-lookup").value = "";
  $("supplement-reading").value = "";
  $("supplement-note").value = "";
  $("supplement-location").value = "";
}

function saveSupplementDraft() {
  const target = state.supplementTarget;
  if (!target) return;
  localStorage.setItem(
    supplementDraftKey(target.id),
    JSON.stringify({
      reading: $("supplement-reading").value,
      note: $("supplement-note").value,
      locationText: $("supplement-location").value,
      updatedAt: Date.now(),
    }),
  );
}

["supplement-reading", "supplement-note", "supplement-location"].forEach((id) =>
  $(id).addEventListener("input", saveSupplementDraft),
);

action($("supplement-lookup-btn"), "click", async () => {
  const target = await getObservationByNo($("supplement-lookup").value);
  if (!target) {
    closeSupplement();
    throw new Error("按该编号查不到原日志");
  }
  await openSupplement(target);
  notify(`已按原编号 ${target.logNo} 查回原文`);
});

action($("supplement-cancel"), "click", () => closeSupplement());

action($("supplement-submit"), "click", async () => {
  const target = state.supplementTarget;
  if (!target) throw new Error("请先按日志编号查回原文");
  const reading = $("supplement-reading").value.trim();
  const note = $("supplement-note").value.trim();
  if (!reading) throw new Error("请填写补测读数");
  if (!note) throw new Error("请填写余下观察");

  const result = await upsertSupplement({
    logId: target.id,
    reading,
    note,
    locationText: $("supplement-location").value,
    windowId,
  });
  localStorage.removeItem(supplementDraftKey(target.id));
  postMessage({
    type: "supplement-submitted",
    logId: target.id,
    logNo: target.logNo,
    byWindow: windowId,
  });
  await Promise.all([renderReadings(), renderHandover(), renderLogs()]);
  notify(
    result.duplicated
      ? `补记已更新，仍只保留一条有效补记（${reading}${UNIT}）`
      : `补记已登记（${reading}${UNIT}），与首次登记的 ${target.reading}${UNIT} 分开`,
  );
  closeSupplement();
});

// ── 本机日志与详情 ──

async function renderLogs() {
  const rows = await listObservations();
  const supplements = await listSupplements();
  const box = $("items");
  if (!rows.length) {
    box.replaceChildren("本机尚无观察记录。");
    return;
  }
  const nodes = rows.map((row) => {
    const article = document.createElement("article");
    article.dataset.testid = "log-row";
    article.dataset.logId = row.id;
    const supplement = supplements.find((item) => item.logId === row.id);

    const title = document.createElement("strong");
    title.textContent = `${row.logNo} · ${row.site}`;
    const text = document.createElement("p");
    text.textContent = row.note;
    const meta = document.createElement("small");
    meta.dataset.testid = "log-basis";
    meta.textContent = `${new Date(row.submittedAt).toLocaleString()} · 首次读数 ${row.reading}${row.unit} · ${basisOf(row)} · ${
      row.locationText || coordinates(row.point || null)
    }`;
    article.append(title, text, meta);

    if (supplement) {
      const extra = document.createElement("p");
      extra.className = "supplement";
      extra.dataset.testid = "log-supplement";
      extra.textContent = `补记：${supplement.reading}${supplement.unit} · ${supplement.note}`;
      article.append(extra);
    }

    const link = document.createElement("a");
    link.href = `#/detail/${row.id}`;
    link.dataset.testid = "log-detail-link";
    link.textContent = "查看详情 / 核查抄表依据";
    article.append(link);
    return article;
  });
  box.replaceChildren(...nodes);
}

action($("log-lookup-btn"), "click", async () => {
  const target = await getObservationByNo($("log-lookup").value);
  if (!target) throw new Error("按该编号查不到日志");
  location.hash = `#/detail/${target.id}`;
});

async function renderDetail(logId) {
  const observation = await getObservation(logId);
  const body = $("detail-body");
  body.replaceChildren();
  if (!observation) {
    body.replaceChildren("日志不存在或已被清理。");
    return;
  }
  const [supplement, handover] = await Promise.all([
    getSupplement(observation.id),
    listHandovers().then((rows) => rows.find((row) => row.logId === observation.id)),
  ]);

  const add = (tag, text, testid) => {
    const el = document.createElement(tag);
    if (testid) el.dataset.testid = testid;
    el.textContent = text;
    body.append(el);
  };
  add("strong", `日志编号：${observation.logNo}`, "detail-log-no");
  add("p", `点位：${observation.site}`);
  add("p", `观察笔记：${observation.note}`);
  add("p", `首次登记读数：${observation.reading}${observation.unit}`, "detail-reading");
  add("p", `提交编号：${observation.submissionId}`, "detail-submission-id");
  add("p", `抄表依据（与台账、交班清单一致）：${basisOf(observation)}`, "detail-basis");
  add(
    "p",
    `定位：${observation.locationText || coordinates(observation.point || null)}`,
    "detail-location",
  );
  add("p", `确认时间：${new Date(observation.submittedAt).toLocaleString()}`);
  if (handover) add("p", `交班状态：${handover.status}`);
  if (supplement) {
    add(
      "p",
      `补记读数：${supplement.reading}${supplement.unit}（单独登记，不覆盖首次读数）`,
      "detail-supplement-reading",
    );
    add("p", `补记观察：${supplement.note}`, "detail-supplement-note");
  } else {
    add("p", "暂无补记。");
  }

  const lookupNote = document.createElement("small");
  lookupNote.textContent = "刷新本页仍按原编号从本机查回；已确认版本只读，不能重复成单。";
  body.append(lookupNote);
}

action($("export"), "click", async () => {
  const [observations, readings, supplements, handovers] = await Promise.all([
    listObservations(),
    listReadings(),
    listSupplements(),
    listHandovers(),
  ]);
  const url = URL.createObjectURL(
    new Blob(
      [JSON.stringify({ observations, readings, supplements, handovers }, null, 2)],
      { type: "application/json" },
    ),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "field-notebook.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});

// ── hash 路由（详情页刷新后按原编号恢复） ──

const VIEWS = ["view-form", "view-readings", "view-handover", "view-logs", "view-detail"];

async function route() {
  const hash = location.hash || "#/form";
  const parts = hash.replace(/^#\//, "").split("/");
  const name = parts[0] || "form";
  for (const id of VIEWS) $(id).classList.add("hidden");

  if (name === "readings") {
    $("view-readings").classList.remove("hidden");
    await renderReadings();
  } else if (name === "handover") {
    $("view-handover").classList.remove("hidden");
    await renderHandover();
  } else if (name === "logs") {
    $("view-logs").classList.remove("hidden");
    await renderLogs();
  } else if (name === "detail") {
    $("view-detail").classList.remove("hidden");
    await renderDetail(parts[1]);
  } else {
    $("view-form").classList.remove("hidden");
    if (parts[0] === "supplement") {
      $("supplement-panel").open = true;
      const target = await getObservationByNo(decodeURIComponent(parts[1] || ""));
      if (target) await openSupplement(target);
    }
  }
}

window.addEventListener("hashchange", () => void route());

// ── 跨窗口消息 ──

onMessage(async (message) => {
  if (!message || message.fromWindow === windowId) return;

  if (message.type === "registry-changed") {
    if (!$("view-form").classList.contains("hidden")) {
      // 别的窗口改了注册表：本窗口草稿若已被接管，表单跟随最新内容
      const latest = getDraft(state.observationId);
      if (latest && !state.confirmed && !state.retired) {
        state.draft = latest;
        if (latest.ownerWindowId !== windowId && document.activeElement?.tagName !== "INPUT" && document.activeElement?.tagName !== "TEXTAREA") {
          hydrateForm(latest);
        }
      }
      renderPending();
      renderDraftMeta();
    }
    return;
  }

  if (message.type === "takeover" && message.observationId === state.observationId) {
    notify(`本窗口的草稿已由窗口 ${String(message.byWindow).slice(0, 8)}… 接续，定位说明已随草稿保留`);
    return;
  }

  if (message.type === "observation-submitted") {
    if (message.observationId === state.observationId) {
      const observation = await getObservation(message.observationId);
      if (observation) setReadonly(observation);
    }
    await Promise.all([renderReadings(), renderHandover(), renderLogs()]);
    return;
  }

  if (message.type === "transcribed") {
    // 接班人拿着提交编号抄录完成，持有同一份观察的旧窗口才退出
    if (
      message.logId === state.observationId ||
      state.draft?.submissionId === message.submissionId
    ) {
      setRetired(
        `接班人已凭提交编号 ${message.submissionId} 完成抄录，本窗口退出编辑，可查回原日志。`,
      );
      markSubmitted(state.observationId);
    }
    await renderHandover();
    return;
  }

  if (message.type === "supplement-submitted") {
    await Promise.all([renderReadings(), renderHandover(), renderLogs()]);
    if (!$("view-detail").classList.contains("hidden")) {
      await renderDetail(message.logId);
    }
  }
});

// ── 启动 ──

enterForm();
route().catch((error) => notify(error.message, true));

if ("serviceWorker" in navigator) {
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));
}
