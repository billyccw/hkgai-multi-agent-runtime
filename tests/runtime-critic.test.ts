import assert from "node:assert/strict";
import test from "node:test";
import { stepRun, replanRun } from "../src/core/multiAgents.ts";
import { verifyDraftSet } from "../src/core/agents.ts";
import {
  composeTasks, driveToEnd, newRun, noop, stepUntilApproval,
} from "./runtime-support.ts";

const criticOf = (run: Awaited<ReturnType<typeof newRun>>["run"]) =>
  run.tasks.find((t) => t.role === "critic");

test("第三個角色存在，且依賴所有 composer", async () => {
  const { run } = await newRun();
  const critic = criticOf(run);

  assert.ok(critic, "應存在 critic 任務");
  assert.equal(new Set(run.tasks.map((t) => t.role)).size, 3, "應有三個 distinct roles");
  assert.deepEqual(
    [...critic.dependsOn].sort(),
    composeTasks(run).map((t) => t.id).sort(),
  );
});

test("critic 在 composer 全部完成前不會啟動", async () => {
  const { run } = await newRun();
  await stepUntilApproval(run);

  assert.equal(criticOf(run)!.status, "pending");
});

test("完整跑完後 critic 產出 verdict artifact", async () => {
  const { run } = await newRun();
  await driveToEnd(run);

  const critic = criticOf(run)!;
  assert.equal(critic.status, "done");
  assert.equal(run.status, "completed");
  assert.equal(critic.outputRefs.length, 1);
  assert.match(critic.outputRefs[0].artifactId, /-verdict$/);
  assert.match(critic.outputRefs[0].content, /已验证/);
  assert.ok(critic.outputRefs[0].derivedFrom.length > 0, "verdict 也要交代來源");
});

test("verifyDraftSet 攔下不一致、缺失與空內容", () => {
  const draft = (id: string, upstream: string | null, content = "参考描述：x") => ({
    artifactId: id,
    producedBy: "task_x",
    requirementVersion: 1,
    content,
    derivedFrom: upstream ? [{ type: "artifact" as const, artifactId: upstream }] : [],
  });

  assert.equal(verifyDraftSet(2, [draft("a", "ev"), draft("b", "ev")]).ok, true);
  assert.equal(verifyDraftSet(2, [draft("a", "ev"), draft("b", "other")]).ok, false, "上游不一致");
  assert.equal(verifyDraftSet(2, [draft("a", "ev")]).ok, false, "數量不足");
  assert.equal(verifyDraftSet(1, [draft("a", "ev", "   ")]).ok, false, "空內容");
  assert.equal(verifyDraftSet(1, [draft("a", null)]).ok, false, "未引用證據");
});

test("replan 後 critic 被保留，依賴改指新計畫", async () => {
  const { run } = await newRun();
  await stepRun(run, noop);
  run.status = "paused";
  assert.ok(replanRun(run, "改变成四个机位").ok);

  const critic = criticOf(run)!;
  const activeIds = composeTasks(run)
    .filter((t) => t.status !== "stale")
    .map((t) => t.id)
    .sort();

  assert.ok(critic, "replan 不得丟掉 critic");
  assert.equal(critic.status, "pending");
  assert.deepEqual([...critic.dependsOn].sort(), activeIds);
  assert.ok((critic.workflow?.every((s) => !s.done)) ?? false, "workflow 應重置");

  await driveToEnd(run);
  assert.equal(run.status, "completed");
  assert.equal(criticOf(run)!.status, "done");
});