import { type Task, type PendingAction } from "../agents.ts";
import { type AgentEvent } from "./events.ts";
import { type CanvasNode, type WorkflowEdge } from "../canvas.ts";
import { type EvidenceDocument, type EvidenceItem } from "../RAG/evidence.ts";
import { type LongMemoryEntry } from "../longMemory/longMemory.ts";

export type RunStatus =
  | "running"
  | "awaiting_approval"
  | "paused"  
  | "completed" | "blocked" | "cancelled";

export type ApprovalRecord = {
  actionId: string;
  requirementVersion: number; 
  decision: "approved" | "rejected";
  decidedAt: string;
};

export type RunRecord = {
  runId: number;
  projectId: string;
  requirementVersion: number;
  requirements: { version: number; text: string; createdAt: string }[];
  baseSnapshot: { nodes: CanvasNode[]; edges: WorkflowEdge[] }; // 啟動當下的畫布快照：工具的唯讀視圖，執行期間不變 
  tasks: Task[];
  events: AgentEvent[];
  pendingActions: PendingAction[]; // 当前在等待使用者批准的提案（三個 composer 可能同輪提出多筆） 
  approvals: ApprovalRecord[]; // 已決策的紀錄：去重 + 版本綁定
  status: RunStatus;
  output?: string;
  usage: { toolCalls: number }; // 计算run消耗的资源，决定失败后是否重试
  baseEvidenceDocuments: EvidenceDocument[];      // 本次 run 可用的RAG证据
  evidence: EvidenceItem[];                       // 本次 run 累積的RAG证据
  baseLongMemory: LongMemoryEntry[];   // 本次 run 可用的長期記憶快照
  memoryHits: { key: string; value: string; usedFor: string }[];
};

export type RunTraceView = {
  id: string;
  runId: number;
  mode: "multi-agent-mock";
  status: RunStatus;
  events: AgentEvent[];
  tasks: Task[];
  pendingActions: PendingAction[];
  approvals: ApprovalRecord[];
  output?: string;
  requirementVersion: number;
  evidence: EvidenceItem[];
  toolCalls: number;
  memoryHits: { key: string; value: string; usedFor: string }[];
};
