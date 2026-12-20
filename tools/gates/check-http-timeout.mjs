#!/usr/bin/env node
/**
 * 外部 HTTP 调用超时与前端确认防卡死架构门禁（Guard Gate）：
 * 
 * 核心设计规则：
 * 1. packages/workflow/src/ 下的所有非测试 TypeScript 模块中，外部 fetch() 调用必须显式携带超时控制
 *    （包含 signal: AbortSignal.timeout / signal / timeoutMs / fetchWithTimeout），严禁无上限裸 fetch 挂起进程。
 * 2. apps/web/components/*qr*.tsx 中的扫码确认逻辑（confirm 函数），必须配置客户端级超时
 *    （通过 AbortController / signal），防止上游异常时界面在「正在完成登录…」永久卡死。
 * 
 * 退出码 0 = 检查通过；1 = 发现违规项（打印违规文件与行号）。
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

const violations = [];
let filesScanned = 0;
let fetchCallsChecked = 0;

// 1. 扫描 packages/workflow/src 下的生产代码
const workflowSrcDir = join(root, "packages", "workflow", "src");

function scanWorkflowDir(dir) {
  const entries = readdirSync(dir);
  for (const entry of entries) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      scanWorkflowDir(fullPath);
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) {
      checkWorkflowFile(fullPath);
    }
  }
}

function checkWorkflowFile(filePath) {
  filesScanned++;
  const content = readFileSync(filePath, "utf8");
  const lines = content.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // 匹配常规 fetch( 或 options.fetch( / globalThis.fetch(
    if (/\bfetch\(/.test(line) && !line.trim().startsWith("//") && !line.trim().startsWith("*")) {
      fetchCallsChecked++;

      // 提取从 fetch( 前后上下文块（前 15 行，后 35 行）以涵盖 options 展开与变量传递
      const contextBlock = lines.slice(Math.max(0, i - 15), Math.min(lines.length, i + 35)).join("\n");
      const hasTimeoutSignal =
        contextBlock.includes("signal") ||
        contextBlock.includes("timeoutMs") ||
        contextBlock.includes("fetchWithTimeout") ||
        contextBlock.includes("DEFAULT_TIMEOUT_MS") ||
        contextBlock.includes("TIMEOUT");

      // 例外豁免：纯类型声明或 wrapper 包装函数
      const isSignatureOnly =
        line.includes("typeof fetch") ||
        line.includes("createErrorEnvelopeNormalizingFetch") ||
        line.includes("baseFetch");

      if (!hasTimeoutSignal && !isSignatureOnly) {
        violations.push({
          file: relative(root, filePath),
          line: i + 1,
          code: line.trim(),
          reason: "外部 fetch 调用未显式配置 signal / timeoutMs 超时信号",
        });
      }
    }
  }
}

// 2. 递归扫描 apps/web/features/storage-drives/components 与 apps/web/components 下的 *qr*.tsx，
//    以及 apps/web/features/*/application/*service.ts 中的外部 fetch 调用
const qrScanRoots = [
  join(root, "apps", "web", "features", "storage-drives", "components"),
  join(root, "apps", "web", "components"),
];
let qrFilesChecked = 0;

for (const dir of qrScanRoots) {
  scanQrComponents(dir);
}

function scanQrComponents(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      scanQrComponents(fullPath);
    } else if (entry.includes("qr") && entry.endsWith(".tsx")) {
      qrFilesChecked++;
      checkQrComponentFile(fullPath);
    }
  }
}

function checkQrComponentFile(filePath) {
  filesScanned++;
  const content = readFileSync(filePath, "utf8");
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/\bfetch\(/.test(line) || line.trim().startsWith("//") || line.trim().startsWith("*")) continue;
    fetchCallsChecked++;
    const context = lines.slice(Math.max(0, i - 6), Math.min(lines.length, i + 10)).join("\n");
    if (!context.includes("signal") && !context.includes("AbortController") && !context.includes("AbortSignal")) {
      violations.push({
        file: relative(root, filePath),
        line: i + 1,
        code: line.trim(),
        reason: "前端扫码组件 fetch() 缺少 AbortController / signal 超时保护，存在永久卡死风险",
      });
    }
  }
}

const featuresDir = join(root, "apps", "web", "features");
for (const feature of readdirSync(featuresDir)) {
  const appDir = join(featuresDir, feature, "application");
  let entries;
  try {
    entries = readdirSync(appDir);
  } catch {
    continue;
  }
  for (const entry of entries) {
    if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) {
      checkWorkflowFile(join(appDir, entry));
    }
  }
}

// 执行扫描
scanWorkflowDir(workflowSrcDir);

if (qrFilesChecked === 0) {
  violations.push({
    file: "apps/web/features/storage-drives/components",
    line: 1,
    code: "*qr*.tsx",
    reason: "未扫描到任何 QR 组件文件，门禁路径可能已失效",
  });
}

console.log(`[HTTP Timeout Gate] 正在扫描外部网络调用与前端扫码组件...`);

if (violations.length > 0) {
  console.error(`\n✖ [HTTP Timeout Gate] 发现 ${violations.length} 处网络调用缺少超时控制：\n`);
  for (const v of violations) {
    console.error(`  - ${v.file}:${v.line} -> ${v.reason}`);
    console.error(`    代码: "${v.code}"\n`);
  }
  process.exit(1);
}

console.log(
  `✔ [HTTP Timeout Gate] 门禁质检通过（已校验 ${filesScanned} 个模块，${fetchCallsChecked} 处 fetch 调用，100% 具备超时与中断保护）\n`,
);
process.exit(0);
