# Example

1. 開啟 http://localhost:3061
2. 點畫布的「导入」，選擇 `demo-snapshot.json`
3. 在右側輸入：`将创意简报拆开成三个机位`
4. 依序觀察：
   - 只有 `task_1` 先跑，完成後三個组成Agent 同輪啟動（並行）
   - 三張審批卡片出現，「RAG 证据」面板列出 `doc-shot-language v2`
   - 全部「允许」→ 狀態 `completed`，記憶面板出現 `project.shots 3`
5. 再輸入：`追加机位到五个`
   - 只會規劃 2 個新機位（slot 4、5），事件顯示「长期记忆命中」
6. 刪除記憶面板中的 `project.shots`，再執行同一句 → 直接 `blocked`