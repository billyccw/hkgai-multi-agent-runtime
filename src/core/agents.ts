import { type CanvasNode, type WorkflowEdge } from "./canvas.ts";
import { type RunRecord } from "./runtime/types.ts";
import { type EvidenceDocument, type EvidenceItem, type RetrievedEvidence } from "./RAG/evidence.ts";
import { retrieve } from "./RAG/retrieval.ts";
import { type LongMemoryEntry } from "./longMemory/longMemory.ts";

type TaskStatus =
  | "pending" | "ready" | "running" | "awaiting_approval"
  | "done" | "failed" | "blocked" | "stale" | "cancelled";

/**
 * 產物的來源邊。分型是關鍵：
 * document = 來自專案文件庫（RAG），必帶版本號
 * artifact = 來自本 run 內某個上游任務的產物
 */
export type ArtifactRef = 
  | { type: "document"; sourceId: string; docVersion: number }
  | { type: "artifact"; artifactId: string }
  | { type: "node"; nodeId: string } // artifact可以来自画布节点
  | { type: "evidence"; evidenceId: string }; // 允许引用RAG证据
/**
 * 產物。刻意不設 kind：
 * 「是不是 evidence」由 derivedFrom 是否含 document 推導，不再另外存一個可能漂移的標籤。
 */
export type Artifact = {
  artifactId: string;          // art-<taskId>-<key>，確定性、可冪等覆寫
  producedBy: string;          // 生產者 taskId
  requirementVersion: number;  // 出生版本，供過期判斷
  content: string;
  derivedFrom: ArtifactRef[];  // 一律要交代來源
};

// 待审批动作，具体需要审批的是创建节点并连线（add_node）
export type PendingAction = {
  actionId: string;
  taskId: string;
  requirementVersion: number;
  payload: {
    title: string;
    textContent: string;
    connectFrom: string;
  };
};

export type Task = {
  id: string;
  role: "retriever" | "composer" | "critic";
  status: TaskStatus;
  dependsOn: string[];
  targetNodeId: string | null;
  requirementVersion: number;
  attempts: number; maxAttempts: number;
  outputRefs: Artifact[];      // 只有生產者寫；寫入後不可變
  workflow?: { name: string; done: boolean }[];
  error?: string;     // task失敗原因
  slot: number | null; // 为add node task记录机位
};

export type ToolContext = {
  task: Task;
  inputs: Artifact[];                              // ← 由 stepRun 依 dependsOn 解析好
  snapshot: { nodes: CanvasNode[]; edges: WorkflowEdge[] };   // ← 新增：唯讀畫布
  slot: number | null;
  projectId: string;                  
  instruction: string;                
  evidenceDocuments: EvidenceDocument[];
  evidence: EvidenceItem[];       
  longMemory: LongMemoryEntry[];     
  sleep: (ms: number) => Promise<void>;
};

export type ToolOutput = {
  key: string;                                     // 用來組 artifactId
  content: string;
  derivedFrom?: ArtifactRef[];
};

export type ToolResult = {
  summary: string;
  outputs?: ToolOutput[];
  proposes?: PendingAction;      // ← 新增：提出審批請求
  evidence?: RetrievedEvidence[];
};

export type Tool = (ctx: ToolContext) => Promise<ToolResult>;

function findBrief(snapshot: ToolContext["snapshot"]) {
  const brief = snapshot.nodes.find((n) => n.data.title.trim() === "创意简报");
  if (!brief) {
    const titles = snapshot.nodes.map((n) => n.data.title).join("、") || "（画布为空）";
    throw new Error(`画布上找不到标题为「创意简报」的节点；现有节点：${titles}`);
  }
  return brief;
}

function findReferences(snapshot: ToolContext["snapshot"], briefId: string) {
  const linkedIds = snapshot.edges
    .filter((e) => e.source === briefId || e.target === briefId)
    .map((e) => (e.source === briefId ? e.target : e.source));

  const refs = snapshot.nodes.filter(
    (n) => linkedIds.includes(n.id) && n.data.nodeType === "reference",
  );
  if (refs.length === 0) {
    throw new Error("画布上找不到与「创意简报」相连的参考节点；请先连接一个节点类型为「参考」的节点");
  }
  return refs;
}

/** 把上游 artifact 的內容拼成參考描述 */
function referenceText(inputs: Artifact[]): string {
  return inputs.map((a) => a.content.trim()).filter(Boolean).join("\n");
}

/** 把證據壓成一行摘要，塞進 draft 內容與事件 */
export function evidenceDigest(evidence: EvidenceItem[], maxItems = 2, maxChars = 40): string {
  return evidence
    .slice(0, maxItems)
    .map((e) => {
      const text = e.excerpt.replace(/\s+/g, " ").trim();
      const short = text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
      return `${e.sourceId} v${e.docVersion}：${short}`;
    })
    .join(" / ");
}

/**
 * 角色契約。stepRun 只認識 Task.role（字串），
 * 因此每個角色必須對外提供同樣的三件事，才能被統一調度。
 */
export abstract class agent {
  abstract name: string;
  abstract createWorkflow(): { name: string; done: boolean }[];
  /** 角色專屬工具表：步名 → 實作。沒登記的步名一律視為未授權工具 */
  abstract tools: Record<string, Tool>;
}


export type PlanResult =
  | { ok: true; tasks: Task[]; source: "instruction" | "memory"; count: number }
  | { ok: false; code: string; message: string };

export function verifyDraftSet(
  expectedCount: number,
  drafts: Artifact[],
): { ok: true; summary: string } | { ok: false; reason: string } {
  if (drafts.length !== expectedCount) {
    return { ok: false, reason: `草稿数量不符：预期 ${expectedCount} 份，实得 ${drafts.length} 份` };
  }
  for (const draft of drafts) {
    if (!draft.content.trim()) {
      return { ok: false, reason: `${draft.artifactId} 的内容为空` };
    }
  }
  const sources = new Set(
    drafts.flatMap((d) =>
      d.derivedFrom.filter((r) => r.type === "artifact").map((r) => r.artifactId),
    ),
  );
  if (sources.size === 0) return { ok: false, reason: "草稿未引用任何上游证据" };
  if (sources.size > 1) {
    return { ok: false, reason: `上游证据不一致：${[...sources].join("、")}` };
  }

  // 所有草稿必須引用同一組證據；若有分歧代表各任務吃了不同的檢索結果
  const evidenceSets = drafts.map((draft) =>
    [...new Set(
      draft.derivedFrom.filter((r) => r.type === "evidence").map((r) => r.evidenceId),
    )].sort().join(","),
  );
  if (new Set(evidenceSets).size > 1) {
    return { ok: false, reason: "草稿引用的证据不一致" };
  }

  return { ok: true, summary: `已验证 ${drafts.length} 份草稿，均引用 ${[...sources][0]}` };
}

export type ReplanResult =
  | { ok: true; tasks: Task[] }
  | { ok: false; message: string };

export class plannerAgent extends agent {
  name = "分工Agent";
  tools: Record<string, Tool> = {};      // 規劃者不執行工具
  createWorkflow() {
    return [];                            // 規劃者沒有工作流
  }

  plan = async (
    instruction: string,
    context: { producedShots?: number } = {},
  ): Promise<PlanResult> => {
    // 意圖 A：追加（「追加机位到五个」「增加到 5 个」）
    const append = instruction.match(/(?:追加|增加|扩到|加到|补到)[\s\S]*?([一两三四五六七八九])个/);
    // 意圖 B：拆分（「把创意简报拆成三个机位」）
    const split = /创意简报[\s\S]*?拆/.test(instruction);

    let count: number;
    let firstSlot: number;
    let source: "instruction" | "memory";

    if (append) {
      count = "一两三四五六七八九".indexOf(append[1]) + 1;
      const produced = context.producedShots ?? 0;

      if (produced <= 0) {
        return {
          ok: false, code: "missing_memory",
          message: "长期记忆中没有已有机位的记录，无法追加；请先说「将创意简报拆开成 N 个机位」",
        };
      }
      if (count <= produced) {
        return {
          ok: false, code: "invalid_target",
          message: `已有机位 ${produced} 个，追加目标 ${count} 个没有意义（目标必须大于现有数量）`,
        };
      }

      firstSlot = produced + 1;
      source = "memory";
    } else if (split) {
      const explicit = instruction.match(/([一两三四五六七八九])个/);
      count = explicit ? "一两三四五六七八九".indexOf(explicit[1]) + 1 : 3;
      firstSlot = 1;
      source = "instruction";
    } else {
      return { ok: false, code: "unsupported_intent", message: "未能拆分合理任务." };
    }

    const tasks: Task[] = [];
    tasks.push({
      id: "task_1", role: "retriever", status: "pending", dependsOn: [],
      targetNodeId: "brief", requirementVersion: 1,
      attempts: 0, maxAttempts: 5,
      outputRefs: [],                    // ← 取代原本的 inputRefs: [], outputRefs: []
      slot: null,
    });

    const added = count - firstSlot + 1;
    for (let i = 0; i < added; i++) {
      tasks.push({
        id: `task_${i + 2}`, role: "composer", status: "pending", dependsOn: ["task_1"],
        targetNodeId: "brief", requirementVersion: 1,
        attempts: 0, maxAttempts: 5,
        outputRefs: [],
        slot: firstSlot + i,
      });
    }
    
    // critic：依賴所有 composer，做跨任務的一致性驗證
    tasks.push({
      id: `task_${added + 2}`,
      role: "critic",
      status: "pending",
      dependsOn: tasks.filter((t) => t.role === "composer").map((t) => t.id),
      targetNodeId: "brief",
      requirementVersion: 1,
      attempts: 0, maxAttempts: 5,
      outputRefs: [],
      slot: null,
    });
    return { ok: true, tasks, source, count };
  };

  // 接受用户暂停改变需求，目前只接受加/减多机位node数量
  replan = (run: RunRecord, instruction: string): ReplanResult => {
    const m = instruction.match(/(?:改[成变]|变成|改为)[\s\S]*?([一两三四五六七八九])个/);
    if (!m) {
      return { ok: false, message: "未能识别新需求；可接受的写法：改变成 N 个机位（N 为一到九）" };
    }
    const target = "一两三四五六七八九".indexOf(m[1]) + 1;

    const generated = run.approvals.filter((a) => a.decision === "approved").length;
    if (target < generated) {
      return { ok: false, message: `无法撤销已有节点：已生成 ${generated} 个，新需求为 ${target} 个` };
    }

    const retriever = run.tasks.find((t) => t.role === "retriever");
    const composers = run.tasks
      .filter((t) => t.role === "composer")
      .sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0));

    // 已完成的是既成事實：保留 done、版本停在舊版
    const done = composers.filter((t) => t.status === "done");
    // 用「最大機位號」而非「任務數量」：追加 run 的 slot 不是從 1 開始
    const produced = done.reduce((max, t) => Math.max(max, t.slot ?? 0), 0);

    if (target < produced) {
      return { ok: false, message: `无法撤销已有节点：已生成 ${produced} 个，新需求为 ${target} 个` };
    }

    // 未完成的一律標 stale：它們屬於舊版本，不再執行，但保留作為被取代的紀錄
    const stale = composers.filter((t) => t.status !== "done");
    for (const t of stale) t.status = "stale";

    // 依新需求補足；slot 接續最大值，避免重用已用過的機位號
    let nextSlot = produced;
    let nextId = run.tasks.reduce(
      (max, t) => Math.max(max, Number(t.id.split("_")[1]) || 0), 0,
    );
    const added: Task[] = [];
    for (let i = produced; i < target; i++) {
      nextSlot += 1;
      nextId += 1;
      added.push({
        id: `task_${nextId}`,
        role: "composer",
        status: "pending",
        dependsOn: retriever ? [retriever.id] : [],
        targetNodeId: retriever?.targetNodeId ?? null,
        requirementVersion: run.requirementVersion + 1, //replan后版本升级
        attempts: 0, maxAttempts: 5,
        outputRefs: [],
        slot: nextSlot,
      });
    }
    const critic = run.tasks.find((t) => t.role === "critic");
    if (critic) {
      critic.status = "pending";
      critic.dependsOn = [...done, ...added].map((t) => t.id);
      critic.requirementVersion = run.requirementVersion + 1;
      critic.workflow = critic.workflow?.map((s) => ({ ...s, done: false }));
      critic.outputRefs = [];
      critic.error = undefined;
    }

    return { ok: true, tasks: [...(retriever ? [retriever] : []), ...done, ...stale, ...added, ...(critic ? [critic] : [])] };
  };
}

// ── 检索 Agent：無上游輸入，產出特定node的reference ──────────
export class referenceRetrievingAgent extends agent {
  name = "检索Agent";

  createWorkflow() {
    return [
      { name: "learn_instruction", done: false },
      { name: "get_reference", done: false },
    ];
  }

  tools: Record<string, Tool> = {
    learn_instruction: async (ctx) => {
      await ctx.sleep(2000);
      const brief = findBrief(ctx.snapshot);
      const refs = findReferences(ctx.snapshot, brief.id);
      const memoryNote = ctx.longMemory.length
        ? `、${ctx.longMemory.length} 条长期记忆`
        : "";
      return { summary: `已解析指令；载入 ${ctx.inputs.length} 份上游资料${memoryNote}` };
    },

    // 產出 artifact：內容是參考節點的描述，來源記為畫布節點
    get_reference: async (ctx) => {
      await ctx.sleep(2600);
      const brief = findBrief(ctx.snapshot);
      const refs = findReferences(ctx.snapshot, brief.id);
      const query = [ctx.instruction, brief.data.textContent, ...refs.map((r) => r.data.textContent)].join(" ");
      const evidence = retrieve(query, ctx.evidenceDocuments, ctx.projectId);
      return {
        summary: `已取得 ${refs.length} 个参考节点的描述`,
        outputs: [{
          key: "reference",
          content: refs.map((r) => r.data.textContent.trim()).filter(Boolean).join("\n"),
          derivedFrom: [
            { type: "node" as const, nodeId: brief.id },
            ...refs.map((r) => ({ type: "node" as const, nodeId: r.id })),
          ],
        }],
        evidence, 
      };
    },
  };
}

// ── 组成 Agent：依賴上游，必須收到資料才 add node ──────────────────
export class nodeAddingAgent extends agent {
  name = "组成Agent";

  createWorkflow() {
    return [
      { name: "learn_instruction", done: false },
      { name: "process_multi_modal", done: false },
      { name: "add_node", done: false },
    ];
  }

   tools: Record<string, Tool> = {
    // 拿不到上游資料就拒絕執行
    learn_instruction: async (ctx) => {
      await ctx.sleep(2000);
      if (ctx.inputs.length === 0) throw new Error("未收到上游资料，拒绝继续");
      return { summary: `已解析指令；载入 ${ctx.inputs.length} 份上游资料` };
    },

    // 這一步「產出草稿」——把參考节点的文本描述變成自己的 artifact
    process_multi_modal: async (ctx) => {
      await ctx.sleep(2400);
      const text = referenceText(ctx.inputs);
      if (!text) throw new Error("上游资料中没有任何参考描述");
      const digest = evidenceDigest(ctx.evidence);
      const memoryDigest = ctx.longMemory
        .slice(0, 3)
        .map((m) => `${m.key}=${m.value}`)
        .join("；");
      return {
        summary: `已整理参考描述（${text.length} 字）与 ${ctx.evidence.length} 条检索证据`,
        outputs: [{
          key: "draft",
          content:
            `参考描述：${text}` +
            `${digest ? `\n检索证据：${digest}` : ""}` +
            `${memoryDigest ? `\n长期记忆：${memoryDigest}` : ""}`,
          derivedFrom: [
            ...ctx.inputs.map((a) => ({ type: "artifact" as const, artifactId: a.artifactId })),
            ...ctx.evidence.map((e) => ({ type: "evidence" as const, evidenceId: e.evidenceId })),
          ],
        }],
      };
    },

    // 這一步只提案，不寫畫布、不寫 outputRefs，等审批通过
    add_node: async (ctx) => {
      await ctx.sleep(3200);
      const brief = findBrief(ctx.snapshot);       // 只為了取 connectFrom
      const slot = ctx.slot ?? 1;
      const text = referenceText(ctx.inputs);

      return {
        summary: `准备新建「机位 ${slot}」（需审批）`,
        proposes: {
          actionId: `act-${ctx.task.id}-add_node`,
          taskId: ctx.task.id,
          requirementVersion: ctx.task.requirementVersion,
          payload: {
            title: `机位 ${slot}`,
            textContent: `机位 ${slot}\n参考描述：${text}`,
            connectFrom: brief.id,
          },
        },
      };
    },
  };
}

// ── 审核 Agent：驗證所有 composer 的草稿是否一致 ──────────────────
export class criticAgent extends agent {
  name = "审核Agent";

  createWorkflow() {
    return [
      { name: "learn_instruction", done: false },
      { name: "verify_drafts", done: false },
    ];
  }

  tools: Record<string, Tool> = {
    learn_instruction: async (ctx) => {
      await ctx.sleep(1500);
      if (ctx.inputs.length === 0) throw new Error("未收到任何草稿，无法审核");
      return { summary: `已解析指令；待审核草稿 ${ctx.inputs.length} 份` };
    },

    verify_drafts: async (ctx) => {
      await ctx.sleep(1800);
      const verdict = verifyDraftSet(ctx.task.dependsOn.length, ctx.inputs);
      if (!verdict.ok) throw new Error(verdict.reason);
      return {
        summary: verdict.summary,
        outputs: [{
          key: "verdict",
          content: verdict.summary,
          derivedFrom: ctx.inputs.map((a) => ({ type: "artifact" as const, artifactId: a.artifactId })),
        }],
      };
    },
  };
}
