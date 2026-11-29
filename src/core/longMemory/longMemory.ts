export type LongMemoryEntry = {
  memoryId: string;          // mem-<key>-v<revision>
  projectId: string;
  key: string;               // 自然鍵，例如 project.shots
  value: string;
  revision: number;
  supersedes: string | null; // 上一版 memoryId（可追溯修訂鏈）
  deleted: boolean;
  provenance: { runId: number; taskId: string | null };
  createdAt: string;
  updatedAt: string;
};

/** 寫入規格：由 runtime 產生，store 只負責落地 */
export type MemoryWrite = {
  projectId: string;
  key: string;
  value: string;
  provenance: { runId: number; taskId: string | null };
};

export interface LongMemoryStore {
  list(projectId: string): Promise<LongMemoryEntry[]>;
  save(entry: LongMemoryEntry): Promise<void>;
  softDelete(memoryId: string, projectId: string): Promise<void>;
}

/**
 * 活躍視圖：每個 key 取最大 revision；若該版本已刪除，整個 key 視為不存在
 * （與 evidence 文件的「最新版被刪 = 撤回」規則一致）。
 */
export function activeMemory(entries: LongMemoryEntry[]): LongMemoryEntry[] {
  const latestByKey = new Map<string, LongMemoryEntry>();
  for (const entry of entries) {
    const known = latestByKey.get(entry.key);
    if (!known || entry.revision > known.revision) latestByKey.set(entry.key, entry);
  }
  return [...latestByKey.values()]
    .filter((entry) => !entry.deleted)
    .sort((a, b) => a.key.localeCompare(b.key));
}

/** 依現有紀錄算出下一版：revision 遞增、supersedes 指向上一版 */
export function nextMemoryEntry(
  entries: LongMemoryEntry[],
  write: MemoryWrite,
  now = "2026-01-01T00:00:00.000Z",
): LongMemoryEntry {
  const sameKey = entries
    .filter((e) => e.projectId === write.projectId && e.key === write.key)
    .sort((a, b) => b.revision - a.revision);

  const revision = (sameKey[0]?.revision ?? 0) + 1;
  return {
    memoryId: `mem-${write.key}-v${revision}`,
    projectId: write.projectId,
    key: write.key,
    value: write.value,
    revision,
    supersedes: sameKey[0]?.memoryId ?? null,
    deleted: false,
    provenance: write.provenance,
    createdAt: now,
    updatedAt: now,
  };
}

export class InMemoryLongMemoryStore implements LongMemoryStore {
  private entries: LongMemoryEntry[];
  constructor(seed: LongMemoryEntry[] = []) {
    this.entries = seed.map((e) => ({ ...e }));
  }
  async list(projectId: string): Promise<LongMemoryEntry[]> {
    return this.entries.filter((e) => e.projectId === projectId).map((e) => ({ ...e }));
  }
  async save(entry: LongMemoryEntry): Promise<void> {
    const index = this.entries.findIndex((e) => e.memoryId === entry.memoryId);
    if (index >= 0) this.entries[index] = { ...entry };
    else this.entries.push({ ...entry });
  }
  async softDelete(memoryId: string, projectId: string): Promise<void> {
    for (const entry of this.entries) {
      if (entry.memoryId === memoryId && entry.projectId === projectId) entry.deleted = true;
    }
  }
}

export class LocalLongMemoryStore implements LongMemoryStore {
  static key(projectId: string): string {
    return `mindverse:longMemory:${projectId}`;
  }
  private read(projectId: string): LongMemoryEntry[] {
    const raw = localStorage.getItem(LocalLongMemoryStore.key(projectId));
    return raw ? (JSON.parse(raw) as LongMemoryEntry[]) : [];
  }
  private write(projectId: string, entries: LongMemoryEntry[]): void {
    localStorage.setItem(LocalLongMemoryStore.key(projectId), JSON.stringify(entries));
  }
  async list(projectId: string): Promise<LongMemoryEntry[]> {
    return this.read(projectId);
  }
  async save(entry: LongMemoryEntry): Promise<void> {
    const entries = this.read(entry.projectId);
    const index = entries.findIndex((e) => e.memoryId === entry.memoryId);
    if (index >= 0) entries[index] = entry;
    else entries.push(entry);
    this.write(entry.projectId, entries);
  }
  async softDelete(memoryId: string, projectId: string): Promise<void> {
    const entries = this.read(projectId);
    for (const entry of entries) if (entry.memoryId === memoryId) entry.deleted = true;
    this.write(projectId, entries);
  }
}