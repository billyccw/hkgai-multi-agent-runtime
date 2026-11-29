import assert from "node:assert/strict";
import test from "node:test";
import {
  InMemoryEvidenceDocumentStore,
  PROJECT_ID,
  SEED_EVIDENCE_DOCUMENTS,
  type EvidenceDocument,
} from "../src/core/RAG/evidence.ts";
import { retrieve, selectEligible, tokenize } from "../src/core/RAG/retrieval.ts";

test("檢索結果帶來源與文件版本", () => {
  const items = retrieve("机位", SEED_EVIDENCE_DOCUMENTS, PROJECT_ID);

  assert.ok(items.length > 0, "應檢索到內容");
  for (const item of items) {
    assert.ok(item.sourceId.length > 0);
    assert.ok(Number.isInteger(item.docVersion));
    assert.ok(item.excerpt.length > 0);
    assert.ok(item.score > 0);
    const [start, end] = item.span;
    assert.ok(start >= 0 && end > start, "span 必須是有效區間");
  }

  const shotLanguage = items.find((i) => i.sourceId === "doc-shot-language");
  assert.ok(shotLanguage, "應命中机位语言规范");
  assert.equal(shotLanguage.docVersion, 2, "只能引用最新版本");
});

test("已刪除的文件不會被檢索到", async () => {
  const store = new InMemoryEvidenceDocumentStore(SEED_EVIDENCE_DOCUMENTS);
  await store.softDelete("doc-whitebox-notes", PROJECT_ID);

  const docs = await store.list(PROJECT_ID);
  const items = retrieve("白模", docs, PROJECT_ID);

  assert.equal(items.some((i) => i.sourceId === "doc-whitebox-notes"), false);
  assert.equal(
    selectEligible(docs, PROJECT_ID).some((d) => d.sourceId === "doc-whitebox-notes"),
    false,
  );
});

test("同一 sourceId 只返回最新版本", () => {
  const eligible = selectEligible(SEED_EVIDENCE_DOCUMENTS, PROJECT_ID);
  const versions = eligible
    .filter((d) => d.sourceId === "doc-shot-language")
    .map((d) => d.version);

  assert.deepEqual(versions, [2], "舊版本不得進入候選");

  const items = retrieve("机位", SEED_EVIDENCE_DOCUMENTS, PROJECT_ID);
  assert.equal(items.filter((i) => i.sourceId === "doc-shot-language").length, 1);
});

test("專案範圍外的文件不會被檢索到", () => {
  // 該文件的文字含「文字」「项目」，若不套 scope 就會命中
  const items = retrieve("文字", SEED_EVIDENCE_DOCUMENTS, PROJECT_ID);
  assert.equal(items.some((i) => i.sourceId === "doc-other-project"), false);
});

test("同分時按 sourceId 排序，且結果可重現", () => {
  const doc = (sourceId: string): EvidenceDocument => ({
    sourceId,
    projectId: "p",
    version: 1,
    deleted: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    title: "同样的标题",
    text: "机位一致，主体一致。",
  });

  const docs = [doc("doc-b"), doc("doc-a")];
  const first = retrieve("机位", docs, "p");
  const second = retrieve("机位", docs, "p");

  assert.deepEqual(first, second, "同一輸入必須得到同一結果");
  assert.deepEqual(first.map((i) => i.sourceId), ["doc-a", "doc-b"]);
});

test("最新版被刪除時，整份文件撤回（不回退舊版）", () => {
  const withdrawn: EvidenceDocument[] = [
    {
      sourceId: "doc-x", projectId: "p", version: 1, deleted: false,
      updatedAt: "2026-01-01T00:00:00.000Z", title: "t", text: "机位一号",
    },
    {
      sourceId: "doc-x", projectId: "p", version: 2, deleted: true,
      updatedAt: "2026-01-02T00:00:00.000Z", title: "t", text: "机位二号",
    },
  ];

  assert.deepEqual(selectEligible(withdrawn, "p"), []);
  assert.deepEqual(retrieve("机位", withdrawn, "p"), []);
});

test("分詞：CJK 取 bigram，拉丁按非字母切", () => {
  assert.deepEqual(tokenize("机位"), ["机位"]);
  assert.deepEqual(tokenize("abc 机位"), ["abc", "机位"]);
});

test("Store 的寫入、列出、軟刪除可往返", async () => {
  const store = new InMemoryEvidenceDocumentStore();
  await store.save({
    sourceId: "doc-1", projectId: "p", version: 1, deleted: false,
    updatedAt: "2026-01-01T00:00:00.000Z", title: "t", text: "机位",
  });

  assert.equal((await store.list("p")).length, 1);

  await store.softDelete("doc-1", "p");
  const after = await store.list("p");
  assert.equal(after.length, 1, "軟刪除不移除紀錄");
  assert.equal(after[0].deleted, true);
});