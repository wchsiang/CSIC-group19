# CSIC Group 19 — Meeting Notes

協助討論分組作業的學生減少開會時手動記錄的負擔，並改善會後對討論內容的理解與記憶。成員把會議逐字稿交給系統，AI 整理出摘要、決策與待辦，再由至少兩位成員共同確認，確認後的待辦集中在跨會議總覽追蹤。原始問題與評估構想見 [EVALUATION_PLAN.md](EVALUATION_PLAN.md)。

## 功能

| 模組 | 功能 |
|---|---|
| A 會議輸入 | 建立會議、貼上或匯入 UTF-8 `.txt` 逐字稿、保存／載入／修改；版本衝突偵測（另存新會議、載入最新版、下載文字備份）；可選的瀏覽器草稿復原 |
| B AI 整理 | 從逐字稿產生摘要、決策事項、行動項目（負責人／事項／期限）；支援 Google Gemini、Anthropic Claude、OpenAI 與本機離線規則引擎；原文修改後標示摘要「已過期」；可人工編修 |
| C 協作與共同確認 | 以名稱加入會議（第一位為主持人）、多視窗或區域網路同步（自動每 3 秒）；確認或建議修改；至少 2 人確認最新版、無人建議修改且摘要未過期才算「已共同確認」 |
| D 跨會議待辦 | 集中所有會議的行動項目，可依負責人、完成狀態、是否已確認篩選；重新產生摘要時保留完成狀態與人工修改，原文已刪除的項目標示待確認 |

## 快速開始

需求：**Python 3.10 以上**。執行產品不需要安裝任何套件（只用標準函式庫）；Node.js 只在執行前端測試時需要。

```powershell
git clone https://github.com/wchsiang/CSIC-group19.git
cd CSIC-group19
python app.py
```

macOS／Linux 若沒有 `python` 指令，請改用 `python3 app.py`。

終端機出現 `會議輸入：http://127.0.0.1:8000` 即表示啟動成功，用瀏覽器開啟該網址。按 Ctrl+C 停止。第一次啟動會自動建立 `data/meetings.sqlite3`，不需要手動建資料庫。

| 參數 | 用途 |
|---|---|
| `--port 8001` | 連接埠被占用時改用其他埠（預設 8000） |
| `--db 路徑` | 指定資料庫檔案，例如展示時用 `--db data/demo.sqlite3` 從空白資料開始 |
| `--lan` | 讓同一區域網路的其他裝置連入（見下方「兩人同時使用」） |

沒有設定 API 金鑰也能完整使用：AI 整理會改用本機離線規則引擎，介面上的來源標示為「本機離線規則」。

## 設定 AI 模型（可選）

金鑰只用環境變數或介面設定提供，**不要寫進程式碼或提交到 GitHub**。

**建議使用免費的 Gemini 金鑰**：到 [Google AI Studio](https://aistudio.google.com/apikey) 用 Google 帳號登入並建立金鑰，再設定為環境變數 `GEMINI_API_KEY`（指令見下方）。Gemini 是介面的預設提供商，不需要其他設定。免費方案有用量限制，超過時會改用離線規則引擎。

支援的環境變數：

| 提供商 | 環境變數 | 預設模型 | 取得金鑰 |
|---|---|---|---|
| Google Gemini（建議，有免費額度） | `GEMINI_API_KEY` | `gemini-3.5-flash` | [Google AI Studio](https://aistudio.google.com/apikey) |
| Anthropic Claude | `ANTHROPIC_API_KEY`（或 `CLAUDE_API_KEY`） | `claude-3-5-haiku-20241022`（⚠️ 已停用，見下方） | [Claude Console](https://platform.claude.com/settings/keys) |
| OpenAI | `OPENAI_API_KEY`（或 `LLM_API_KEY`）；相容服務可另設 `OPENAI_BASE_URL` | `gpt-4o-mini` | [OpenAI Platform](https://platform.openai.com/api-keys) |

> ⚠️ **目前請勿只設定 `ANTHROPIC_API_KEY`**：Claude 的預設模型已於 2026-02-19 停用，呼叫會失敗並改用離線規則引擎。請改用上述免費的 Gemini 金鑰。若一定要用 Claude，請在「⚙️ AI 模型設定」填入金鑰，並將「指定模型名稱」設為 `claude-haiku-4-5`（目前程式不支援 `claude-haiku-5-5`）。

在啟動服務的同一個終端機設定後再執行：

```powershell
# PowerShell（只對目前視窗有效）
$env:GEMINI_API_KEY = "<你的金鑰>"
python app.py
```

```bash
# macOS / Linux
export GEMINI_API_KEY="<你的金鑰>"
python3 app.py
```

介面預設的提供商是 Gemini，所以設定 `GEMINI_API_KEY` 後可直接使用。若使用其他提供商的環境變數，還要在頁首「⚙️ AI 模型設定」選擇該提供商、金鑰留空並按「儲存設定」；系統只會使用所選提供商的金鑰。

也可以不設環境變數，直接在「⚙️ AI 模型設定」選擇提供商、填入金鑰與模型，按「⚡ 測試連線」確認後再按「儲存設定」。介面設定的金鑰存在該瀏覽器的 localStorage（明文），只建議在自己的電腦上使用。

AI 失敗時的行為：

- **使用環境變數金鑰**：呼叫失敗（網路、額度、逾時等）會自動改用離線規則引擎，來源標示為「本機離線規則」，不會中斷操作。
- **使用介面設定的金鑰**：錯誤訊息直接顯示給使用者（例如 Gemini 503 暫時無法服務、逾時），既有摘要不會被不完整的結果覆蓋，可稍後重試或改用其他模型。
- AI 不會替逐字稿沒提到期限的工作自行設定日期；未決定的事項不會列入決策。結果仍可能有誤，請在共同確認前檢查並人工編修。

## 兩人同時使用

**同一台電腦**：開兩個瀏覽器視窗連到 http://127.0.0.1:8000 ，分別在「我的名稱」填入不同名稱。（名稱存在瀏覽器 localStorage，同一瀏覽器的視窗會共用，請改用不同瀏覽器，或一般視窗加一個無痕視窗。）

**不同裝置**：

```powershell
python app.py --lan
```

啟動後會顯示區域網路網址（例如 `http://192.168.x.x:8000`），其他裝置在同一個 Wi-Fi 下開啟即可。Windows 首次使用時可能要允許防火牆例外。校園網路常封鎖裝置間連線；連不上時改用手機熱點讓所有裝置連同一個網路。

> ⚠️ 目前**沒有登入驗證**：`--lan` 模式下同一網路上的任何人都能讀取、修改、刪除會議，因此不是預設值，只在信任的網路使用。

## 操作流程

1. 在頁首「我的名稱」填入你的名稱，按「套用身分」。
2. 按「建立新會議」，填入標題，貼上逐字稿或選擇 `.txt` 檔（可用 [虛構範例逐字稿](docs/sample_transcript.txt)），按「儲存會議」。
3. 按「✨ 產生 AI 摘要與待辦」取得摘要、決策與行動項目；需要時按「✏️ 編輯」人工修改。
4. 每位成員開啟同一場會議並按「🙋 加入此會議」，檢查後按「✅ 我同意並確認」或「📝 建議修改」。有人修改整理結果後，先前的確認會變成過期，需要重新確認。
5. 至少兩人確認最新版後顯示「雙人已共同確認」。到「📋 待辦總覽」依負責人篩選、勾選完成，或勾選「只顯示已共同確認」。

## 資料

- 會議、摘要、成員與待辦存在 SQLite：`data/meetings.sqlite3`（已列入 `.gitignore`，不要提交）。刪除這個檔案即可清空所有資料。
- 舊版資料庫在啟動時會自動補齊新欄位與資料表，不需要手動遷移。
- 未儲存草稿與介面設定存在瀏覽器 localStorage，與資料庫分開。

## 測試

```powershell
python -m unittest discover -s tests -v   # 後端與 API（不需要 API 金鑰，也不會呼叫外部服務）
node --check static/app.js                 # 前端語法檢查（需要 Node.js）
node --test tests/test_frontend.cjs        # 前端邏輯測試（模擬 DOM）
```

GitHub Actions（[.github/workflows/tests.yml](.github/workflows/tests.yml)）在每次 push 與 PR 執行同樣三項檢查。實際瀏覽器的驗收紀錄見 [docs/verification.md](docs/verification.md)。

## 專案結構

```
app.py              HTTP 伺服器、REST API、SQLite 資料層（模組 A、C、D）
summarizer.py       AI 整理：Gemini／Claude／OpenAI 呼叫與離線規則引擎（模組 B）
static/             前端：index.html、app.js、style.css
tests/              後端 unittest 與前端 Node 測試
docs/               API 文件、模組說明、驗收與提示詞紀錄
DECISIONS.md        設計決策與程式管家（code steward）紀錄
```

## 疑難排解

| 狀況 | 處理方式 |
|---|---|
| `OSError: [Errno 98]` 或「通常每個通訊端位址只允許使用一次」 | 連接埠被占用，改用 `python app.py --port 8001` |
| `python` 找不到或版本過舊 | 確認 `python --version` ≥ 3.10；macOS／Linux 可能要用 `python3` |
| 其他裝置連不上 `--lan` 網址 | 確認同一網路、允許防火牆例外；校園 Wi-Fi 改用手機熱點 |
| 摘要來源顯示「本機離線規則」但已設定金鑰 | 確認環境變數在**啟動服務的同一個終端機**設定，且「⚙️ AI 模型設定」選擇的是同一個提供商；Claude 的預設模型已停用，建議改用免費的 Gemini 金鑰；也可在「⚙️ AI 模型設定」填入金鑰後按「⚡ 測試連線」查看錯誤 |
| 儲存時出現版本衝突 | 其他成員已先儲存；選擇另存新會議，或下載文字備份後載入最新版 |

## 已知限制

- 輸入只支援文字逐字稿，沒有錄音或語音轉文字。
- 沒有帳號或登入驗證，成員名稱可自行填寫。
- 期限保存為原文文字，無法排序或判斷是否逾期。
- 同步以輪詢實作（每 3 秒），適合小組使用，未針對大量同時連線測試。

## 開發文件

- [API、模組限制與人工驗收步驟](docs/meeting_input.md)
- [C 模組：雙人加入、共同編輯與共同確認](docs/module_c.md)
- [D 模組：跨會議待辦總覽](docs/module_d.md)
- [設計決策紀錄](DECISIONS.md)
- [AI 提示詞紀錄](docs/prompt_log.md)
- [評估計畫](EVALUATION_PLAN.md)
- [AI 使用規範](AI_USAGE_GUIDELINES.md)
- [貢獻者](CONTRIBUTORS.md)
