import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { IDBFactory } from "fake-indexeddb";

const STORE_URL = pathToFileURL("/workspace/frontend/public/desk/store.js").href;

async function freshStore() {
  global.indexedDB = new IDBFactory();
  return import(STORE_URL + "?t=" + Math.random());
}

test("确认日志：同一事务写入日志/台账/交班，且抄表依据完全一致", async () => {
  const s = await freshStore();
  const result = await s.confirmObservation({
    observationId: "obs-1",
    site: "南坡二号样点",
    note: "运行声音正常",
    reading: "17",
    meter: "MB-001",
    locationText: "样点东侧三米水泥桩旁",
    windowId: "win-A",
  });
  assert.equal(result.duplicated, false);
  assert.match(result.observation.logNo, /^GC-\d{8}-\d{3}$/);
  assert.match(result.observation.submissionId, /^SUB-/);
  assert.equal(result.observation.reading, "17");
  assert.equal(result.observation.unit, "厘米");
  assert.equal(result.observation.locationText, "样点东侧三米水泥桩旁");

  assert.equal(result.reading.reading, "17");
  assert.equal(result.reading.status, "已登记");
  assert.equal(result.reading.basis, result.handover.basis, "台账与交班清单抄表依据必须一致");
  assert.equal(result.reading.basis, s.basisOf(result.observation));
  assert.equal(result.handover.status, "待抄录");
  assert.equal(result.handover.hasSupplement, false);

  const readings = await s.listReadings();
  const handovers = await s.listHandovers();
  assert.equal(readings.length, 1);
  assert.equal(handovers.length, 1);
});

test("重复确认同一份观察只查回原日志，不重复成单", async () => {
  const s = await freshStore();
  const first = await s.confirmObservation({
    observationId: "obs-1",
    site: "南坡二号样点",
    note: "首次提交",
    reading: "17",
    windowId: "win-A",
  });
  // 旧窗口再次提交（即使读数改成 19）也不能产生第二张单
  const second = await s.confirmObservation({
    observationId: "obs-1",
    site: "南坡二号样点",
    note: "旧窗口重复提交",
    reading: "19",
    windowId: "win-A",
  });
  assert.equal(second.duplicated, true);
  assert.equal(second.observation.id, first.observation.id);
  assert.equal(second.observation.logNo, first.observation.logNo);
  assert.equal(second.observation.reading, "17", "原日志读数不被覆盖");

  const observations = await s.listObservations();
  const readings = await s.listReadings();
  const handovers = await s.listHandovers();
  assert.equal(observations.length, 1);
  assert.equal(readings.length, 1);
  assert.equal(handovers.length, 1);
});

test("补记按日志编号幂等：19 厘米与已登记的 17 厘米分开，重复提交只保留一条", async () => {
  const s = await freshStore();
  const confirmed = await s.confirmObservation({
    observationId: "obs-9",
    site: "北坡泵房",
    note: "初测",
    reading: "17",
    meter: "MB-009",
    windowId: "win-A",
  });

  const first = await s.upsertSupplement({
    logId: confirmed.observation.id,
    reading: "19",
    note: "补测一次，读数回升",
    windowId: "win-B",
  });
  assert.equal(first.duplicated, false);
  assert.equal(first.supplement.reading, "19");
  assert.equal(first.supplement.unit, "厘米");

  // 提交中断后再次提交：同一 logId 覆盖，不新增
  const second = await s.upsertSupplement({
    logId: confirmed.observation.id,
    reading: "19",
    note: "补测一次，读数回升（重发）",
    windowId: "win-B",
  });
  assert.equal(second.duplicated, true);
  assert.equal(second.supplement.note, "补测一次，读数回升（重发）");

  const supplements = await s.listSupplements();
  assert.equal(supplements.length, 1, "重复提交只保留一次有效补记");

  const reading = await s.getReadingByLogId(confirmed.observation.id);
  assert.equal(reading.reading, "17", "台账首次登记读数保持 17 厘米");
  const stored = await s.getSupplement(confirmed.observation.id);
  assert.equal(stored.reading, "19", "补测 19 厘米单独存放");
});

test("补记登记后接班待办同步更新", async () => {
  const s = await freshStore();
  const confirmed = await s.confirmObservation({
    observationId: "obs-4",
    site: "三号阀组",
    note: "例行",
    reading: "17",
    windowId: "win-A",
  });
  await s.upsertSupplement({
    logId: confirmed.observation.id,
    reading: "19",
    note: "补测",
    windowId: "win-B",
  });
  const handovers = await s.listHandovers();
  assert.equal(handovers[0].hasSupplement, true);
  assert.equal(handovers[0].supplementReading, "19");
  assert.match(handovers[0].supplementBasis, /日志编号 GC-/);
});

test("接班人凭提交编号抄录：成功后重复抄录幂等，错误编号被拒绝", async () => {
  const s = await freshStore();
  const confirmed = await s.confirmObservation({
    observationId: "obs-7",
    site: "冷却塔",
    note: "抄表",
    reading: "17",
    meter: "MB-007",
    windowId: "win-A",
  });
  const result = await s.transcribeBySubmission(
    confirmed.observation.submissionId,
    "win-C",
  );
  assert.equal(result.duplicated, false);
  assert.equal(result.reading.status, "已抄录");
  assert.equal(result.handover.status, "已抄录");
  assert.equal(result.handover.transcriberWindowId, "win-C");

  const again = await s.transcribeBySubmission(
    confirmed.observation.submissionId,
    "win-C",
  );
  assert.equal(again.duplicated, true, "重复抄录不产生第二条记录");
  assert.equal((await s.listReadings()).length, 1);
  assert.equal((await s.listHandovers()).length, 1);

  await assert.rejects(
    s.transcribeBySubmission("SUB-NOPE", "win-C"),
    /没有对应的读数台账/,
  );
});

test("按日志编号/提交编号/观察 id 都能查回原日志", async () => {
  const s = await freshStore();
  const confirmed = await s.confirmObservation({
    observationId: "obs-5",
    site: "东围墙",
    note: "查回测试",
    reading: "17",
    windowId: "win-A",
  });
  const byLogNo = await s.getObservationByNo(confirmed.observation.logNo);
  const bySubmission = await s.getObservationByNo(
    confirmed.observation.submissionId.toLowerCase(),
  );
  const byId = await s.getObservationByNo("obs-5");
  assert.equal(byLogNo.id, confirmed.observation.id);
  assert.equal(bySubmission.id, confirmed.observation.id);
  assert.equal(byId.id, confirmed.observation.id);
  assert.equal(await s.getObservationByNo(""), null);
});

test("补记不存在的日志时报错，不写脏数据", async () => {
  const s = await freshStore();
  await assert.rejects(
    s.upsertSupplement({ logId: "missing", reading: "19", note: "x" }),
    /查不到原日志/,
  );
  assert.deepEqual(await s.listSupplements(), []);
});
