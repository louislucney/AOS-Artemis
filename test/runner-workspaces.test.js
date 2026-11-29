import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { pruneRunnerWorkspaces } from "../dist/runner/workspaces.js";

const DAY = 24 * 60 * 60 * 1000;

function makeConfigDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-workspaces-"));
  fs.mkdirSync(path.join(dir, "runner-workspaces"), { recursive: true });
  return dir;
}

function makeTaskDir(configDir, name, ageDays) {
  const target = path.join(configDir, "runner-workspaces", name);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "flows.json"), "{}");
  const at = new Date(Date.now() - ageDays * DAY);
  fs.utimesSync(target, at, at);
  return target;
}

test("pruneRunnerWorkspaces: 按保留天数删除旧工作区", () => {
  const configDir = makeConfigDir();
  const oldDir = makeTaskDir(configDir, "task-old", 40);
  const freshDir = makeTaskDir(configDir, "task-fresh", 1);
  const result = pruneRunnerWorkspaces({
    configDirAbs: configDir,
    retentionDays: 30,
    maxDirs: 200
  });
  assert.deepEqual(result.removed, ["task-old"]);
  assert.equal(fs.existsSync(oldDir), false);
  assert.equal(fs.existsSync(freshDir), true);
  assert.equal(result.retained, 1);
});

test("pruneRunnerWorkspaces: 按数量保留最近 N 个", () => {
  const configDir = makeConfigDir();
  const oldest = makeTaskDir(configDir, "task-1", 3);
  makeTaskDir(configDir, "task-2", 2);
  const newest = makeTaskDir(configDir, "task-3", 0);
  const result = pruneRunnerWorkspaces({
    configDirAbs: configDir,
    retentionDays: 0,
    maxDirs: 1
  });
  assert.deepEqual(result.removed, ["task-1", "task-2"]);
  assert.equal(fs.existsSync(oldest), false);
  assert.equal(fs.existsSync(newest), true);
});

test("pruneRunnerWorkspaces: 当前任务工作区不会被删除", () => {
  const configDir = makeConfigDir();
  const active = makeTaskDir(configDir, "task-active", 90);
  const result = pruneRunnerWorkspaces({
    configDirAbs: configDir,
    activeTaskId: "task-active",
    retentionDays: 1,
    maxDirs: 0
  });
  assert.deepEqual(result.removed, []);
  assert.equal(fs.existsSync(active), true);
  assert.equal(result.scanned, 0);
});

test("pruneRunnerWorkspaces: 0/0 关闭清理且不读取目录", () => {
  const configDir = makeConfigDir();
  makeTaskDir(configDir, "task-old", 90);
  const result = pruneRunnerWorkspaces({
    configDirAbs: configDir,
    retentionDays: 0,
    maxDirs: 0
  });
  assert.equal(result.scanned, 0);
  assert.deepEqual(result.removed, []);
});
