import assert from "node:assert/strict";
import test from "node:test";
import {
  activeMemory, InMemoryLongMemoryStore, nextMemoryEntry,
} from "../src/core/longMemory/longMemory.ts";
import { PROJECT_ID, SEED_EVIDENCE_DOCUMENTS } from "../src/core/RAG/evidence.ts";
import { retrieve } from "../src/core/RAG/retrieval.ts";
import { MemoryRunStore } from "../src/core/runtime/store.ts";
import { startRun } from "../src/core/multiAgents.ts";
import { briefWithReference, composeTasks, driveToEnd, newRun, noop, } from "./runtime-support.ts";

const write = (key: string, value: string) => ({
  projectId: "p", key, value, provenance: { runId: 1, taskId: null },
});

test("新 key 的第一版：revision 為 1、supersedes 為 null", () => {
  const entry = nextMemoryEntry([], write("project.shots", "3"));
  assert.equal(entry.revision, 1);
  assert.equal(entry.supersedes, null);
  assert.equal(entry.deleted, false);
});

test("同 key 再寫：revision 遞增且指向上一版（可修訂）", () => {
  const first = nextMemoryEntry([], write("project.shots", "3"));
  const second = nextMemoryEntry([first], write("project.shots", "4"));

  assert.equal(second.revision, 2);
  assert.equal(second.supersedes, first.memoryId);
  assert.equal(second.value, "4");
});

test("活躍視圖：每 key 取最新版；最新版被刪除則整份消失", () => {
  const first = nextMemoryEntry([], write("project.shots", "3"));
  const second = nextMemoryEntry([first], write("project.shots", "4"));
  const other = nextMemoryEntry([], write("project.style", "白模"));

  const keys = activeMemory([first, second, other]).map((e) => e.key).sort();
  assert.deepEqual(keys, ["project.shots", "project.style"]);

  const afterDelete = activeMemory([first, { ...second, deleted: true }, other]);
  assert.deepEqual(afterDelete.map((e) => e.key), ["project.style"]);
});

test("Store 的寫入、列出、軟刪除可往返", async () => {
  const store = new InMemoryLongMemoryStore();
  const entry = nextMemoryEntry([], write("project.shots", "3"));

  await store.save(entry);
  assert.equal((await store.list("p")).length, 1);

  await store.softDelete(entry.memoryId, "p");
  const after = await store.list("p");
  assert.equal(after.length, 1, "軟刪除不移除紀錄");
  assert.equal(after[0].deleted, true);
});

test("長期記憶與 RAG 證據是兩條獨立資料路徑", async () => {
  const memory = new InMemoryLongMemoryStore();
  await memory.save(nextMemoryEntry([], write("project.shots", "3")));
  await memory.softDelete("mem-project.shots-v1", "p");

  assert.deepEqual(activeMemory(await memory.list("p")), [], "記憶已清空");
  assert.ok(
    retrieve("机位", SEED_EVIDENCE_DOCUMENTS, PROJECT_ID).length > 0,
    "檢索不受記憶影響",
  );
});

test("run 完成後寫入記憶（需注入 store）", async () => {
  const memory = new InMemoryLongMemoryStore();
  const { run } = await newRun();

  await driveToEnd(run, "approved", { ...noop, longMemoryStore: memory });

  const saved = activeMemory(await memory.list(run.projectId));
  assert.ok(saved.some((e) => e.key === "project.shots"), "應記住機位數");
  assert.ok(
    saved.some((e) => e.key.startsWith("run.") && e.key.endsWith(".summary")),
    "應記住本次摘要",
  );
});

test("有記憶：追加到 5 個只規劃 2 個 composer（slot 4、5）", async () => {
  const memory = new InMemoryLongMemoryStore();
  await memory.save(nextMemoryEntry([], { projectId: PROJECT_ID, key: "project.shots",
    value: "3", provenance: { runId: 0, taskId: null } }));

  const store = new MemoryRunStore();
  const run = await startRun({
    runId: 2, instruction: "追加机位到五个", snapshot: briefWithReference(),
    longMemory: activeMemory(await memory.list(PROJECT_ID)),
  }, store);

  const composers = composeTasks(run);
  assert.equal(composers.length, 2);
  assert.deepEqual(composers.map((t) => t.slot), [4, 5]);
  assert.ok(run.events.some((e) => e.message.includes("长期记忆命中")));
});

test("沒有記憶：追加指令直接失敗並說明原因", async () => {
  const store = new MemoryRunStore();
  const run = await startRun({
    runId: 2, instruction: "追加机位到五个", snapshot: briefWithReference(),
  }, store);

  assert.equal(run.status, "blocked");
  assert.ok(run.events.some((e) => e.message.includes("长期记忆")));
});

test("追加目標不大於現有數量時失敗", async () => {
  const memory = new InMemoryLongMemoryStore();
  await memory.save(nextMemoryEntry([], { projectId: PROJECT_ID, key: "project.shots",
    value: "3", provenance: { runId: 0, taskId: null } }));

  const run = await startRun({
    runId: 3, instruction: "追加机位到三个", snapshot: briefWithReference(),
    longMemory: activeMemory(await memory.list(PROJECT_ID)),
  }, new MemoryRunStore());

  assert.equal(run.status, "blocked");
  assert.ok(run.events.some((e) => e.message.includes("没有意义")));
});

test("跨 run：拆分 3 個 → 追加到 5 個 → 記憶累計為 5", async () => {
  const memory = new InMemoryLongMemoryStore();

  const first = await newRun(undefined, [], []);          // 拆 3 個
  await driveToEnd(first.run, "approved", { ...noop, longMemoryStore: memory });
  assert.equal(activeMemory(await memory.list(PROJECT_ID))[0].value, "3");

  const second = await newRun("追加机位到五个", [],
    activeMemory(await memory.list(PROJECT_ID)));
  await driveToEnd(second.run, "approved", { ...noop, longMemoryStore: memory });

  const saved = activeMemory(await memory.list(PROJECT_ID))
    .find((e) => e.key === "project.shots");
  assert.equal(saved?.value, "5");
  assert.equal(saved?.revision, 2);
});