import { test, expect, chromium } from "@playwright/test";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";

const DESK_DIR = "/workspace/frontend/public/desk";
const PORT = 8123;
const BASE = `http://127.0.0.1:${PORT}/desk/index.html`;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
};

let server;

test.beforeAll(async () => {
  server = createServer(async (req, res) => {
    const urlPath = decodeURIComponent(req.url.split("?")[0]);
    const rel = urlPath.replace(/^\/desk\//, "") || "index.html";
    const file = path.join(DESK_DIR, rel);
    if (!file.startsWith(DESK_DIR)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const body = await readFile(file);
      res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));
});

test.afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function newPage(context) {
  const page = await context.newPage();
  await page.goto(BASE);
  await page.waitForSelector("#form");
  return page;
}

test.describe.serial("手机表单跨窗口续写", () => {
  let browser, context, pageA, pageB;

  test.beforeAll(async () => {
    browser = await chromium.launch();
    context = await browser.newContext();
    // 定位权限拒绝后走手工填写，不阻塞流程
    await context.grantPermissions([], { origin: BASE });
  });

  test.afterAll(async () => {
    await context.close();
    await browser.close();
  });

  test("空表单不唤回草稿；窗口A输入后窗口B才看到待续写并可接管，定位说明保留", async () => {
    pageA = await newPage(context);
    pageB = await newPage(context);

    // 两个窗口一开始都没有待续写
    await expect(pageB.locator("#pending-panel")).toBeHidden();

    await pageA.fill("#site", "南坡二号样点");
    await pageA.fill("#note", "初测运行声音正常");
    await pageA.fill("#reading", "17");
    await pageA.fill("#locationText", "样点东侧三米水泥桩旁");
    await pageA.waitForTimeout(60);

    // B 刷新待续写：A 的草稿出现
    await pageB.click("#refresh-pending");
    await expect(pageB.locator('[data-testid="pending-item"]')).toHaveCount(1);
    await expect(pageB.locator('[data-testid="pending-item"] small')).toContainText(
      "样点东侧三米水泥桩旁",
    );

    await pageB.click('[data-testid="takeover"]');
    await expect(pageB.locator("#site")).toHaveValue("南坡二号样点");
    await expect(pageB.locator("#reading")).toHaveValue("17");
    await expect(pageB.locator("#locationText")).toHaveValue("样点东侧三米水泥桩旁");
    await expect(pageB.locator("#pending-panel")).toBeHidden();
    await expect(pageA.locator("#status")).toContainText("接续");
  });

  test("窗口A首次确认17厘米：日志转台账，台账与交班清单抄表依据一致", async () => {
    // 接管后两个窗口持同一 observationId；由 A 完成首次提交
    await pageA.fill("#reading", "17");
    await pageA.waitForTimeout(60);
    await pageA.click('[data-testid="submit-observation"]');

    await pageA.goto(`${BASE}#/readings`);
    await expect(pageA.locator('[data-testid="reading-row"]')).toHaveCount(1);
    const readingBasis = await pageA.locator('[data-testid="reading-basis"]').textContent();
    await expect(pageA.locator('[data-testid="reading-row"] strong')).toContainText("17厘米");

    await pageA.goto(`${BASE}#/handover`);
    await expect(pageA.locator('[data-testid="handover-row"]')).toHaveCount(1);
    const handoverBasis = await pageA.locator('[data-testid="handover-basis"]').textContent();
    expect(handoverBasis).toBe(readingBasis);
    await expect(pageA.locator('[data-testid="handover-row"] small')).toContainText("待抄录");

    // 提取提交编号，供后续抄录与补记
    const basisText = readingBasis;
    const submissionId = basisText.match(/SUB-[A-Z0-9-]+/)[0];
    const logNo = basisText.match(/GC-\d{8}-\d{3}/)[0];
    process.env.E2E_SUBMISSION = submissionId;
    process.env.E2E_LOGNO = logNo;
  });

  test("旧窗口收到提交通知后变只读，重复操作不能再成单", async () => {
    await expect(pageB.locator('[data-testid="readonly-banner"]')).toBeVisible();
    await expect(pageB.locator("#submit")).toBeDisabled();
    await expect(pageB.locator("#site")).toBeDisabled();

    // 数据层幂等：同 observationId 再确认也只返回原单
    const dup = await pageA.evaluate(async () => {
      const store = await import("/desk/store.js");
      const drafts = JSON.parse(localStorage.getItem("field-notebook-drafts") || "{}");
      const id = Object.keys(drafts)[0];
      const result = await store.confirmObservation({
        observationId: id,
        site: "南坡二号样点",
        note: "旧窗口想重复提交19",
        reading: "19",
      });
      return { duplicated: result.duplicated, reading: result.observation.reading };
    });
    expect(dup.duplicated).toBe(true);
    expect(dup.reading).toBe("17");
  });

  test("日志详情页刷新后按原编号查回抄表依据，已确认版本只读", async () => {
    await pageA.goto(`${BASE}#/logs`);
    await expect(pageA.locator('[data-testid="log-row"]')).toHaveCount(1);
    await pageA.click('[data-testid="log-detail-link"]');
    await expect(pageA.locator('[data-testid="detail-log-no"]')).toContainText(process.env.E2E_LOGNO);
    await expect(pageA.locator('[data-testid="detail-basis"]')).toContainText(process.env.E2E_SUBMISSION);
    await expect(pageA.locator('[data-testid="detail-reading"]')).toContainText("17厘米");

    await pageA.reload();
    await expect(pageA.locator('[data-testid="detail-log-no"]')).toContainText(process.env.E2E_LOGNO);
    await expect(pageA.locator('[data-testid="detail-basis"]')).toContainText(process.env.E2E_SUBMISSION);
  });

  test("离线补记：按原编号查回、19厘米与17厘米分开、中断可续、重复提交只留一条", async () => {
    await pageB.goto(`${BASE}#/form`);
    await pageB.locator("#supplement-panel").evaluate((el) => (el.open = true));
    await pageB.fill("#supplement-lookup", process.env.E2E_LOGNO);
    await pageB.click("#supplement-lookup-btn");
    await expect(pageB.locator('[data-testid="supplement-source-basis"]')).toContainText(
      process.env.E2E_SUBMISSION,
    );
    await expect(pageB.locator('[data-testid="supplement-source-basis"]')).toContainText("17厘米");

    // 模拟提交中断：填一半就刷新
    await pageB.fill("#supplement-reading", "19");
    await pageB.fill("#supplement-note", "补测观察写到一半");
    await pageB.waitForTimeout(60);
    await pageB.reload();
    await pageB.locator("#supplement-panel").evaluate((el) => (el.open = true));
    await pageB.fill("#supplement-lookup", process.env.E2E_LOGNO);
    await pageB.click("#supplement-lookup-btn");
    await expect(pageB.locator("#supplement-reading")).toHaveValue("19");
    await expect(pageB.locator("#supplement-note")).toHaveValue("补测观察写到一半");
    await expect(pageB.locator('[data-testid="supplement-state"]')).toContainText("中断");

    // 正式提交
    await pageB.fill("#supplement-note", "补测读数回升，余下观察已办完");
    await pageB.click('[data-testid="supplement-submit"]');
    await expect(pageB.locator("#status")).toContainText("补记已登记");

    // 台账里 17 与 19 分开
    await pageB.goto(`${BASE}#/readings`);
    await expect(pageB.locator('[data-testid="reading-row"] strong')).toContainText("17厘米");
    await expect(pageB.locator('[data-testid="supplement-reading"]')).toContainText("19厘米");
    await expect(pageB.locator('[data-testid="supplement-reading"]')).toHaveCount(1);

    // 重复提交：仍只保留一条补记
    await pageB.goto(`${BASE}#/form`);
    await pageB.locator("#supplement-panel").evaluate((el) => (el.open = true));
    await pageB.fill("#supplement-lookup", process.env.E2E_LOGNO);
    await pageB.click("#supplement-lookup-btn");
    await pageB.fill("#supplement-reading", "19");
    await pageB.fill("#supplement-note", "网络重发的补记");
    await pageB.click('[data-testid="supplement-submit"]');
    await pageB.goto(`${BASE}#/readings`);
    await expect(pageB.locator('[data-testid="supplement-reading"]')).toHaveCount(1);

    // 交班待办随补记更新
    await pageB.goto(`${BASE}#/handover`);
    await expect(pageB.locator('[data-testid="handover-row"] small')).toContainText("补记 19厘米");
  });

  test("接班人凭提交编号抄录后，旧窗口才退出", async () => {
    const pageC = await newPage(context);
    await pageC.goto(`${BASE}#/handover`);
    await pageC.fill("#transcribe-submission", process.env.E2E_SUBMISSION);
    await pageC.click('[data-testid="transcribe-btn"]');
    await expect(pageC.locator('[data-testid="handover-row"] small')).toContainText("已抄录");

    // 重复抄录幂等
    await pageC.fill("#transcribe-submission", process.env.E2E_SUBMISSION);
    await pageC.click('[data-testid="transcribe-btn"]');
    await expect(pageC.locator("#status")).toContainText("已抄录过");
    await expect(pageC.locator('[data-testid="handover-row"]')).toHaveCount(1);
    await pageC.close();

    // 持有同一份观察的旧窗口（A）收到通知并退出编辑
    await pageA.goto(`${BASE}#/form`);
    await expect(pageA.locator('[data-testid="retired-banner"]')).toBeVisible();
    await expect(pageA.locator("#submit")).toBeDisabled();
  });

  test("新窗口返回表单进入自己的草稿，与已登记17厘米分开", async () => {
    const pageD = await newPage(context);
    await pageD.fill("#site", "西坡三号样点");
    await pageD.fill("#note", "另一班次自己的观察");
    await pageD.fill("#reading", "22");
    await pageD.waitForTimeout(60);
    await pageD.reload();
    await expect(pageD.locator("#site")).toHaveValue("西坡三号样点");
    await expect(pageD.locator("#reading")).toHaveValue("22");

    await pageD.click('[data-testid="submit-observation"]');
    await pageD.goto(`${BASE}#/readings`);
    await expect(pageD.locator('[data-testid="reading-row"]')).toHaveCount(2);
    const rows = pageD.locator('[data-testid="reading-row"] strong');
    await expect(rows.nth(0)).toContainText("22厘米");
    await expect(rows.nth(1)).toContainText("17厘米");
  });

  test("离线状态下整页刷新，详情页仍按原编号查回（Service Worker + IndexedDB）", async () => {
    const pageE = await newPage(context);
    await pageE.waitForFunction(
      async () => (await navigator.serviceWorker.ready) && true,
      null,
      { timeout: 10000 },
    );
    const targetId = await pageE.evaluate(async () => {
      const store = await import("/desk/store.js");
      const rows = await store.listObservations();
      return rows.find((row) => row.reading === "17").id;
    });

    await context.setOffline(true);
    await pageE.goto(`${BASE}#/detail/${targetId}`);
    await pageE.reload();
    await expect(pageE.locator('[data-testid="detail-log-no"]')).toContainText(process.env.E2E_LOGNO);
    await expect(pageE.locator('[data-testid="detail-reading"]')).toContainText("17厘米");
    await expect(pageE.locator('[data-testid="detail-basis"]')).toContainText(process.env.E2E_SUBMISSION);
    await context.setOffline(false);
  });
});
