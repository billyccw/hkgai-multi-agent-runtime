import assert from "node:assert/strict";
import test from "node:test";
import { verifyDraftSet } from "../src/core/agents.ts";
import { PROJECT_ID, SEED_EVIDENCE_DOCUMENTS } from "../src/core/RAG/evidence.ts";
import { driveToEnd, newRun, noop, stepUntilStop } from "./runtime-support.ts";

test("retriever 會把檢索結果寫進 run.evidence", async () => {
  const { run } = await newRun(undefined, SEED_EVIDENCE_DOCUMENTS);
  await stepUntilStop(run);

  assert.ok(run.evidence.length > 0, "應有檢索證據");
  assert.ok(run.evidence.every((e) => e.retrievedByTaskId === "task_1"));
  assert.ok(run.evidence.every((e) => e.evidenceId.startsWith("ev-task_1-")));
  assert.ok(run.evidence.every((e) => e.sourceId.length > 0 && Number.isInteger(e.docVersion)));
  assert.equal(run.evidence.some((e) => e.sourceId === "doc-other-project"), false);
});

test("composer 的 draft 會引用 run 層證據", async () => {
  const { run } = await newRun(undefined, SEED_EVIDENCE_DOCUMENTS);
  await driveToEnd(run);

  const draft = run.tasks
    .find((t) => t.id === "task_2")!
    .outputRefs.find((a) => a.artifactId.endsWith("-draft"));
  assert.ok(draft, "應產出 draft");

  const refs = draft.derivedFrom.filter((r) => r.type === "evidence") as { evidenceId: string }[];
  assert.ok(refs.length > 0, "draft 必須引用證據");
  for (const ref of refs) {
    assert.ok(run.evidence.some((e) => e.evidenceId === ref.evidenceId));
  }
});

test("中斷續跑不會產生重複證據", async () => {
  const { run, store } = await newRun(undefined, SEED_EVIDENCE_DOCUMENTS);
  await stepUntilStop(run);              // retriever 已完成，證據已寫入
  await store.saveRun(run);

  const reloaded = (await store.getRun(1))!;
  await driveToEnd(reloaded, "approved", noop);

  const ids = reloaded.evidence.map((e) => e.evidenceId);
  assert.equal(new Set(ids).size, ids.length, "evidenceId 不得重複");
});

test("沒有來源文件時仍能完成（RAG 是可選的）", async () => {
  const { run } = await newRun();        // 不傳 documents
  await driveToEnd(run);

  assert.equal(run.status, "completed");
  assert.equal(run.evidence.length, 0);
});

test("verifyDraftSet 會抓出證據不一致", () => {
  const draft = (id: string, evidenceId: string) => ({
    artifactId: id, producedBy: "t", requirementVersion: 1, content: "内容",
    derivedFrom: [{ type: "artifact" as const, artifactId: "art-task_1-reference" }, { type: "evidence" as const, evidenceId }],
  });

  assert.equal(verifyDraftSet(2, [draft("a", "ev-1"), draft("b", "ev-1")]).ok, true);
  assert.equal(verifyDraftSet(2, [draft("a", "ev-1"), draft("b", "ev-2")]).ok, false);
});