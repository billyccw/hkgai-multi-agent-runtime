/** 事件階段：描述的是一行日誌「屬於哪個階段」，不是狀態機 */
export type EventPhase =
  | "received" | "planning" | "tooling" | "validating" | "completed" | "blocked";

export type AgentEvent = {
  id: string;
  runId: string;
  phase: EventPhase;
  kind: "stage" | "tool" | "validation" | "error";
  message: string;
  createdAt: string;
  metadata?: Record<string, string | number | boolean | null>;
};