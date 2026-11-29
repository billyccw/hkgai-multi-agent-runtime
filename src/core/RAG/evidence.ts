/**
 * RAG 的來源文件層。
 * 文件住在專案層的 store 裡，有版本、可軟刪除、有 scope；
 * 檢索是另一件事（見 retrieval.ts），檢索結果才是 run 的證據。
 */

export type EvidenceDocument = {
  sourceId: string;
  projectId: string;
  version: number;        // 同一 sourceId 遞增
  title: string;
  text: string;
  deleted: boolean;       // 軟刪除（tombstone）
  updatedAt: string;
};

export type EvidenceItem = {
  evidenceId: string;        // ev-<taskId>-<序號>，由 stepRun 指派
  sourceId: string;
  docVersion: number;        // 凍結在檢索當下的版本
  excerpt: string;
  span: [number, number];    // 原文中的字元位移
  score: number;
  retrievedByTaskId: string;
};

/** retrieve() 的產物：還沒有身份，等 stepRun 分配 evidenceId */
export type RetrievedEvidence = Omit<EvidenceItem, "evidenceId" | "retrievedByTaskId">;

export interface EvidenceDocumentStore {
  list(projectId: string): Promise<EvidenceDocument[]>;
  save(doc: EvidenceDocument): Promise<void>;
  /** 軟刪除：把該 sourceId 的所有版本標成 deleted */
  softDelete(sourceId: string, projectId: string): Promise<void>;
}

/** 測試用：與 localStorage 實作行為一致，但存記憶體並回傳副本 */
export class InMemoryEvidenceDocumentStore implements EvidenceDocumentStore {
  private docs: EvidenceDocument[];

  constructor(seed: EvidenceDocument[] = []) {
    this.docs = seed.map((d) => ({ ...d }));
  }

  async list(projectId: string): Promise<EvidenceDocument[]> {
    return this.docs.filter((d) => d.projectId === projectId).map((d) => ({ ...d }));
  }

  async save(doc: EvidenceDocument): Promise<void> {
    const index = this.docs.findIndex(
      (d) => d.sourceId === doc.sourceId && d.version === doc.version,
    );
    if (index >= 0) this.docs[index] = { ...doc };
    else this.docs.push({ ...doc });
  }

  async softDelete(sourceId: string, projectId: string): Promise<void> {
    for (const doc of this.docs) {
      if (doc.sourceId === sourceId && doc.projectId === projectId) doc.deleted = true;
    }
  }
}

/** 瀏覽器用：一個專案一把 key */
export class LocalEvidenceDocumentStore implements EvidenceDocumentStore {
  static key(projectId: string): string {
    return `mindverse:evidence:docs:${projectId}`;
  }

  private read(projectId: string): EvidenceDocument[] {
    const raw = localStorage.getItem(LocalEvidenceDocumentStore.key(projectId));
    return raw ? (JSON.parse(raw) as EvidenceDocument[]) : [];
  }

  private write(projectId: string, docs: EvidenceDocument[]): void {
    localStorage.setItem(LocalEvidenceDocumentStore.key(projectId), JSON.stringify(docs));
  }

  async list(projectId: string): Promise<EvidenceDocument[]> {
    return this.read(projectId);
  }

  async save(doc: EvidenceDocument): Promise<void> {
    const docs = this.read(doc.projectId);
    const index = docs.findIndex(
      (d) => d.sourceId === doc.sourceId && d.version === doc.version,
    );
    if (index >= 0) docs[index] = doc;
    else docs.push(doc);
    this.write(doc.projectId, docs);
  }

  async softDelete(sourceId: string, projectId: string): Promise<void> {
    const docs = this.read(projectId);
    for (const doc of docs) if (doc.sourceId === sourceId) doc.deleted = true;
    this.write(projectId, docs);
  }

  /** 第一次使用時寫入種子；已有資料就不動（避免覆寫使用者改動） */
  async seedIfEmpty(
    projectId: string,
    seed: EvidenceDocument[] = SEED_EVIDENCE_DOCUMENTS,
  ): Promise<void> {
    if (this.read(projectId).length > 0) return;
    this.write(projectId, seed.filter((d) => d.projectId === projectId));
  }
}

export const PROJECT_ID = "default-project";

/**
 * 種子資料：五份來源、六筆紀錄。
 * 分別用來驗證四條過濾規則（最新版 / 刪除 / scope）。
 */
export const SEED_EVIDENCE_DOCUMENTS: EvidenceDocument[] = [
  {
    sourceId: "doc-shot-language",
    projectId: PROJECT_ID,
    version: 1,
    deleted: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    title: "机位语言规范",
    text: "机位描述应写明景别与角度。旧版规范没有要求主体一致性。",
  },
  {
    sourceId: "doc-shot-language",
    projectId: PROJECT_ID,
    version: 2,
    deleted: false,
    updatedAt: "2026-01-05T00:00:00.000Z",
    title: "机位语言规范",
    text: "机位描述应写明景别与角度，并保持主体一致。白模参考优先于文字描述。",
  },
  {
    sourceId: "doc-whitebox-notes",
    projectId: PROJECT_ID,
    version: 1,
    deleted: false,
    updatedAt: "2026-01-02T00:00:00.000Z",
    title: "白模构图注意",
    text: "白模阶段只关注空间关系与机位高度，不要描述材质与灯光。",
  },
  {
    sourceId: "doc-deprecated",
    projectId: PROJECT_ID,
    version: 1,
    deleted: true,
    updatedAt: "2026-01-03T00:00:00.000Z",
    title: "已废弃规范",
    text: "这段文字存在于库里，但文件已被删除，检索时不应出现。",
  },
  {
    sourceId: "doc-other-project",
    projectId: "other-project",
    version: 1,
    deleted: false,
    updatedAt: "2026-01-04T00:00:00.000Z",
    title: "其他项目专用",
    text: "这段文字属于另一个项目，当前项目检索时不应出现。",
  },
];