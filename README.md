# 可靠的多智能體執行系統

在既有的 React Flow 畫布之上，實作一個**可復原的多 Agent 執行系統**：確定性角色、本機工具、
無需模型金鑰、完全離線。全部狀態在瀏覽器內，可跨重新整理恢復。

- 執行環境：Node.js 22.18+、npm
- 執行網址：http://localhost:3061
- 測試：`npm test`（58 個案例，約 250 ms，不啟動瀏覽器、不需網路）

---

## 快速開始

```sh
npm install
npm run dev          # http://localhost:3061
npm test             # 離線單元 + 整合測試
npm run typecheck
npm run build && npm start
```

更換連接埠：`npm run dev -- --port 3062`

---

## 這個專案做了什麼

一次「執行（run）」由一個需求文字驅動，拆解成多個角色協作的任務圖：

```
分工Agent（規劃，不執行工具）
   └─► 检索Agent（task_1）        畫布參考 + RAG 檢索
          └─► 组成Agent × N        草稿 → 提案新增節點（需審批）
                 └─► 审核Agent     跨任務一致性驗證
```

四個可觀察的能力：

| 能力 | 表現 |
|---|---|
| **依賴與並行** | 组成Agent 等检索Agent 完成才啟動；多個组成Agent 同輪並行（上限 3） |
| **持久與復原** | 每輪結束落盤；重新整理後偵測中斷、可續跑或放棄；不重複產生副作用 |
| **審批與需求變更** | 寫入畫布是模擬副作用，須逐筆批准；執行中可改變需求（replan），舊審批自動作廢 |
| **RAG 與長期記憶** | 檢索帶來源與版本；跨 run 累積專案記憶，並用於下一次規劃 |

---

## 題目目標對照

| 題目要求（README 第 36–41 行） | 實作 | 驗證 |
|---|---|---|
| 至少三個職責明確的角色、資料交接、依賴、並行、衝突處理、失敗傳遞 | 檢索／組成／審核三個執行角色 + 規劃角色；`dependsOn` 決定順序，`outputRefs` 傳資料；同輪 `Promise.all`；審核角色檢出「草稿引用了不一致的證據」；工具失敗會傳播成 `failed` → `blocked` | `runtime-scheduling`、`runtime-critic` |
| 重新整理後保留進度、復原不重複副作用、處理工具結果不確定 | `RunStore` 於每輪邊界落盤；`isInterrupted` 偵測 `running`；`artifactId` 確定性 + 幂等寫回；逾時訊息標示「结果不确定」 | `runtime-recovery`、`evidence-runtime` |
| 限制重試、逾時、並行與工具用量；區分完成／阻塞／取消 | 並行上限 3、單任務重試上限 5、單次工具逾時 5 s、整輪工具呼叫上限 50；`completed` / `blocked` / `cancelled` 三種終態 | `runtime-limits` |
| 長期記憶與 RAG 證據分開；檢索呈現來源並遵守版本、刪除、範圍 | 兩個獨立 store（`mindverse:evidence:*` 與 `mindverse:longMemory:*`）、兩組獨立型別、兩條獨立資料路徑；`selectEligible` 四條過濾規則 | `evidence-retrieval`、`long-memory` |
| 執行中接受需求變更；防止舊結果與舊審批授權變更後的工作；模擬副作用須明確審批 | `replanRun`：未完成任務轉 `stale`、版本 +1；審批綁定 `requirementVersion`，不符即作廢；提案只登記不執行 | `runtime-replan`、`runtime-approval` |
| 限制工具並驗證參數；檢索文字／匯入／工具回應皆為不可信資料 | 角色級工具白名單；`parseSnapshot` 驗證畫布；產物不得引用未經手的來源（`derivedFrom` 檢查）；無 shell、無外部請求 | `evidence-runtime`、`canvas` |
| 以精簡摘要與事件呈現角色、進度、阻塞、版本、證據 | 事件流 + 任務看板（狀態／產物數／依賴／重試次數）、RAG 證據面板、長期記憶面板 | 手動操作（見下） |

---

## 已實作

**執行核心**
- 確定性規劃：`拆分`（可省略數量，預設 3）與 `追加`（需長期記憶）兩種意圖
- 任務狀態機：`pending → ready → running → awaiting_approval → done / failed / stale / cancelled`
- 協作式調度：`startRun`（驗證 + 規劃）+ `stepRun`（一輪），由畫面驅動，可觀察每個事件
- 依賴解析（`dependsOn` → 上游 `outputRefs`）、並行上限、失敗傳播
- 每輪邊界落盤，重新整理後可續跑或放棄

**可靠性**
- 工具重試（上限 5）、單次逾時（5 s）、整輪工具預算（50 次）
- 逾時／錯誤資訊明確寫入 `task.error`，並在阻塞事件中說明
- 產物與證據均為確定性 id，重跑幂等
- 審批綁定需求版本；版本不符的待審批直接作廢並轉 `stale`

**需求變更**
- 執行中暫停 → 改變機位數 → 重規劃；未完成任務轉 `stale`，已完成保留舊版本
- 新任務掛新版本，審批自然對齊；舊審批不會授權新工作

**RAG**
- 5 份種子來源（含一份雙版本、一份已刪除、一份他專案）
- 合法文件：本專案 + 未刪除 + 最新版本（最新版被刪則整份撤回）
- TF-IDF 檢索（CJK bigram），同分按 `sourceId` 排序，結果可重現
- 檢索結果寫入 `run.evidence`，草稿的 `derivedFrom` 引用證據，審核角色驗證一致性

**長期記憶**
- 可持久、可修訂（`revision` + `supersedes` 鏈）、可刪除（軟刪除）
- run 完成時寫入 `project.shots`（累計機位數）與 `run.<runId>.summary`
- `追加機位到 N 個`：由記憶算出還差幾個，只規劃差額（slot 接續）
- 記憶為空時追加指令直接阻塞——「沒有記憶就做不到」是設計上的反事實證明

**介面**
- 畫布（沿用 starter）、任務看板、事件流、審批／恢復／暫停面板
- RAG 證據面板（來源、版本、摘要、分數）、長期記憶面板（列出／刪除／本次已使用）

---

## 未實作（明確聲明）

| 項目 | 說明 |
|---|---|
| 真實模型 | 所有角色為確定性規則，無 LLM 呼叫；真實模型整合未做 |
| 畫布寫入 | 審批通過只記錄「模擬副作用」，**不修改畫布**（沿用 starter 的既定行為） |
| 多分頁 | 單一分頁假設；兩個分頁同時操作同一 run 沒有保護 |
| Run 歷史 UI | 只恢復最後一個 run；較早的 run 仍在 `localStorage` 但無瀏覽介面 |
| 文件管理 UI | 來源文件由種子寫入後唯讀；改版／刪除只能透過程式或 DevTools |
| 證據生命週期顯示 | 來源被刪除／改版後，舊引用仍可追溯，但畫面未標示其狀態 |
| 檢索品質 | 純 lexical（TF-IDF），同義詞與跨語言查詢召回差；未做 embedding |
| 偽造來源的測試覆蓋 | `derivedFrom` 防線存在，但工具不可注入，尚無對應測試 |
| 後端／驗證／媒體生成 | 無，全在本機瀏覽器 |

---

## 操作說明（建議演示順序）

1. **依賴與並行**：輸入「将创意简报拆开成三个机位」→ 送出。前幾秒只有 `task_1` 在跑，
   完成後三個组成Agent **同一輪同時**出現「开始 learn_instruction」。
2. **審批**：三張卡片出現後全部「允许」→ 狀態 `completed`。卡片內容包含
   `参考描述`、`检索证据`、`长期记忆`。試一次「拒绝」→ 該任務 `cancelled`，最終 `blocked`。
3. **RAG**：「RAG 证据」面板列出 `doc-shot-language v2`、`doc-whitebox-notes v1`；
   `v1` 與已刪除、他專案的文件都不會出現。
4. **中斷恢復**：跑到一半重新整理 → 「检测到上一次执行意外中断」→「继续执行」，
   已完成任務不重跑、事件編號連續。
5. **需求變更**：執行中按暫停（送出鈕變 ✕）→ 輸入「改变成五个机位」→ 套用 →
   舊任務轉 `stale`、新增任務、事件顯示「需求已更新至第 2 版」。
6. **長期記憶**：完成後面板出現 `project.shots`；再輸入「追加机位到五个」→
   只規劃 **2 個** 新機位（slot 4、5），卡片標題為「机位 4」「机位 5」。
   刪除 `project.shots` 後再執行同一句 → 直接 `blocked`。

---

## 測試

```sh
npm test
```

`package.json` 的指令為：

```sh
node --experimental-strip-types --test tests/*.test.ts
```

58 個案例，涵蓋題目要求的七類場景：

| 類別 | 檔案 | 案例數 |
|---|---|---|
| 協作（依賴、並行、交接） | `runtime-scheduling.test.ts` | 6 |
| 故障注入 | `runtime-scheduling.test.ts`、`evidence-runtime.test.ts` | 2 |
| 無重複副作用的復原 | `runtime-recovery.test.ts`、`evidence-runtime.test.ts` | 3 |
| 需求變更 | `runtime-replan.test.ts` | 4 |
| 審批 | `runtime-approval.test.ts` | 5 |
| 取消 | `runtime-approval.test.ts`、`runtime-recovery.test.ts` | 2 |
| 惡意／過期證據 | `runtime-approval.test.ts`、`runtime-critic.test.ts`、`long-memory.test.ts` | 4 |
| 限制（重試／逾時／預算） | `runtime-limits.test.ts` | 5 |
| RAG 過濾規則 | `evidence-retrieval.test.ts` | 8 |
| 長期記憶與跨 run 追加 | `long-memory.test.ts` | 10 |
| 既有 starter 測試 | `canvas.test.ts`、`mockAgent.test.ts` | 7 |

在禁止子行程的受限環境（例如某些沙箱），`node --test` 無法 spawn，
可改用單一行程：

```sh
node --experimental-strip-types --test --test-isolation=none tests/*.test.ts
```

---

## 資料存放

全部在 `localStorage`，無後端、無外送：

| Key | 內容 |
|---|---|
| `mindverse:runtime:runIdList` | 執行過的 run id 清單 |
| `mindverse:runtime:run:<runId>` | 單次 run 的完整紀錄（任務、事件、審批、用量、證據） |
| `mindverse:evidence:docs:<projectId>` | RAG 來源文件（含版本與刪除標記） |
| `mindverse:longMemory:<projectId>` | 長期記憶（含修訂鏈與刪除標記） |

清除方式：DevTools → Application → Local Storage，或 `localStorage.clear()`。
清除後種子文件會在下次執行時重新寫入。

---

## 已知限制

- **畫布不變**：審批是模擬副作用，畫布上的節點不會增加；「已有机位」只存在執行紀錄與長期記憶中。
- **單一分頁**：多分頁同時操作同一 run 未受保護。
- **逾時重試的前提**：目前工具為純模擬（無副作用），因此逾時可安全重試；
  若工具開始產生真實副作用，逾時必須改走 effect journal（狀態 unknown），不可盲目重試。
- **檢索範圍**：固定語料、lexical 演算法，無同義詞擴展。
- **刪除語義**：文件最新版被刪除即整份撤回，不回退到舊版本。
- **記憶寫入時機**：只在 run 完成時寫入；中途放棄不會留下記憶。
- **記憶為 KV**：同一 key 再寫是修訂（`revision` 遞增），活躍視圖只顯示最新版。

---

## 目錄結構

```
src/
  app/
    page.tsx              單一畫面：畫布 + 面板 + 任務看板 + 唯一推進迴圈
    globals.css
  core/
    canvas.ts             畫布型別與快照驗證（starter，未改）
    mockAgent.ts          單代理同步模擬（starter，未改）
    agents.ts             角色、任務型別、工具、規劃與重規劃、草稿驗證
    multiAgents.ts        startRun / stepRun / decideAction / replanRun
    RAG/
      evidence.ts         來源文件型別、store（Local / InMemory）、種子資料
      retrieval.ts        合法文件篩選、分詞、TF-IDF 檢索
    longMemory/
      longMemory.ts       長期記憶型別、store、活躍視圖、下一版計算
    runtime/
      types.ts            RunRecord / RunTraceView / RunStatus
      events.ts           事件型別（葉節點，不依賴其他模組）
      store.ts            RunStore 介面、Local / InMemory 實作
      recovery.ts         中斷判定與取消
tests/                    58 個案例，見上表
docs/
    ARCHITECTURE.md       邊界、持久化、安全假設、限制
    test-results.txt      最近一次測試執行結果（58 passed / 0 failed）
examples/                 可直接匯入的畫布快照與演示步驟
```

---

## 依賴與來源註記

| 依賴 | 用途 |
|---|---|
| `next` 15.5 / `react` 19 | 應用框架與 UI |
| `@xyflow/react` 12 | 畫布（starter 提供） |
| `typescript` 5.9 | 型別檢查 |
| `node:test` / `node:assert` | 測試（標準庫，無額外測試框架） |

- 畫布與單代理模擬為題目提供的 starter 程式碼，本次未修改其公開契約。
- 本機參考圖為 starter 內建的歷史自製 Three.js 白模圖，非生成結果。
- 無外部服務、無金鑰、無遙測；所有資料留在瀏覽器。

---

## 開發紀錄

**投入時間**：約 35 小時

| 階段 | 時數 |
|---|---|
| 需求分析與架構設計 | 4 |
| 多 Agent runtime（調度、依賴、並行、事件） | 10 |
| 持久化與中斷恢復 | 5 |
| 審批流程與需求變更（replan） | 4 |
| RAG（文件庫、檢索、證據寫入） | 4 |
| 長期記憶與跨 run 增量規劃 | 3 |
| 測試（58 案） | 4 |
| 文件（README、ARCHITECTURE、demo） | 1 |

**使用之 AI 與第三方工具**

- **AI 編碼助手（DeepSeek Harness）**：用於架構討論、程式碼審查、測試案例設計與文件草稿。
  所有產出皆經人工逐項審閱、修改並在本機驗證；設計決策與最終程式碼由本人負責。
- 執行環境：Node.js 22.18+、npm。
- 套件：`next`、`react`、`@xyflow/react`、`typescript`（見 `package.json`）。
- 未使用其他外部服務、付費 API 或雲端資源；全部功能在本機瀏覽器完成。

**主要設計取捨**

1. **協作式調度**（`startRun` + `stepRun`）而非背景執行：讓並行與依賴在畫面上可觀察，代價是每輪只有輪邊界是檢查點。
2. **產物歸生產者所有**（`task.outputRefs`），不設中央 artifact 表：避免共享可變狀態，代價是無法跨 DAG 分支共用產物。
3. **證據屬 run 層級**（`run.evidence`）：檢索結果是「這個 run 查到什麼」，不該沿依賴邊傳遞。
4. **長期記憶用 KV + revision**：可修訂、可追溯（`supersedes` 鏈），代價是活躍視圖只顯示最新版。
5. **畫布寫入維持模擬**：沿用 starter 契約，審批只記錄不執行，事件明寫「不会修改画布」。