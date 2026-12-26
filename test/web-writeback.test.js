import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import ExcelJS from "exceljs";
import { newDb } from "pg-mem";

import { FileStore } from "../dist/db/file.js";
import { MemoryStore } from "../dist/db/memory.js";
import { PostgresStore } from "../dist/db/postgres.js";
import { FileLockTimeoutError, withFileLock } from "../dist/web/lock.js";
import { ensureWorkbookCopy, workbookCopyPath, WorkbookCopyError } from "../dist/web/workbook.js";
import { SYSTEM_COLUMNS, WritebackError, writebackWorkbook } from "../dist/web/writeback.js";
import { findUnsupportedParts, lostParts } from "../dist/web/xlsx-parts.js";

const SYSTEM_HEADERS = [
  "建议｜脚本文件",
  "建议｜关键预期",
  "执行｜结果",
  "执行｜设备与系统",
  "执行｜安装包",
  "执行｜开始时间",
  "执行｜结束时间",
  "执行｜traceId"
];

const BASE_HEADERS = ["用例编号", "用例名", "步骤"];

function cellText(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value.richText)) return value.richText.map((part) => part.text).join("");
  if (value.result !== undefined && value.result !== null) return cellText(value.result);
  if (typeof value.text === "string") return value.text;
  return "";
}

async function tempDir(t, prefix = "aos-web-writeback-") {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  if (t) t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function sha256(filePath) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

async function writeWorkbook(
  filePath,
  { headers, rows = [], sheetName = "用例", headerRow = 1, merges = [], formulas = [] } = {}
) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName);
  for (let index = 1; index < headerRow; index += 1) sheet.addRow([`标题行 ${index}`]);
  sheet.addRow(headers);
  for (const row of rows) sheet.addRow(row);
  for (const range of merges) sheet.mergeCells(range);
  for (const entry of formulas) {
    sheet.getCell(entry.ref).value = { formula: entry.formula, result: entry.result };
  }
  await workbook.xlsx.writeFile(filePath);
  return filePath;
}

async function readSheet(filePath, sheetName = "用例") {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const sheet = workbook.getWorksheet(sheetName);
  assert.ok(sheet, `工作表不存在：${sheetName}`);
  return sheet;
}

/** 手搓最小 ZIP（store 模式、CRC 置 0）：只用于 parts 预检测试，不需要能被 exceljs 解析。 */
function buildZip(entries) {
  const names = Object.keys(entries);
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const name of names) {
    const nameBuf = Buffer.from(name, "utf8");
    const data = Buffer.isBuffer(entries[name])
      ? entries[name]
      : Buffer.from(entries[name], "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(names.length, 8);
  eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

async function mutateWorkbook(filePath, mutate, sheetName = "用例") {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const sheet = workbook.getWorksheet(sheetName);
  assert.ok(sheet, `工作表不存在：${sheetName}`);
  await mutate(workbook, sheet);
  await workbook.xlsx.writeFile(filePath);
}

function headerValues(sheet, headerRow = 1) {
  return sheet.getRow(headerRow).values.slice(1).map(cellText);
}

function columnOfHeader(sheet, header, headerRow = 1) {
  return headerValues(sheet, headerRow).findIndex((value) => value === header) + 1;
}

function rowOfCaseId(sheet, caseId, caseIdColumn, headerRow = 1) {
  for (let rowNumber = headerRow + 1; rowNumber <= sheet.rowCount; rowNumber += 1) {
    const value = cellText(sheet.getRow(rowNumber).getCell(caseIdColumn).value).trim();
    if (value === caseId) return rowNumber;
  }
  return null;
}

/**
 * 调用方视角的 journal 适配器：按「用例编号 + 列 key」读 store 的最新系统写入
 * （单元格地址会随插入/删除行漂移，不能用 cellRef 判定归属）。`record` 写 journal。
 */
function journalFor(
  store,
  { rootPath, assetId, sheetName = "用例" }
) {
  return {
    async last(caseId, key) {
      const record = await store.lastExcelWritebackByCellKey(
        rootPath,
        assetId,
        sheetName,
        caseId,
        key
      );
      return record ? record.value : null;
    },
    async record(result, jobId = "job-1") {
      for (const cell of result.writtenCells) {
        await store.recordExcelWriteback({
          rootPath,
          assetId,
          sheetName,
          jobId,
          caseId: cell.caseId,
          columnKey: cell.key,
          cellRef: cell.cellRef,
          value: cell.value,
          actor: "alice"
        });
      }
    }
  };
}

function isWritebackError(code) {
  return (error) => {
    assert.ok(error instanceof WritebackError, `expected WritebackError, got ${error}`);
    assert.equal(error.code, code, error.message);
    return true;
  };
}

test("ensureWorkbookCopy：复制原件、重复调用不覆盖副本、原件 sha 不变、同路径拒绝", async (t) => {
  const workspace = await tempDir(t);
  const rootPath = path.join(workspace, "acme");
  const original = path.join(rootPath, "cases.xlsx");
  await writeWorkbook(original, {
    headers: ["用例编号", "步骤"],
    rows: [["TC-1", "1. 打开"]]
  });
  const originalSha = await sha256(original);

  const copyPath = workbookCopyPath(rootPath, "asset-1");
  assert.equal(copyPath, path.join(rootPath, ".artemis", "web", "workbook", "asset-1.xlsx"));

  await ensureWorkbookCopy(original, copyPath);
  assert.equal(await sha256(copyPath), originalSha);

  await mutateWorkbook(copyPath, (_workbook, sheet) => {
    sheet.getCell("A3").value = "副本内的人工修改";
  });
  await ensureWorkbookCopy(original, copyPath);
  assert.equal((await readSheet(copyPath)).getCell("A3").value, "副本内的人工修改");
  assert.equal(await sha256(original), originalSha);

  await assert.rejects(
    () => ensureWorkbookCopy(original, original),
    (error) => {
      assert.ok(error instanceof WorkbookCopyError, `expected WorkbookCopyError, got ${error}`);
      assert.equal(error.code, "same-path");
      return true;
    }
  );
  await assert.rejects(() =>
    ensureWorkbookCopy(path.join(rootPath, "missing.xlsx"), path.join(rootPath, "other-copy.xlsx"))
  );
});

test("首次写回：8 列按序追加在用例编号锚点右侧，值写入对应行，原件 sha 不变", async (t) => {
  const workspace = await tempDir(t);
  const rootPath = path.join(workspace, "acme");
  const original = path.join(rootPath, "cases.xlsx");
  await writeWorkbook(original, {
    headers: BASE_HEADERS,
    rows: [
      ["TC-1", "登录成功", "1. 打开应用"],
      ["TC-2", "退出登录", "2. 点击退出"]
    ]
  });
  const originalSha = await sha256(original);
  const copyPath = workbookCopyPath(rootPath, "asset-1");
  await ensureWorkbookCopy(original, copyPath);
  const copyShaBefore = await sha256(copyPath);

  await mutateWorkbook(copyPath, (_workbook, sheet) => {
    sheet.getCell("M2").value = "游离数据";
  });
  const copyShaWithStray = await sha256(copyPath);

  const store = new MemoryStore();
  const journal = journalFor(store, { rootPath, assetId: "asset-1", workbookPath: copyPath });
  const result = await writebackWorkbook({
    workbookPath: copyPath,
    assetId: "asset-1",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [
      {
        caseId: "TC-1",
        values: {
          result: "FAIL",
          device: "Pixel 8 / Android 15",
          traceId: "trace-1"
        }
      },
      { caseId: "TC-2", values: { result: "PASS" } }
    ],
    lastSystemValue: journal.last
  });

  assert.equal(result.written, 4);
  assert.equal(result.skipped, 0);
  assert.equal(result.failed, 0);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.columns, SYSTEM_HEADERS);
  assert.equal(result.writtenCells.length, 4);
  assert.deepEqual(
    result.writtenCells.map((cell) => `${cell.key}=${cell.cellRef}`),
    ["result=用例!F2", "device=用例!G2", "traceId=用例!K2", "result=用例!F3"]
  );

  const sheet = await readSheet(copyPath);
  assert.deepEqual(headerValues(sheet).slice(3, 11), SYSTEM_HEADERS);
  assert.equal(headerValues(sheet)[2], "步骤");
  assert.equal(headerValues(sheet).length, 11);
  assert.equal(cellText(sheet.getCell("M2").value), "游离数据");
  assert.equal(cellText(sheet.getCell("F2").value), "FAIL");
  assert.equal(cellText(sheet.getCell("G2").value), "Pixel 8 / Android 15");
  assert.equal(cellText(sheet.getCell("K2").value), "trace-1");
  assert.equal(cellText(sheet.getCell("F3").value), "PASS");
  assert.equal(cellText(sheet.getCell("D2").value), "");
  assert.equal(cellText(sheet.getCell("A2").value), "TC-1");
  assert.equal(cellText(sheet.getCell("B2").value), "登录成功");

  assert.equal(await sha256(original), originalSha);
  assert.notEqual(await sha256(copyPath), copyShaWithStray);
  assert.notEqual(copyShaWithStray, copyShaBefore);
});

test("二次写回：系统格可刷新，人工改过的系统格冻结并告警", async (t) => {
  const workspace = await tempDir(t);
  const rootPath = path.join(workspace, "acme");
  const copyPath = path.join(rootPath, ".artemis", "web", "workbook", "asset-1.xlsx");
  await writeWorkbook(copyPath, {
    headers: BASE_HEADERS,
    rows: [
      ["TC-1", "登录成功", "1. 打开应用"],
      ["TC-2", "退出登录", "2. 点击退出"]
    ]
  });

  const store = new MemoryStore();
  const journal = journalFor(store, { rootPath, assetId: "asset-1", workbookPath: copyPath });
  const first = await writebackWorkbook({
    workbookPath: copyPath,
    assetId: "asset-1",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [
      { caseId: "TC-1", values: { result: "FAIL", device: "Pixel 8" } },
      { caseId: "TC-2", values: { result: "PASS" } }
    ],
    lastSystemValue: journal.last
  });
  assert.equal(first.written, 3);
  await journal.record(first);
  assert.equal(await journal.last("TC-1", "result"), "FAIL");

  await mutateWorkbook(copyPath, (_workbook, sheet) => {
    sheet.getCell("F2").value = "人工";
  });

  const second = await writebackWorkbook({
    workbookPath: copyPath,
    assetId: "asset-1",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [
      { caseId: "TC-1", values: { result: "PASS" } },
      { caseId: "TC-2", values: { result: "FAIL" } }
    ],
    lastSystemValue: journal.last
  });
  assert.equal(second.written, 1);
  assert.equal(second.skipped, 1);
  assert.equal(second.failed, 0);
  assert.equal(second.warnings.length, 1);
  assert.match(second.warnings[0], /人工/);

  const sheet = await readSheet(copyPath);
  assert.equal(cellText(sheet.getCell("F2").value), "人工");
  assert.equal(cellText(sheet.getCell("F3").value), "FAIL");

  await journal.record(second);
  assert.equal(await journal.last("TC-2", "result"), "FAIL");
  assert.equal(await journal.last("TC-1", "result"), "FAIL");
});

test("人工清空系统格不回填；空且无 journal 的格子照常写", async (t) => {
  const workspace = await tempDir(t);
  const rootPath = path.join(workspace, "acme");
  const copyPath = path.join(rootPath, ".artemis", "web", "workbook", "asset-1.xlsx");
  await writeWorkbook(copyPath, {
    headers: BASE_HEADERS,
    rows: [
      ["TC-1", "登录成功", "1. 打开应用"],
      ["TC-2", "退出登录", "2. 点击退出"]
    ]
  });

  const store = new MemoryStore();
  const journal = journalFor(store, { rootPath, assetId: "asset-1", workbookPath: copyPath });
  const first = await writebackWorkbook({
    workbookPath: copyPath,
    assetId: "asset-1",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [{ caseId: "TC-1", values: { result: "FAIL" } }],
    lastSystemValue: journal.last
  });
  assert.equal(first.written, 1);
  await journal.record(first);

  await mutateWorkbook(copyPath, (_workbook, sheet) => {
    sheet.getCell("F2").value = null;
    sheet.addRow(["TC-3", "新增用例", "3. 步骤"]);
  });

  const second = await writebackWorkbook({
    workbookPath: copyPath,
    assetId: "asset-1",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [
      { caseId: "TC-1", values: { result: "PASS" } },
      { caseId: "TC-3", values: { result: "PASS" } }
    ],
    lastSystemValue: journal.last
  });
  assert.equal(second.written, 1);
  assert.equal(second.skipped, 1);
  assert.equal(second.warnings.length, 1);
  assert.match(second.warnings[0], /清空/);

  const sheet = await readSheet(copyPath);
  assert.equal(cellText(sheet.getCell("F2").value), "");
  assert.equal(cellText(sheet.getCell("F4").value), "PASS");
});

test("锚定只看表头行：游离数据列不参与锚定也不被覆盖；锚点左侧不动", async (t) => {
  const workspace = await tempDir(t);
  const rootPath = path.join(workspace, "acme");

  const strayHeaderPath = path.join(rootPath, "stray-header", "cases.xlsx");
  await writeWorkbook(strayHeaderPath, {
    headers: ["用例编号", "用例名", "", "步骤"],
    rows: [["TC-1", "登录成功", "游离数据", "1. 打开应用"]]
  });
  await mutateWorkbook(strayHeaderPath, (_workbook, sheet) => {
    sheet.getCell("E2").value = "人工游离";
  });
  const store = new MemoryStore();
  const strayJournal = journalFor(store, {
    rootPath,
    assetId: "asset-stray",
    workbookPath: strayHeaderPath
  });
  const strayResult = await writebackWorkbook({
    workbookPath: strayHeaderPath,
    assetId: "asset-stray",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [
      { caseId: "TC-1", values: { scriptFile: "scripts/login.maestro.yaml", result: "PASS" } }
    ],
    lastSystemValue: strayJournal.last
  });
  assert.equal(strayResult.written, 1);
  assert.equal(strayResult.skipped, 1);
  const straySheet = await readSheet(strayHeaderPath);
  assert.deepEqual(headerValues(straySheet).slice(4, 12), SYSTEM_HEADERS);
  assert.equal(cellText(straySheet.getCell("C2").value), "游离数据");
  assert.equal(cellText(straySheet.getCell("D2").value), "1. 打开应用");
  assert.equal(cellText(straySheet.getCell("E2").value), "人工游离");
  assert.equal(cellText(straySheet.getCell("G2").value), "PASS");

  const offsetPath = path.join(rootPath, "offset-anchor", "cases.xlsx");
  await writeWorkbook(offsetPath, {
    headers: ["模块", "用例编号", "用例名", "步骤"],
    rows: [["登录", "TC-1", "登录成功", "1. 打开应用"]]
  });
  const offsetJournal = journalFor(store, {
    rootPath,
    assetId: "asset-offset",
    workbookPath: offsetPath
  });
  const offsetResult = await writebackWorkbook({
    workbookPath: offsetPath,
    assetId: "asset-offset",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [{ caseId: "TC-1", values: { result: "PASS" } }],
    lastSystemValue: offsetJournal.last
  });
  assert.equal(offsetResult.written, 1);
  const offsetSheet = await readSheet(offsetPath);
  assert.equal(cellText(offsetSheet.getCell("A1").value), "模块");
  assert.equal(cellText(offsetSheet.getCell("A2").value), "登录");
  assert.deepEqual(headerValues(offsetSheet).slice(4, 12), SYSTEM_HEADERS);
  assert.equal(cellText(offsetSheet.getCell("G2").value), "PASS");
});

test("合并单元格/公式：目标格跳过并告警，锚点/系统表头与合并区重叠时抛错", async (t) => {
  const workspace = await tempDir(t);
  const rootPath = path.join(workspace, "acme");
  const store = new MemoryStore();

  const formulaPath = path.join(rootPath, "formula", "cases.xlsx");
  await writeWorkbook(formulaPath, {
    headers: ["用例编号", "执行｜结果"],
    rows: [
      ["TC-1", null],
      ["TC-2", null]
    ],
    formulas: [{ ref: "B2", formula: "1+1", result: "2" }]
  });
  const formulaJournal = journalFor(store, {
    rootPath,
    assetId: "asset-formula",
    workbookPath: formulaPath
  });
  const formulaResult = await writebackWorkbook({
    workbookPath: formulaPath,
    assetId: "asset-formula",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [
      { caseId: "TC-1", values: { result: "PASS" } },
      { caseId: "TC-2", values: { result: "PASS" } }
    ],
    lastSystemValue: formulaJournal.last
  });
  assert.equal(formulaResult.written, 1);
  assert.equal(formulaResult.skipped, 1);
  assert.match(formulaResult.warnings[0], /公式/);
  const formulaSheet = await readSheet(formulaPath);
  assert.equal(formulaSheet.getCell("B2").formula, "1+1");
  assert.equal(cellText(formulaSheet.getCell("B3").value), "PASS");
  assert.deepEqual(headerValues(formulaSheet).slice(0, 2), ["用例编号", "执行｜结果"]);
  assert.deepEqual(headerValues(formulaSheet).slice(2, 9), [
    "建议｜脚本文件",
    "建议｜关键预期",
    "执行｜设备与系统",
    "执行｜安装包",
    "执行｜开始时间",
    "执行｜结束时间",
    "执行｜traceId"
  ]);

  const mergedTargetPath = path.join(rootPath, "merged-target", "cases.xlsx");
  await writeWorkbook(mergedTargetPath, {
    headers: ["用例编号", "执行｜结果"],
    rows: [
      ["TC-1", null],
      ["TC-2", null]
    ],
    merges: ["B2:B3"]
  });
  const mergedTargetSha = await sha256(mergedTargetPath);
  const mergedTargetJournal = journalFor(store, {
    rootPath,
    assetId: "asset-merged-target",
    workbookPath: mergedTargetPath
  });
  const mergedTargetResult = await writebackWorkbook({
    workbookPath: mergedTargetPath,
    assetId: "asset-merged-target",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [
      { caseId: "TC-1", values: { result: "PASS" } },
      { caseId: "TC-2", values: { result: "PASS" } }
    ],
    lastSystemValue: mergedTargetJournal.last
  });
  assert.equal(mergedTargetResult.written, 0);
  assert.equal(mergedTargetResult.skipped, 2);
  assert.equal(mergedTargetResult.warnings.length, 2);
  assert.ok(mergedTargetResult.warnings.every((warning) => /合并/.test(warning)));
  assert.equal(await sha256(mergedTargetPath), mergedTargetSha);

  const mergedAnchorPath = path.join(rootPath, "merged-anchor", "cases.xlsx");
  await writeWorkbook(mergedAnchorPath, {
    headers: ["用例编号", "用例名", "步骤"],
    rows: [["TC-1", "登录成功", "1. 打开应用"]],
    merges: ["A1:B1"]
  });
  const mergedAnchorSha = await sha256(mergedAnchorPath);
  await assert.rejects(
    () =>
      writebackWorkbook({
        workbookPath: mergedAnchorPath,
        assetId: "asset-merged-anchor",
        sheetName: "用例",
        caseIdHeader: "用例编号",
        rows: [{ caseId: "TC-1", values: { result: "PASS" } }],
        lastSystemValue: async () => null
      }),
    isWritebackError("merged-header")
  );
  assert.equal(await sha256(mergedAnchorPath), mergedAnchorSha);

  const mergedSystemPath = path.join(rootPath, "merged-system", "cases.xlsx");
  await writeWorkbook(mergedSystemPath, {
    headers: ["用例编号", "执行｜结果", "备注"],
    rows: [["TC-1", null, null]],
    merges: ["B1:C1"]
  });
  await assert.rejects(
    () =>
      writebackWorkbook({
        workbookPath: mergedSystemPath,
        assetId: "asset-merged-system",
        sheetName: "用例",
        caseIdHeader: "用例编号",
        rows: [{ caseId: "TC-1", values: { result: "PASS" } }],
        lastSystemValue: async () => null
      }),
    isWritebackError("merged-header")
  );
});

test("withFileLock：互斥串行、超时抛错、finally 释放锁文件", async (t) => {
  const dir = await tempDir(t);
  const lockPath = path.join(dir, "nested", "writeback.lock");

  let active = 0;
  let maxActive = 0;
  const order = [];
  const task = (name) =>
    withFileLock(lockPath, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(`${name}:start`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push(`${name}:end`);
      active -= 1;
      return name;
    });

  const results = await Promise.all([task("a"), task("b")]);
  assert.deepEqual(results, ["a", "b"]);
  assert.equal(maxActive, 1);
  assert.equal(order.length, 4);
  await assert.rejects(() => access(lockPath));

  await withFileLock(lockPath, async () => {
    await assert.rejects(
      () => withFileLock(lockPath, async () => undefined, { timeoutMs: 30, pollMs: 5 }),
      FileLockTimeoutError
    );
  });
  await assert.rejects(() => access(lockPath));

  await assert.rejects(
    () =>
      withFileLock(lockPath, async () => {
        throw new Error("boom");
      }),
    /boom/
  );
  await assert.rejects(() => access(lockPath));
});

test("withFileLock：SIGKILL 遗留的 PID 锁不再等满 30s", async (t) => {
  const dir = await tempDir(t);
  const lockPath = path.join(dir, "stale.lock");
  const moduleUrl = new URL("../dist/web/lock.js", import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { withFileLock } from ${JSON.stringify(moduleUrl)};
await withFileLock(process.argv[1], async () => {
  process.stdout.write("locked\\n");
  setInterval(() => {}, 1000);
  await new Promise(() => {});
});`,
      lockPath
    ],
    { stdio: ["ignore", "pipe", "inherit"] }
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("child did not acquire lock")), 10_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("locked")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`child exited early: ${String(code)}`));
    });
  });
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  await access(lockPath);
  const started = Date.now();
  const value = await withFileLock(lockPath, async () => "recovered", {
    timeoutMs: 2_000,
    pollMs: 10
  });
  assert.equal(value, "recovered");
  assert.ok(Date.now() - started < 2_000);
  await assert.rejects(() => access(lockPath));
});

test("并发写回：同一 lock 串行，系统列不重复、文件可重新打开", async (t) => {
  const workspace = await tempDir(t);
  const rootPath = path.join(workspace, "acme");
  const copyPath = path.join(rootPath, ".artemis", "web", "workbook", "asset-1.xlsx");
  await writeWorkbook(copyPath, {
    headers: BASE_HEADERS,
    rows: [
      ["TC-1", "登录成功", "1. 打开应用"],
      ["TC-2", "退出登录", "2. 点击退出"]
    ]
  });

  const store = new MemoryStore();
  const journal = journalFor(store, { rootPath, assetId: "asset-1", workbookPath: copyPath });
  const lockPath = path.join(rootPath, ".artemis", "web", "workbook", "asset-1.lock");

  const run = (row) =>
    withFileLock(lockPath, async () => {
      const result = await writebackWorkbook({
        workbookPath: copyPath,
        assetId: "asset-1",
        sheetName: "用例",
        caseIdHeader: "用例编号",
        rows: [row],
        lastSystemValue: journal.last
      });
      await journal.record(result);
      return result;
    });

  const [first, second] = await Promise.all([
    run({ caseId: "TC-1", values: { result: "FAIL" } }),
    run({ caseId: "TC-2", values: { result: "PASS" } })
  ]);
  assert.equal(first.written, 1);
  assert.equal(second.written, 1);

  const sheet = await readSheet(copyPath);
  const headers = headerValues(sheet);
  for (const header of SYSTEM_HEADERS) {
    assert.equal(headers.filter((value) => value === header).length, 1, `表头重复：${header}`);
  }
  assert.deepEqual(headers.slice(3, 11), SYSTEM_HEADERS);
  assert.equal(cellText(sheet.getCell("F2").value), "FAIL");
  assert.equal(cellText(sheet.getCell("F3").value), "PASS");
  await assert.rejects(() => access(lockPath));
});

test("未知用例编号/空值不写、不改文件；缺锚点/缺表/坏文件显式报错；支持 headerRow", async (t) => {
  const workspace = await tempDir(t);
  const rootPath = path.join(workspace, "acme");
  const copyPath = path.join(rootPath, ".artemis", "web", "workbook", "asset-1.xlsx");
  await writeWorkbook(copyPath, {
    headers: BASE_HEADERS,
    rows: [["TC-1", "登录成功", "1. 打开应用"]]
  });
  const store = new MemoryStore();
  const journal = journalFor(store, { rootPath, assetId: "asset-1", workbookPath: copyPath });
  const shaBefore = await sha256(copyPath);

  const result = await writebackWorkbook({
    workbookPath: copyPath,
    assetId: "asset-1",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [
      { caseId: "TC-404", values: { result: "FAIL" } },
      { caseId: "TC-1", values: { result: "" } },
      { caseId: "TC-1", values: { traceId: undefined } }
    ],
    lastSystemValue: journal.last
  });
  assert.equal(result.written, 0);
  assert.equal(result.skipped, 2);
  assert.equal(result.failed, 0);
  assert.match(result.warnings[0], /TC-404/);
  assert.match(result.warnings[1], /重复/);
  assert.equal(await sha256(copyPath), shaBefore);

  const journalFailure = await writebackWorkbook({
    workbookPath: copyPath,
    assetId: "asset-1",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [{ caseId: "TC-1", values: { result: "PASS" } }],
    lastSystemValue: async () => {
      throw new Error("journal down");
    }
  });
  assert.equal(journalFailure.written, 0);
  assert.equal(journalFailure.skipped, 0);
  assert.equal(journalFailure.failed, 1);
  assert.match(journalFailure.warnings[0], /读取写回日志失败/);
  assert.equal(await sha256(copyPath), shaBefore);

  await assert.rejects(
    () =>
      writebackWorkbook({
        workbookPath: copyPath,
        assetId: "asset-1",
        sheetName: "用例",
        caseIdHeader: "用例编号X",
        rows: [],
        lastSystemValue: async () => null
      }),
    isWritebackError("case-id-header-not-found")
  );
  await assert.rejects(
    () =>
      writebackWorkbook({
        workbookPath: copyPath,
        assetId: "asset-1",
        sheetName: "用例",
        caseIdHeader: "   ",
        rows: [],
        lastSystemValue: async () => null
      }),
    isWritebackError("invalid-case-id-header")
  );
  await assert.rejects(
    () =>
      writebackWorkbook({
        workbookPath: copyPath,
        assetId: "asset-1",
        sheetName: "不存在的表",
        caseIdHeader: "用例编号",
        rows: [],
        lastSystemValue: async () => null
      }),
    isWritebackError("sheet-not-found")
  );

  const corruptPath = path.join(rootPath, "corrupt.xlsx");
  await writeFile(corruptPath, "not a workbook", "utf8");
  await assert.rejects(
    () =>
      writebackWorkbook({
        workbookPath: corruptPath,
        assetId: "asset-corrupt",
        sheetName: "用例",
        caseIdHeader: "用例编号",
        rows: [],
        lastSystemValue: async () => null
      }),
    isWritebackError("invalid-workbook")
  );

  const headerRowPath = path.join(rootPath, "header-row", "cases.xlsx");
  await writeWorkbook(headerRowPath, {
    headerRow: 2,
    headers: BASE_HEADERS,
    rows: [["TC-1", "登录成功", "1. 打开应用"]]
  });
  const headerRowJournal = journalFor(store, {
    rootPath,
    assetId: "asset-header-row",
    workbookPath: headerRowPath,
    headerRow: 2
  });
  const headerRowResult = await writebackWorkbook({
    workbookPath: headerRowPath,
    assetId: "asset-header-row",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    headerRow: 2,
    rows: [{ caseId: "TC-1", values: { result: "PASS" } }],
    lastSystemValue: headerRowJournal.last
  });
  assert.equal(headerRowResult.written, 1);
  const headerRowSheet = await readSheet(headerRowPath);
  assert.deepEqual(headerValues(headerRowSheet, 2).slice(3, 11), SYSTEM_HEADERS);
  assert.equal(cellText(headerRowSheet.getCell("F3").value), "PASS");
  assert.equal(cellText(headerRowSheet.getCell("A1").value), "标题行 1");
});

test("MemoryStore journal：追加写、按 cellRef 取最后一条、项目/资产隔离", async () => {
  const store = new MemoryStore();
  const rootPath = "/w/acme";
  const first = await store.recordExcelWriteback({
    rootPath,
    assetId: "asset-1",
    sheetName: "用例",
    jobId: "job-1",
    caseId: "TC-1",
    columnKey: "result",
    cellRef: "用例!F2",
    value: "FAIL",
    actor: "alice",
    writtenAt: "2026-10-28T10:00:00.000Z"
  });
  assert.equal(first.projectId, null);
  assert.equal(first.jobId, "job-1");
  assert.equal(first.actor, "alice");
  assert.equal(first.writtenAt, "2026-10-28T10:00:00.000Z");

  const second = await store.recordExcelWriteback({
    rootPath,
    assetId: "asset-1",
    sheetName: "用例",
    caseId: "TC-1",
    columnKey: "result",
    cellRef: "用例!F2",
    value: "PASS",
    writtenAt: "2026-10-28T11:00:00.000Z"
  });
  await store.recordExcelWriteback({
    rootPath,
    assetId: "asset-1",
    sheetName: "用例",
    caseId: "TC-2",
    columnKey: "result",
    cellRef: "用例!F3",
    value: "PASS"
  });

  assert.equal((await store.lastExcelWriteback(rootPath, "asset-1", "用例!F2")).value, "PASS");
  assert.equal((await store.lastExcelWriteback(rootPath, "asset-1", "用例!F2")).id, second.id);
  assert.equal((await store.lastExcelWriteback(rootPath, "asset-1", "用例!F3")).value, "PASS");
  assert.equal(await store.lastExcelWriteback(rootPath, "asset-1", "用例!F9"), null);
  assert.equal(await store.lastExcelWriteback(rootPath, "asset-2", "用例!F2"), null);
  assert.equal(await store.lastExcelWriteback("/w/other", "asset-1", "用例!F2"), null);

  // 按 caseId+columnKey 取最新（行插入导致 cellRef 漂移时仍能定位归属）。
  const moved = await store.recordExcelWriteback({
    rootPath,
    assetId: "asset-1",
    sheetName: "用例",
    caseId: "TC-1",
    columnKey: "result",
    cellRef: "用例!F9",
    value: "SKIP",
    writtenAt: "2026-10-28T12:00:00.000Z"
  });
  const byKey = await store.lastExcelWritebackByCellKey(rootPath, "asset-1", "用例", "TC-1", "result");
  assert.equal(byKey.id, moved.id);
  assert.equal(byKey.value, "SKIP");
  assert.equal(byKey.cellRef, "用例!F9");
  assert.equal(
    await store.lastExcelWritebackByCellKey(rootPath, "asset-1", "另一表", "TC-1", "result"),
    null
  );
  assert.equal(
    await store.lastExcelWritebackByCellKey(rootPath, "asset-1", "用例", "TC-1", "device"),
    null
  );
});

test("FileStore journal：写入 state.json、重启后仍可取最新", async (t) => {
  const homeDir = await tempDir(t, "aos-web-writeback-ledger-");
  const rootPath = path.join(await tempDir(t), "acme");
  await mkdir(rootPath, { recursive: true });

  const store = await FileStore.create({ homeDir });
  await store.upsertProject({ rootPath, name: "acme" });
  await store.recordExcelWriteback({
    rootPath,
    assetId: "asset-1",
    sheetName: "用例",
    jobId: "job-1",
    caseId: "TC-1",
    columnKey: "result",
    cellRef: "用例!F2",
    value: "FAIL",
    writtenAt: "2026-10-28T10:00:00.000Z"
  });
  await store.recordExcelWriteback({
    rootPath,
    assetId: "asset-1",
    sheetName: "用例",
    caseId: "TC-1",
    columnKey: "result",
    cellRef: "用例!F2",
    value: "PASS",
    writtenAt: "2026-10-28T11:00:00.000Z"
  });
  await store.close();

  const stateFile = path.join(rootPath, ".artemis", "ledger", "state.json");
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(state.state.excelWritebacks.length, 2);

  const reopened = await FileStore.create({ homeDir });
  const latest = await reopened.lastExcelWriteback(rootPath, "asset-1", "用例!F2");
  assert.equal(latest.value, "PASS");
  assert.equal(await reopened.lastExcelWriteback(rootPath, "asset-2", "用例!F2"), null);
  const byKey = await reopened.lastExcelWritebackByCellKey(rootPath, "asset-1", "用例", "TC-1", "result");
  assert.equal(byKey.value, "PASS");
  assert.equal(byKey.id, latest.id);
  assert.equal(
    await reopened.lastExcelWritebackByCellKey(rootPath, "asset-1", "用例", "TC-2", "result"),
    null
  );
  await reopened.close();
});

test("PostgresStore (pg-mem): excel_writeback_journal 记录与最新值查询", async () => {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const store = new PostgresStore(new Pool());
  await store.init();

  await store.recordExcelWriteback({
    rootPath: "/w/acme",
    assetId: "asset-1",
    sheetName: "用例",
    jobId: "job-1",
    caseId: "TC-1",
    columnKey: "result",
    cellRef: "用例!F2",
    value: "FAIL",
    actor: "alice",
    writtenAt: "2026-10-28T10:00:00.000Z"
  });
  await store.recordExcelWriteback({
    rootPath: "/w/acme",
    assetId: "asset-1",
    sheetName: "用例",
    jobId: "job-2",
    caseId: "TC-1",
    columnKey: "result",
    cellRef: "用例!F2",
    value: "PASS",
    writtenAt: "2026-10-28T11:00:00.000Z"
  });
  await store.recordExcelWriteback({
    rootPath: "/w/acme",
    assetId: "asset-1",
    sheetName: "用例",
    caseId: "TC-2",
    columnKey: "result",
    cellRef: "用例!F3",
    value: "ERROR"
  });

  const latest = await store.lastExcelWriteback("/w/acme", "asset-1", "用例!F2");
  assert.equal(latest.value, "PASS");
  assert.equal(latest.jobId, "job-2");
  assert.equal(latest.columnKey, "result");
  assert.equal(latest.caseId, "TC-1");
  assert.equal((await store.lastExcelWriteback("/w/acme", "asset-1", "用例!F3")).value, "ERROR");
  assert.equal(await store.lastExcelWriteback("/w/acme", "asset-1", "用例!F9"), null);
  assert.equal(await store.lastExcelWriteback("/w/acme", "asset-2", "用例!F2"), null);
  assert.equal(await store.lastExcelWriteback("/w/other", "asset-1", "用例!F2"), null);
  const byKey = await store.lastExcelWritebackByCellKey("/w/acme", "asset-1", "用例", "TC-1", "result");
  assert.equal(byKey.value, "PASS");
  assert.equal(byKey.jobId, "job-2");
  assert.equal(
    (await store.lastExcelWritebackByCellKey("/w/acme", "asset-1", "用例", "TC-2", "result")).value,
    "ERROR"
  );
  assert.equal(
    await store.lastExcelWritebackByCellKey("/w/acme", "asset-1", "另一表", "TC-1", "result"),
    null
  );
  await store.close();
});

test("ensureWorkbookCopy：损坏副本改名为 .corrupt-<ts> 后重建，读错误不重建不删除", async (t) => {
  const workspace = await tempDir(t);
  const rootPath = path.join(workspace, "acme");
  const original = path.join(rootPath, "cases.xlsx");
  await writeWorkbook(original, {
    headers: ["用例编号", "步骤"],
    rows: [["TC-1", "1. 打开应用"]]
  });
  const originalSha = await sha256(original);

  const copyPath = workbookCopyPath(rootPath, "asset-recover");
  await mkdir(path.dirname(copyPath), { recursive: true });
  await writeFile(copyPath, "truncated-not-a-zip", "utf8");
  await ensureWorkbookCopy(original, copyPath);
  assert.equal(await sha256(copyPath), originalSha);
  assert.equal(await sha256(original), originalSha);
  assert.deepEqual(headerValues(await readSheet(copyPath)), ["用例编号", "步骤"]);

  const kept = (await readdir(path.dirname(copyPath))).filter((name) =>
    name.startsWith("asset-recover.xlsx.corrupt-")
  );
  assert.equal(kept.length, 1, "损坏副本应改名留档");
  assert.equal(await readFile(path.join(path.dirname(copyPath), kept[0]), "utf8"), "truncated-not-a-zip");

  const badOriginal = path.join(rootPath, "bad.xlsx");
  await writeFile(badOriginal, "garbage", "utf8");
  const badCopy = path.join(rootPath, "bad-copy.xlsx");
  await assert.rejects(
    () => ensureWorkbookCopy(badOriginal, badCopy),
    (error) => {
      assert.ok(error instanceof WorkbookCopyError, `expected WorkbookCopyError, got ${error}`);
      assert.equal(error.code, "invalid-original");
      return true;
    }
  );
  await assert.rejects(() => access(badCopy));

  // 读文件失败（EISDIR）不是损坏：不得重建、不得删除，抛 copy-unreadable。
  const blockedCopy = path.join(rootPath, "blocked-copy.xlsx");
  await mkdir(blockedCopy);
  await assert.rejects(
    () => ensureWorkbookCopy(original, blockedCopy),
    (error) => {
      assert.ok(error instanceof WorkbookCopyError, `expected WorkbookCopyError, got ${error}`);
      assert.equal(error.code, "copy-unreadable");
      return true;
    }
  );
  assert.equal((await stat(blockedCopy)).isDirectory(), true, "读错误时应保留原路径内容");
});

test("冷启动：无 journal 的既有系统格默认冻结；显式 adoptExistingSystemColumns 才刷新", async (t) => {
  const workspace = await tempDir(t);
  const rootPath = path.join(workspace, "acme");
  const store = new MemoryStore();

  const frozenPath = path.join(rootPath, "cold-frozen.xlsx");
  await writeWorkbook(frozenPath, {
    headers: ["用例编号", "用例名", "步骤", "执行｜结果"],
    rows: [["TC-1", "人工用例名", "1. 打开应用", "FAIL"]]
  });
  const frozen = await writebackWorkbook({
    workbookPath: frozenPath,
    originalPath: path.join(rootPath, "cases.xlsx"),
    assetId: "asset-cold-frozen",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [{ caseId: "TC-1", values: { result: "PASS" } }],
    lastSystemValue: async () => null
  });
  assert.equal(frozen.written, 0, "默认不覆盖无 journal 的既有系统格");
  assert.equal(frozen.skipped, 1);
  assert.equal(frozen.warnings.length, 1);
  assert.match(frozen.warnings[0], /冻结/);
  assert.match(frozen.warnings[0], /adoptExistingSystemColumns/);
  let sheet = await readSheet(frozenPath);
  assert.equal(cellText(sheet.getCell("D2").value), "FAIL");
  assert.equal(cellText(sheet.getCell("B2").value), "人工用例名");

  const adoptPath = path.join(rootPath, "cold-adopt.xlsx");
  await writeWorkbook(adoptPath, {
    headers: ["用例编号", "用例名", "步骤", "执行｜结果"],
    rows: [["TC-1", "人工用例名", "1. 打开应用", "FAIL"]]
  });
  const adopted = await writebackWorkbook({
    workbookPath: adoptPath,
    originalPath: path.join(rootPath, "cases.xlsx"),
    assetId: "asset-cold-adopt",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [{ caseId: "TC-1", values: { result: "PASS" } }],
    lastSystemValue: async () => null,
    adoptExistingSystemColumns: true
  });
  assert.equal(adopted.written, 1);
  assert.equal(adopted.skipped, 0);
  assert.equal(adopted.warnings.length, 1);
  assert.match(adopted.warnings[0], /无写回日志/);
  assert.match(adopted.warnings[0], /系统格刷新/);
  sheet = await readSheet(adoptPath);
  assert.equal(cellText(sheet.getCell("D2").value), "PASS");
  assert.equal(cellText(sheet.getCell("B2").value), "人工用例名");
  assert.deepEqual(headerValues(sheet).slice(4, 11), [
    "建议｜脚本文件",
    "建议｜关键预期",
    "执行｜设备与系统",
    "执行｜安装包",
    "执行｜开始时间",
    "执行｜结束时间",
    "执行｜traceId"
  ]);
  // store 仅用于保持与真实调用方同构（journal 为空）。
  assert.equal((await store.listWebAssets("/w/none")).length, 0);
});

test("xlsx parts：写回前拒绝图表/透视/宏等无法往返的对象，原文件字节不变", async (t) => {
  const workspace = await tempDir(t);
  const rootPath = path.join(workspace, "acme");
  await mkdir(rootPath, { recursive: true });
  const cases = [
    ["xl/charts/chart1.xml", "xl/charts/"],
    ["xl/pivotTables/pivotTable1.xml", "xl/pivotTables/"],
    ["xl/pivotCache/pivotCacheDefinition1.xml", "xl/pivotCache/"],
    ["xl/vbaProject.bin", "xl/vbaProject.bin"]
  ];
  for (const [part, marker] of cases) {
    const filePath = path.join(rootPath, `${marker.replace(/[^\w]+/g, "-")}cases.xlsx`);
    const built = buildZip({
      "[Content_Types].xml": "<Types/>",
      "xl/workbook.xml": "<workbook/>",
      "xl/worksheets/sheet1.xml": "<worksheet/>",
      [part]: "<part/>"
    });
    await writeFile(filePath, built);
    await assert.rejects(
      () =>
        writebackWorkbook({
          workbookPath: filePath,
          assetId: "asset-parts",
          sheetName: "用例",
          caseIdHeader: "用例编号",
          rows: [{ caseId: "TC-1", values: { result: "PASS" } }],
          lastSystemValue: async () => null
        }),
      (error) => {
        assert.ok(error instanceof WritebackError, `expected WritebackError, got ${error}`);
        assert.equal(error.code, "unsupported-parts", error.message);
        assert.match(error.message, new RegExp(part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
        assert.match(error.message, /单独结果文件/);
        return true;
      }
    );
    assert.deepEqual(await readFile(filePath), built, "拒绝时不得改写原文件");
  }

  const normal = path.join(rootPath, "normal.xlsx");
  await writeWorkbook(normal, {
    headers: BASE_HEADERS,
    rows: [["TC-1", "登录成功", "1. 打开应用"]]
  });
  const result = await writebackWorkbook({
    workbookPath: normal,
    assetId: "asset-normal",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [{ caseId: "TC-1", values: { result: "PASS", traceId: "trace-ok" } }],
    lastSystemValue: async () => null
  });
  assert.equal(result.written, 2);
  const sheet = await readSheet(normal);
  assert.equal(cellText(sheet.getCell("F2").value), "PASS", "写回后自检通过且值已落盘");
  assert.equal(cellText(sheet.getCell("K2").value), "trace-ok");
});

test("xlsx parts：识别不支持对象与写回后未知 part 丢失（drawings/图片放行）", () => {
  assert.deepEqual(
    findUnsupportedParts([
      "[Content_Types].xml",
      "xl/worksheets/sheet1.xml",
      "xl/charts/chart1.xml",
      "xl/pivotTables/pivotTable1.xml",
      "xl/vbaProject.bin"
    ]),
    ["xl/charts/chart1.xml", "xl/pivotTables/pivotTable1.xml", "xl/vbaProject.bin"]
  );
  assert.deepEqual(findUnsupportedParts(["xl/drawings/drawing1.xml", "xl/media/image1.png"]), []);
  assert.deepEqual(
    lostParts(
      ["xl/worksheets/sheet1.xml", "customXml/item1.xml", "xl/drawings/drawing1.xml"],
      ["xl/worksheets/sheet1.xml"]
    ),
    ["customXml/item1.xml"],
    "未知 part 丢失要报告；drawings 按 best-effort 放行"
  );
  assert.deepEqual(
    lostParts(
      ["xl/worksheets/sheet1.xml", "xl/printerSettings/printerSettings1.bin"],
      ["xl/worksheets/sheet1.xml"]
    ),
    [],
    "打印设置丢失只影响版式，不阻断写回"
  );
});

test("journal 按 caseId+columnKey 判定归属：插入行后人工格仍冻结", async (t) => {
  const workspace = await tempDir(t);
  const rootPath = path.join(workspace, "acme");
  const copyPath = path.join(rootPath, ".artemis", "web", "workbook", "asset-row-insert.xlsx");
  await writeWorkbook(copyPath, {
    headers: BASE_HEADERS,
    rows: [
      ["TC-1", "登录成功", "1. 打开应用"],
      ["TC-2", "退出登录", "2. 点击退出"]
    ]
  });

  const store = new MemoryStore();
  const journal = journalFor(store, { rootPath, assetId: "asset-row-insert" });
  const first = await writebackWorkbook({
    workbookPath: copyPath,
    assetId: "asset-row-insert",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [{ caseId: "TC-1", values: { result: "FAIL" } }],
    lastSystemValue: journal.last
  });
  assert.equal(first.written, 1);
  await journal.record(first);

  // TC-1 被下移到第 3 行（原 F2 → F3）；人为把系统值改成「人工」。
  await mutateWorkbook(copyPath, (_workbook, sheet) => {
    sheet.insertRow(2, []);
    sheet.getCell("F3").value = "人工";
  });
  assert.equal(cellText((await readSheet(copyPath)).getCell("F3").value), "人工");

  const second = await writebackWorkbook({
    workbookPath: copyPath,
    assetId: "asset-row-insert",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [{ caseId: "TC-1", values: { result: "PASS" } }],
    lastSystemValue: journal.last
  });
  assert.equal(second.written, 0, "journal 按 caseId+columnKey 命中，人工格必须冻结");
  assert.equal(second.skipped, 1);
  assert.match(second.warnings[0], /人工/);
  assert.equal(cellText((await readSheet(copyPath)).getCell("F3").value), "人工");
});

test("重复写回行：首个值生效、后续忽略并告警，物理格只写一次", async (t) => {
  const workspace = await tempDir(t);
  const rootPath = path.join(workspace, "acme");
  const copyPath = path.join(rootPath, ".artemis", "web", "workbook", "asset-dup.xlsx");
  await writeWorkbook(copyPath, {
    headers: BASE_HEADERS,
    rows: [["TC-1", "登录成功", "1. 打开应用"]]
  });

  const store = new MemoryStore();
  const journal = journalFor(store, { rootPath, assetId: "asset-dup", workbookPath: copyPath });
  const result = await writebackWorkbook({
    workbookPath: copyPath,
    assetId: "asset-dup",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [
      { caseId: "TC-1", values: { result: "FAIL" } },
      { caseId: " TC-1 ", values: { result: "PASS" } }
    ],
    lastSystemValue: journal.last
  });

  assert.equal(result.written, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.writtenCells.length, 1);
  assert.equal(result.writtenCells[0].value, "FAIL");
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /重复/);

  let sheet = await readSheet(copyPath);
  assert.equal(cellText(sheet.getCell("F2").value), "FAIL");

  await journal.record(result);
  assert.equal(await journal.last("TC-1", "result"), "FAIL");
  assert.equal((await store.lastExcelWriteback(rootPath, "asset-dup", "用例!F2")).value, "FAIL");

  const second = await writebackWorkbook({
    workbookPath: copyPath,
    assetId: "asset-dup",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [{ caseId: "TC-1", values: { result: "PASS" } }],
    lastSystemValue: journal.last
  });
  assert.equal(second.written, 1);
  sheet = await readSheet(copyPath);
  assert.equal(cellText(sheet.getCell("F2").value), "PASS");
});

test("writebackWorkbook：originalPath 与工作副本同路径时拒绝，不写原件", async (t) => {
  const workspace = await tempDir(t);
  const rootPath = path.join(workspace, "acme");
  const original = path.join(rootPath, "cases.xlsx");
  await writeWorkbook(original, {
    headers: BASE_HEADERS,
    rows: [["TC-1", "登录成功", "1. 打开应用"]]
  });
  const shaBefore = await sha256(original);

  await assert.rejects(
    () =>
      writebackWorkbook({
        workbookPath: original,
        originalPath: original,
        assetId: "asset-1",
        sheetName: "用例",
        caseIdHeader: "用例编号",
        rows: [{ caseId: "TC-1", values: { result: "PASS" } }],
        lastSystemValue: async () => null
      }),
    isWritebackError("same-as-original")
  );
  assert.equal(await sha256(original), shaBefore);
  assert.deepEqual(headerValues(await readSheet(original)), BASE_HEADERS);

  const copyPath = workbookCopyPath(rootPath, "asset-guard");
  await ensureWorkbookCopy(original, copyPath);
  const copyResult = await writebackWorkbook({
    workbookPath: copyPath,
    originalPath: original,
    assetId: "asset-guard",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [{ caseId: "TC-1", values: { result: "PASS" } }],
    lastSystemValue: async () => null
  });
  assert.equal(copyResult.written, 1);
  assert.equal(await sha256(original), shaBefore);
});

test("维度上限按实际使用单元格：样式-only 远行不拒绝，maxRows/maxColumns 可覆盖", async (t) => {
  const workspace = await tempDir(t);
  const rootPath = path.join(workspace, "acme");
  const copyPath = path.join(rootPath, ".artemis", "web", "workbook", "asset-dims.xlsx");
  await writeWorkbook(copyPath, {
    headers: BASE_HEADERS,
    rows: [["TC-1", "登录成功", "1. 打开应用"]]
  });
  await mutateWorkbook(copyPath, (_workbook, sheet) => {
    sheet.getCell("IZ10001").fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFFF0000" }
    };
  });

  await assert.rejects(
    () =>
      writebackWorkbook({
        workbookPath: copyPath,
        assetId: "asset-dims",
        sheetName: "用例",
        caseIdHeader: "用例编号",
        rows: [{ caseId: "TC-1", values: { result: "PASS" } }],
        lastSystemValue: async () => null,
        maxRows: 1
      }),
    isWritebackError("invalid-workbook")
  );
  await assert.rejects(
    () =>
      writebackWorkbook({
        workbookPath: copyPath,
        assetId: "asset-dims",
        sheetName: "用例",
        caseIdHeader: "用例编号",
        rows: [{ caseId: "TC-1", values: { result: "PASS" } }],
        lastSystemValue: async () => null,
        maxColumns: 2
      }),
    isWritebackError("invalid-workbook")
  );

  const result = await writebackWorkbook({
    workbookPath: copyPath,
    assetId: "asset-dims",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [{ caseId: "TC-1", values: { result: "PASS" } }],
    lastSystemValue: async () => null
  });
  assert.equal(result.written, 1);
  const sheet = await readSheet(copyPath);
  assert.deepEqual(headerValues(sheet).slice(3, 11), SYSTEM_HEADERS);
  assert.equal(cellText(sheet.getCell("F2").value), "PASS");
});

test("writeback: extraColumns 追加连续旅程摘要列，不传时保持固定 8 列", async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, "journey.xlsx");
  await writeWorkbook(file, {
    headers: [...BASE_HEADERS],
    rows: [
      ["TC-1", "A", "step"],
      ["TC-2", "B", "step"]
    ]
  });
  const result = await writebackWorkbook({
    workbookPath: file,
    assetId: "asset-j",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    extraColumns: [{ key: "journey", header: "执行｜连续旅程" }],
    rows: [
      { caseId: "TC-1", values: { result: "PASS" }, extraValues: { journey: "launches=1 stay=2" } },
      { caseId: "TC-2", values: { result: "FAIL" }, extraValues: { journey: "launches=2 stay=0" } }
    ],
    lastSystemValue: async () => null
  });
  assert.equal(result.failed, 0);
  assert.deepEqual(result.columns, [...SYSTEM_HEADERS, "执行｜连续旅程"]);
  const sheet = await readSheet(file);
  let journeyColumn = 0;
  sheet.getRow(1).eachCell((cell, column) => {
    if (cellText(cell.value) === "执行｜连续旅程") journeyColumn = column;
  });
  assert.ok(journeyColumn > 0);
  assert.equal(cellText(sheet.getRow(2).getCell(journeyColumn).value), "launches=1 stay=2");

  const plain = path.join(dir, "plain.xlsx");
  await writeWorkbook(plain, { headers: [...BASE_HEADERS] });
  const plainResult = await writebackWorkbook({
    workbookPath: plain,
    assetId: "asset-p",
    sheetName: "用例",
    caseIdHeader: "用例编号",
    rows: [{ caseId: "TC-1", values: { result: "PASS" } }],
    lastSystemValue: async () => null
  });
  assert.deepEqual(plainResult.columns, SYSTEM_HEADERS);
});
