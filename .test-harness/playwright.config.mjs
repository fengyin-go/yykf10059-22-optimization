import { defineConfig } from "@playwright/test";

// 免 root 解包的 Debian 运行库目录，供容器内的 headless shell 加载
const libPath = [
  "/workspace/.test-harness/syslib/usr/lib/aarch64-linux-gnu",
  "/workspace/.test-harness/syslib/lib/aarch64-linux-gnu",
  process.env.LD_LIBRARY_PATH || "",
]
  .filter(Boolean)
  .join(":");

export default defineConfig({
  testDir: ".",
  testMatch: /e2e\.test\.mjs/,
  timeout: 30000,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    headless: true,
    launchOptions: {
      env: { ...process.env, LD_LIBRARY_PATH: libPath },
    },
  },
});
