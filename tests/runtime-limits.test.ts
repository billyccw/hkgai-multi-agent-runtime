import assert from "node:assert/strict";
import test from "node:test";
import { stepRun } from "../src/core/multiAgents.ts";
import { driveToEnd, newRun, noop } from "./runtime-support.ts";

test("工具失敗一次後重試成功，任務最終完成", async () => {
  const { run } = await newRun();
  let failed = false;

  const deps = {
    sleep: noop.sleep,
    shouldFailTool: ({ taskId, toolName }: { taskId: string; toolName: string }) => {
      if (!failed && taskId === "task_2" && toolName === "learn_instruction") {
        failed = true;
        return true;
      }
      return false;
    },
  };

  await driveToEnd(run, "approved", deps);

  const target = run.tasks.find((t) => t.id === "task_2")!;
  assert.equal(run.status, "completed");
  assert.equal(target.status, "done");
  assert.equal(target.attempts, 1, "應留下一次失敗紀錄");
  assert.ok(run.events.some((e) => e.message.includes("将重试")));
});

test("重試耗盡後任務失敗，整個 run 阻塞", async () => {
  const { run } = await newRun();

  const deps = {
    sleep: noop.sleep,
    shouldFailTool: ({ taskId, toolName }: { taskId: string; toolName: string }) =>
      taskId === "task_2" && toolName === "learn_instruction",
  };

  await driveToEnd(run, "approved", deps);

  const target = run.tasks.find((t) => t.id === "task_2")!;
  assert.equal(run.status, "blocked");
  assert.equal(target.status, "failed");
  assert.equal(target.attempts, target.maxAttempts, "失敗次數應達上限");
  assert.match(target.error ?? "", /注入的工具失败/);
});

test("工具逾時會重試，耗盡後以「结果不确定」失敗", async () => {
  const { run } = await newRun();

  // sleep 永不 resolve → 工具永遠跑不完 → 每次都逾時
  const deps = { sleep: () => new Promise<void>(() => {}), toolTimeoutMs: 5 };

  await driveToEnd(run, "approved", deps);

  const retriever = run.tasks[0];
  assert.equal(run.status, "blocked");
  assert.equal(retriever.status, "failed");
  assert.equal(retriever.attempts, retriever.maxAttempts);
  assert.match(retriever.error ?? "", /超时/);
  assert.match(retriever.error ?? "", /不确定/);
});

test("工具呼叫預算用盡後不再呼叫工具，run 阻塞", async () => {
  const { run } = await newRun();

  await driveToEnd(run, "approved", { sleep: noop.sleep, maxToolCalls: 1 });

  assert.equal(run.usage.toolCalls, 1, "不得超過預算");
  assert.equal(run.status, "blocked");
  assert.ok(run.events.some((e) => e.message.includes("工具调用已达上限")));
});

test("工具用量寫進 RunRecord，可跨刷新保留", async () => {
  const { run, store } = await newRun();
  await stepRun(run, noop);
  await store.saveRun(run);

  const reloaded = (await store.getRun(1))!;
  assert.ok(reloaded.usage.toolCalls > 0, "用量必須持久化，否則刷新就能繞過上限");
});