// 现场观察的本机数据层：IndexedDB v2
// observations 现场日志 / readings 读数台账 / supplements 离线补记 / handovers 交班待办
// 所有跨表写入都放在同一个读写事务里，保证日志、台账、交班清单的抄表依据一致。

export const UNIT = "厘米";
const DB_NAME = "field-notebook-v1";
const DB_VERSION = 2;
const OBS = "observations";
const READINGS = "readings";
const SUPPLEMENTS = "supplements";
const HANDOVERS = "handovers";

let dbPromise;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      // v1 已有的 observations 保留，只补齐新增的三个对象仓
      if (!db.objectStoreNames.contains(OBS)) {
        db.createObjectStore(OBS, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(READINGS)) {
        // keyPath 用日志 id：同一份观察最多一条台账，重复提交只会覆盖同一键，不会重复成单
        db.createObjectStore(READINGS, { keyPath: "logId" });
      }
      if (!db.objectStoreNames.contains(SUPPLEMENTS)) {
        // 补记同样按日志 id 幂等，中断后重复提交只保留一次有效补记
        db.createObjectStore(SUPPLEMENTS, { keyPath: "logId" });
      }
      if (!db.objectStoreNames.contains(HANDOVERS)) {
        db.createObjectStore(HANDOVERS, { keyPath: "logId" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

function run(storeNames, mode, worker) {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeNames, mode);
        tx.onabort = () => reject(tx.error || new Error("本机存储事务中断"));
        tx.onerror = () => reject(tx.error || new Error("本机存储不可用"));
        const stores = Object.fromEntries(
          storeNames.map((name) => [name, tx.objectStore(name)]),
        );
        Promise.resolve()
          .then(() => worker(stores, tx))
          .then((value) => {
            tx.oncomplete = () => resolve(value);
          })
          .catch(reject);
      }),
  );
}

function req(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function uid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `id-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function today() {
  return new Date().toISOString().slice(0, 10).replace(/-/g, "");
}

function makeLogNo(seq) {
  return `GC-${today()}-${String(seq).padStart(3, "0")}`;
}

function makeSubmissionId() {
  return `SUB-${Date.now().toString(36).toUpperCase()}-${Math.random()
    .toString(36)
    .slice(2, 6)
    .toUpperCase()}`;
}

// 台账与交班清单共用同一套抄表依据文案，杜绝两处口径不一致
export function basisOf(row) {
  return `日志编号 ${row.logNo}｜提交编号 ${row.submissionId}`;
}

// ── 现场日志 ──

export function listObservations() {
  return run([OBS], "readonly", (stores) =>
    req(stores[OBS].getAll()),
  ).then((rows) =>
    rows.sort((a, b) => b.submittedAt.localeCompare(a.submittedAt)),
  );
}

export function getObservation(id) {
  return run([OBS], "readonly", (stores) => req(stores[OBS].get(id)));
}

export function getObservationByNo(logNo) {
  const keyword = String(logNo || "").trim().toUpperCase();
  if (!keyword) return Promise.resolve(null);
  return listObservations().then(
    (rows) =>
      rows.find(
        (row) =>
          String(row.logNo).toUpperCase() === keyword ||
          String(row.submissionId).toUpperCase() === keyword ||
          String(row.id).toUpperCase() === keyword,
      ) || null,
  );
}

/**
 * 确认现场日志：日志、读数台账、交班待办在同一事务落盘。
 * 若该观察此前已确认（重复提交/旧窗口再次提交），只查回原日志，不再生成新单。
 */
export function confirmObservation(input) {
  return run([OBS, READINGS, HANDOVERS], "readwrite", async (stores) => {
    const existing = input.observationId
      ? await req(stores[OBS].get(input.observationId))
      : null;
    if (existing && existing.status === "confirmed") {
      const reading = await req(stores[READINGS].get(existing.id));
      const handover = await req(stores[HANDOVERS].get(existing.id));
      return { duplicated: true, observation: existing, reading, handover };
    }

    const seq = (await req(stores[OBS].count())) + 1;
    const now = new Date().toISOString();
    const logNo = makeLogNo(seq);
    const submissionId = makeSubmissionId();
    const meterCode =
      String(input.meter || "").trim() || `MB-${String(seq).padStart(3, "0")}`;
    const observation = {
      id: input.observationId || uid(),
      logNo,
      submissionId,
      site: String(input.site || "").trim(),
      note: String(input.note || "").trim(),
      point: input.point || null,
      // 原窗口还没提交的定位说明随日志一起保留
      locationText: String(input.locationText || "").trim(),
      meter: meterCode,
      reading: String(input.reading || "").trim(),
      unit: UNIT,
      ownerWindowId: input.windowId || "",
      created: existing?.created || now,
      submittedAt: now,
      status: "confirmed",
    };
    const reading = {
      logId: observation.id,
      logNo,
      submissionId,
      meter: meterCode,
      reading: observation.reading,
      unit: UNIT,
      basis: basisOf(observation),
      status: "已登记",
      registeredAt: now,
      sourceWindowId: observation.ownerWindowId,
    };
    const handover = {
      logId: observation.id,
      logNo,
      submissionId,
      meter: meterCode,
      basis: basisOf(observation),
      reading: observation.reading,
      unit: UNIT,
      status: "待抄录",
      task: `凭提交编号 ${submissionId} 抄录仪表 ${meterCode} 读数 ${observation.reading}${UNIT}`,
      createdAt: now,
      updatedAt: now,
      hasSupplement: false,
    };
    await req(stores[OBS].put(observation));
    await req(stores[READINGS].put(reading));
    await req(stores[HANDOVERS].put(handover));
    return { duplicated: false, observation, reading, handover };
  });
}

// ── 读数台账 ──

export function listReadings() {
  return run([READINGS], "readonly", (stores) =>
    req(stores[READINGS].getAll()),
  ).then((rows) =>
    rows.sort((a, b) => b.registeredAt.localeCompare(a.registeredAt)),
  );
}

export function getReadingByLogId(logId) {
  return run([READINGS], "readonly", (stores) =>
    req(stores[READINGS].get(logId)),
  );
}

// ── 离线补记：与已登记读数分开存放，按日志 id 幂等 ──

export function listSupplements() {
  return run([SUPPLEMENTS], "readonly", (stores) =>
    req(stores[SUPPLEMENTS].getAll()),
  );
}

export function getSupplement(logId) {
  return run([SUPPLEMENTS], "readonly", (stores) =>
    req(stores[SUPPLEMENTS].get(logId)),
  );
}

export function upsertSupplement(input) {
  return run(
    [SUPPLEMENTS, HANDOVERS, OBS],
    "readwrite",
    async (stores) => {
      const observation = await req(stores[OBS].get(input.logId));
      if (!observation) {
        throw new Error("查不到原日志，无法补记");
      }
      const now = new Date().toISOString();
      const existing = await req(stores[SUPPLEMENTS].get(input.logId));
      const supplement = {
        logId: input.logId,
        logNo: observation.logNo,
        submissionId: observation.submissionId,
        meter: observation.meter,
        // 首次登记的 17 厘米留在台账，补测的 19 厘米单独成条
        reading: String(input.reading || "").trim(),
        unit: UNIT,
        note: String(input.note || "").trim(),
        locationText: String(input.locationText || "").trim(),
        ownerWindowId: input.windowId || "",
        createdAt: existing?.createdAt || now,
        updatedAt: now,
        status: "submitted",
      };
      await req(stores[SUPPLEMENTS].put(supplement));

      // 接班待办随补记登记一并更新，交班时能看到补测依据
      const handover = await req(stores[HANDOVERS].get(input.logId));
      if (handover) {
        handover.hasSupplement = true;
        handover.supplementReading = supplement.reading;
        handover.supplementBasis = `日志编号 ${observation.logNo}｜补记提交 ${now}`;
        handover.updatedAt = now;
        if (handover.status === "已抄录") handover.status = "补记待确认";
        await req(stores[HANDOVERS].put(handover));
      }
      return {
        duplicated: Boolean(existing),
        supplement,
        handover: handover || null,
      };
    },
  );
}

// ── 班次交接 ──

export function listHandovers() {
  return run([HANDOVERS], "readonly", (stores) =>
    req(stores[HANDOVERS].getAll()),
  ).then((rows) =>
    rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  );
}

/**
 * 接班人凭提交编号抄录设备读数：核对台账后把待办置为已抄录。
 * 重复抄录幂等返回，不会产生第二条记录。
 */
export function transcribeBySubmission(submissionId, windowId) {
  const keyword = String(submissionId || "").trim().toUpperCase();
  if (!keyword) return Promise.reject(new Error("请填写提交编号"));
  return run(
    [READINGS, HANDOVERS],
    "readwrite",
    async (stores) => {
      const readings = await req(stores[READINGS].getAll());
      const reading = readings.find(
        (row) => String(row.submissionId).toUpperCase() === keyword,
      );
      if (!reading) {
        throw new Error(`提交编号 ${keyword} 没有对应的读数台账`);
      }
      const handover = await req(stores[HANDOVERS].get(reading.logId));
      if (!handover) throw new Error("交班清单缺少该读数的待办");

      if (handover.status === "已抄录" || reading.status === "已抄录") {
        return { duplicated: true, reading, handover };
      }
      const now = new Date().toISOString();
      reading.status = "已抄录";
      reading.transcribedAt = now;
      reading.transcriberWindowId = windowId || "";
      handover.status = "已抄录";
      handover.transcribedAt = now;
      handover.transcriberWindowId = windowId || "";
      handover.updatedAt = now;
      await req(stores[READINGS].put(reading));
      await req(stores[HANDOVERS].put(handover));
      return { duplicated: false, reading, handover };
    },
  );
}
