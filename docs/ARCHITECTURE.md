# Architecture

本文件描述實際實作的邊界、持久化保證、安全假設與已知限制。內容以程式碼為準，不以設計意圖為準。

---

## 1. 分層

```
┌─────────────────────────────────────────────────────────────┐
│ app/page.tsx                                                │
│  畫布 · 任務看板 · 事件流 · 審批/恢復/暫停面板 · 記憶面板      │
│  唯一的推進迴圈：drive(start)                                │
└───────────────┬─────────────────────────────────────────────┘
                │ startRun / stepRun / decideAction / replanRun
┌───────────────▼─────────────────────────────────────────────┐
│ core/multiAgents.ts                                         │
│  狀態機 · 調度 · 依賴解析 · 審批 · 重規劃 · 重試/逾時/預算     │
└───┬───────────────────┬───────────────────┬─────────────────┘
    │                   │                   │
┌───▼──────────┐ ┌──────▼────────┐ ┌────────▼──────────────┐
│ core/agents.ts│ │ core/RAG/*    │ │ core/longMemory/*     │
│ 角色與工具    │ │ 文件庫 + 檢索 │ │ 長期記憶              │
└───────────────┘ └───────────────┘ └───────────────────────┘
    │                   │                   │
┌───▼───────────────────▼───────────────────▼─────────────────┐
│ runtime/: types.ts · events.ts · store.ts · recovery.ts      │
└─────────────────────────────────────────────────────────────┘
```

依賴方向單向向下。**`runtime/events.ts` 是葉節點**（不 import 任何模組），因為在
`--experimental-strip-types` 下 `import { type X }` 仍會建立執行期模組載入邊；
若 `types.ts` 反向 import `multiAgents.ts`，會形成
`agents → types → multiAgents → agents` 的循環，在特定 import 順序下觸發 TDZ。

---

## 2. 核心概念

| 概念 | 型別 | 擁有者 | 生命週期 |
|---|---|---|---|
| 執行 | `RunRecord` | `RunStore` | 從建立到被新 run 取代（不清除） |
| 任務 | `Task` | `RunRecord.tasks` | 屬於單一 run |
| 產物 | `Artifact` | **生產者的 `task.outputRefs`** | 屬於該任務；重算時覆寫同一 id |
| RAG 來源文件 | `EvidenceDocument` | `EvidenceDocumentStore` | 專案層，可有版本、可軟刪除 |
| RAG 證據 | `EvidenceItem` | **`RunRecord.evidence`** | 屬於該 run；寫入後不再變動 |
| 長期記憶 | `LongMemoryEntry` | `LongMemoryStore` | 專案層，可修訂、可刪除 |
| 事件 | `AgentEvent` | `RunRecord.events` | 只增不刪 |

### 三條獨立的資料路徑

```
Artifact   ：task.outputRefs   ← 由 dependsOn 的上游解析（沿 DAG 傳遞）
Evidence   ：run.evidence      ← run 層級共享，任何任務可讀（不沿 DAG）
LongMemory ：獨立 store        ← run 啟動時快照進 run.baseLongMemory
```

**為什麼 Evidence 不放進 Artifact**：Artifact 的語義是「某個任務的產出」，
沿依賴邊傳遞；而檢索結果是「這個 run 查到了什麼」，屬 run 層級。
若把證據塞進 Artifact，等於要求所有想讀證據的任務都得依賴檢索任務，
一旦出現第二個檢索點就要插假依賴邊。

---

## 3. 執行模型

### 3.1 兩個入口

```ts
startRun(request, store)   // 驗證 → 規劃 → 落盤 → 回傳 run（status = running）
stepRun(run, deps)         // 執行「一輪」，回傳是否還有進展
```

`stepRun` 是**協作式**：不做執行緒、不做背景迴圈，由 `page.tsx` 的 `drive` 反覆呼叫。
每一輪：

1. 終態守衛（`status !== "running"` → 直接 return false）
2. 有待審批 → 停下
3. 就緒提升（`dependsOn` 全部 `done` 的 `pending` → `ready`）
4. 選出 `ready ∪ running` 的前 `maxConcurrency`（預設 3）個任務
5. 若無可執行任務 → 分類為 `blocked` 或 `completed`
6. 為每個任務取下一步工具、解析 `inputs`、並行呼叫工具
7. 依序寫回：失敗處理 → 偽造來源檢查 → 產物 → 證據 → 提案 → 標記步驟完成
8. 本輪最後一步完成的任務 → `done`

### 3.2 為什麼要「一輪」而不是「一個任務」

一輪內多個任務並行，事件才會同時出現，畫面能看出並行；而寫回是**依序**的，
所以結果可重現（`results` 的順序 = `plans` 的順序）。

### 3.3 檢查點

只有 `page.tsx` 在**每輪邊界**呼叫 `store.saveRun(run)`。
工具執行到一半重新整理，該輪的副作用不會被記錄——下一輪會重跑同一步。
由於產物與證據的 id 都是確定性的（`art-<taskId>-<key>`、`ev-<taskId>-<n>`），
重跑只是覆寫同一筆，不會產生重複。

---

## 4. 依賴與並行

- `Task.dependsOn` 同時表達**順序**與**資料來源**：`resolveInputs` 把上游
  `outputRefs` 攤平後傳給工具。
- 就緒條件：所有 `dependsOn` 的任務 `status === "done"`。
- 並行上限 `maxConcurrency = 3`（可按 `stepRun` 的 deps 覆寫）。
- `stale` 任務永遠不會 `done`，因此依賴它的任務不會啟動——重規劃後由新任務接手。

**已知耦合**：`dependsOn` 把「順序依賴」與「資料依賴」混在一起。
若未來出現「只需要順序、不需要資料」的任務，需拆成獨立欄位（例如 `consumes`）。

---

## 5. 狀態機

### RunStatus

| 狀態 | 進入條件 | 離開條件 |
|---|---|---|
| `running` | `startRun` 成功 | `stepRun` 判定終態 |
| `awaiting_approval` | 有 `pendingActions` | 全部決定後回 `running` |
| `paused` | 使用者按暫停，或改變需求後等待輸入 | 續跑或 replan |
| `completed` | 所有任務 `done` | 終態 |
| `blocked` | 存在 `failed` / `cancelled` / 卡住的任務 | 終態 |
| `cancelled` | 使用者放棄恢復或取消 | 終態 |

### TaskStatus

| 狀態 | 意義 |
|---|---|
| `pending` | 依賴未滿足 |
| `ready` | 可執行（也包含「等待重試」） |
| `running` | 本輪正在執行工具 |
| `awaiting_approval` | 提出提案，等待使用者 |
| `done` | 所有步驟完成 |
| `failed` | 重試耗盡或不可重試的錯誤（預算、偽造來源） |
| `stale` | 需求已變更，屬於舊版本，不再執行 |
| `cancelled` | 使用者拒絕該任務的提案 |
| `blocked` | 保留給舊版相容；目前由 run 層級的 `blocked` 表達 |

**`blocked` 的來源**：`stepRun` 在無可執行任務時，找出第一個非 `done`/`stale` 的任務，
把它的 `error` 寫進阻塞事件，讓使用者知道「為什麼停」。

---

## 6. 失敗處理

| 情況 | 行為 |
|---|---|
| 工具拋錯 | `attempts += 1`；未達 `maxAttempts`（5）→ 回到 `ready`，下一輪重跑同一步 |
| 工具逾時（預設 5 s） | 同上，訊息標示「结果不确定」 |
| 工具預算耗盡（50 次） | 不可重試，直接 `failed` |
| 請求未授權的工具 | 直接 `failed`（角色白名單） |
| 產物引用未經手的來源 | 直接 `failed`（偽造來源檢查） |
| 任務被拒絕 | `cancelled`，其餘任務繼續，最終 run `blocked` |

**逾時重試的前提**：目前工具是純模擬（只 `sleep` 與回傳資料），逾時不會留下副作用，
因此可安全重試。一旦工具具備真實副作用，逾時必須記錄為「狀態未知」並走
effect journal 補償，不可盲目重試——這是刻意的技術債，已列在限制。

---

## 7. 持久化

### 7.1 儲存體

| Key | 內容 | 寫入時機 |
|---|---|---|
| `mindverse:runtime:runIdList` | run id 清單 | `saveRun` |
| `mindverse:runtime:run:<id>` | `RunRecord` 全文 | 每輪邊界、審批決定後 |
| `mindverse:evidence:docs:<projectId>` | `EvidenceDocument[]` | 種子初始化 |
| `mindverse:longMemory:<projectId>` | `LongMemoryEntry[]` | run 完成 |

### 7.2 保證

- **只有輪邊界是檢查點**：工具執行中的狀態不落盤。
- **可重放**：確定性 id + 幂等寫回，重跑同一輪不會產生重複產物或證據。
- **恢復判定**：`status === "running"` 即視為中斷（沒有背景程序，`running` 只可能來自崩潰）。
- **放棄**：`cancelRun` 把未完成任務與 run 都標為 `cancelled` 並落盤。

### 7.3 不保證

- 多分頁同時操作同一 run。
- 跨裝置同步（無後端）。
- 舊 run 的瀏覽介面（只恢復最後一個）。

---

## 8. 審批

- 提案由工具回傳 `proposes`，`stepRun` 只登記到 `run.pendingActions`，**不執行**。
- `actionId = act-<taskId>-<stepName>`，確定性；重放時若已決策則幂等收尾。
- 審批記錄 `actionId + requirementVersion + decision + decidedAt`。
- **版本綁定**：決定時比對 `action.requirementVersion` 與 `run.requirementVersion`；
  不符即視為過期，移除該提案、把任務轉 `stale`、不寫入任何審批記錄。
- 副作用是**模擬的**：不修改畫布，事件明寫「模拟，不会修改画布」。

---

## 9. 需求變更（replan）

- 觸發：run 處於 `paused`，使用者輸入「改变成 N 个机位」。
- 語義：
  - 已完成（`done`）的任務保留，版本停在舊版
  - 未完成的任務轉 `stale`（不再執行，但保留作為被取代的紀錄）
  - 補足差額，新任務掛 `requirementVersion + 1`
  - 清空 `pendingActions`（舊提案全部作廢）
- 約束：
  - 目標數量不得小於已產出的最大機位號（無法撤銷已完成的節點）
  - 無法辨識的句型 → 維持 `paused` 並回報可接受的寫法
- 版本遞增只在 replan 一處發生，避免版本漂移。

---

## 10. RAG

### 10.1 資料

```ts
type EvidenceDocument = { sourceId; projectId; version; title; text; deleted; updatedAt }
type EvidenceItem     = { evidenceId; sourceId; docVersion; excerpt; span; score; retrievedByTaskId }
```

### 10.2 四條過濾規則

`selectEligible(documents, projectId)`：

1. `projectId` 相符（存取範圍）
2. `!deleted`（尊重刪除）
3. `version === max(version)` for that `sourceId`（尊重版本）
4. 最新版被刪除 → 整份撤回，**不回退舊版**

### 10.3 檢索

- 正規化：全形空白 → 半形、轉小寫（保持字串長度，`span` 可直接對回原文）
- 分詞：CJK 取相鄰二字 bigram；拉丁數字按非字母切
- 評分：`Σ (tf / 文長) × idf`，`idf = log(1 + N/df)`
- 排序：分數降序，同分按 `sourceId` 字典序 → 同輸入必得同結果

### 10.4 寫入 run

- 工具回傳 `evidence`（`RetrievedEvidence[]`，尚無 id）
- `stepRun` 指派 `evidenceId = ev-<taskId>-<n>`，以 id 去重後 append 到 `run.evidence`
- **順序要求**：證據必須在偽造來源檢查「之後」才 append，否則工具可以在同一輪
  自造證據再引用
- 草稿的 `derivedFrom` 同時包含 `artifact` 與 `evidence` 引用；審核角色檢查
  所有草稿引用同一組證據

### 10.5 證據的凍結

`EvidenceItem` 自帶 `excerpt`，所以 run 是自足的文字證據；文件之後被改版或刪除，
不影響既有引用。**目前 UI 不顯示「來源已刪除／已更新」的狀態**（見限制）。

---

## 11. 長期記憶

### 11.1 模型

```ts
type LongMemoryEntry = {
  memoryId; projectId; key; value; revision; supersedes; deleted; provenance; createdAt; updatedAt
}
```

- **可修訂**：同 key 再寫 → `revision + 1`、`supersedes` 指向上一版
- **可刪除**：軟刪除；活躍視圖中「最新版被刪 → 該 key 撤回」
- **可持久**：獨立 store，與證據的 key 空間完全分離

### 11.2 寫入與讀取

| 方向 | 時機 | 內容 |
|---|---|---|
| 寫 | run `completed` 時 | `project.shots` = 已完成 composer 的最大 slot；`run.<runId>.summary` = 本次摘要 |
| 讀 | `startRun` | 快照進 `run.baseLongMemory`，供規劃與工具使用 |

### 11.3 跨 run 增量規劃

```
使用者：追加机位到五个
  → 讀 project.shots（例如 3）
  → 只規劃差額（slot 4、5）
  → 無記憶時直接 blocked（沒有已有机位的紀錄）
```

這是此功能的核心價值：**同一句指令，有記憶成功、無記憶失敗**。

### 11.4 與證據的隔離

| | 證據 | 長期記憶 |
|---|---|---|
| 型別 | `EvidenceDocument` / `EvidenceItem` | `LongMemoryEntry` |
| Store | `EvidenceDocumentStore` | `LongMemoryStore` |
| Key 空間 | `mindverse:evidence:*` | `mindverse:longMemory:*` |
| 能否成為引用來源 | 是（`derivedFrom: evidence`） | **否**（只能作為上下文） |

刪除記憶不影響檢索；刪除文件不影響記憶。此隔離有測試覆蓋。

---

## 12. 安全與信任邊界

1. **工具白名單**：任務只能呼叫自己所屬角色的工具，否則 `failed`。
2. **輸入驗證**：`parseSnapshot` 檢查節點、邊、位置、版本與遠端圖片 URL。
3. **不可信資料**：檢索文字、匯入 JSON、工具回應都只當資料；
   模型無法透過這些內容取得授權（沒有任何執行外部命令的能力）。
4. **偽造來源檢查**：產物的 `derivedFrom` 只能引用本次實際取得的
   `inputs`（artifact）或 `run.evidence` 中已存在的證據。
5. **無 secrets**：無 API key、無 `.env`、無外部請求、無遙測。
6. **事件不含私有推理**：事件只記錄「做了什麼」與結果摘要，
   不記錄內部思考過程（本來也沒有 LLM）。
7. **無 shell**：不存在 `child_process` 或任何系統呼叫。

---

## 13. 限制

| 限制 | 影響 | 若要做 |
|---|---|---|
| 畫布不變 | 審批後畫面上不會多出節點 | 接上真正寫入（需先解決多分頁衝突） |
| 單分頁 | 兩頁同開會互相覆蓋 run | 加鎖或改用 IndexedDB + 版本號 |
| 逾時重試假設工具無副作用 | 接真實工具後可能重複副作用 | effect journal + unknown 狀態 |
| 檢索為 lexical | 同義詞／跨語言召回差 | embedding 或同義詞表 |
| 只恢復最後一個 run | 無法回看歷史 | run 列表 UI |
| 文件唯讀 | 無法在 UI 改版／刪除 | 文件管理面板（會讓證據生命週期可視） |
| 證據生命週期未顯示 | 來源變動後引用仍可追溯，但畫面未標示 | 以 `docVersion` 對照當前 store 計算狀態 |
| 偽造來源無測試 | 防線存在但未覆蓋 | 讓 tool table 可注入 |
| `dependsOn` 混用順序與資料 | 無法表達「只依賴順序」 | 加 `consumes` |

---

## 14. 測試策略

| 層級 | 做法 |
|---|---|
| 純函式 | 檢索過濾、分詞、記憶修訂鏈、草稿驗證 → 直接呼叫，不經 runtime |
| Runtime | 以 `MemoryRunStore` 在 node 內跑完整流程，`sleep` 注入為 no-op |
| 故障注入 | `StepDeps.shouldFailTool`、`toolTimeoutMs`、`maxToolCalls` 三個旋鈕 |
| 恢復 | 存檔 → 重新載入 → 續跑，斷言 id 不重複 |
| 不依賴瀏覽器 | 所有 runtime 測試不需要 `localStorage`（由 `MemoryRunStore` 提供） |

**測試數量**：58 個案例、約 250 ms，涵蓋協作、故障注入、復原、需求變更、
審批、取消、惡意／過期證據、限制、RAG 過濾、跨 run 記憶。

---

## 15. 檔案地圖

| 檔案 | 職責 |
|---|---|
| `src/core/agents.ts` | 角色定義、任務型別、工具實作、規劃與重規劃、草稿驗證 |
| `src/core/multiAgents.ts` | `startRun` / `stepRun` / `decideAction` / `replanRun`、調度與寫回 |
| `src/core/RAG/evidence.ts` | 來源文件型別、store、種子資料 |
| `src/core/RAG/retrieval.ts` | 合法文件篩選、分詞、TF-IDF |
| `src/core/longMemory/longMemory.ts` | 記憶型別、store、活躍視圖、下一版計算 |
| `src/core/runtime/types.ts` | `RunRecord` / `RunStatus` / `RunTraceView` |
| `src/core/runtime/events.ts` | `EventPhase` / `AgentEvent`（葉節點） |
| `src/core/runtime/store.ts` | `RunStore` 介面、Local / InMemory |
| `src/core/runtime/recovery.ts` | 中斷判定、取消 |
| `src/app/page.tsx` | 唯一推進迴圈、所有面板與看板 |