# Decisions Log

## 2026-09-21 — Initial code steward（既有紀錄）

What: 温竣翔 is the initial code steward for the team.
Why: volunteered.

來源：原 Repository 的 `.github/DECISIONS.md`。此處保留既有內容；沒有新增或推定任何 Steward 交接。

## 2026-11-20 — A 模組實作選擇（待團隊審查）

狀態：Howard Lin 負責的 A 模組與 AI 協助實作；以下為工作副本中的實作選擇，不代表四人已共同決議。PR 連結待建立後補上。

- 問題：學生目前需手動記錄；A 需提供可靠的會議原文輸入，讓後續整理與回顧功能可以串接。
- 選擇：先支援貼上文字與 UTF-8 .txt 匯入，使用 Python 標準函式庫提供同來源 API，以 SQLite 保存原文。
- 理由：目前 Repository 無應用程式或框架；本機可直接運作，無須外部帳號或套件下載。
- 暫緩方案：即時錄音／語音辨識涉及新的服務與錯誤情境；先驗證原文收集與下游串接。尚未驗證文字輸入是否降低真實會議的分心。
- 資料選擇：原文與後續 AI 產出分開。使用 UUID、UTC 時間與 revision；舊版更新回傳 409，防止覆蓋新原文。
- 草稿選擇：瀏覽器草稿採自行勾選保留，可恢復或清除；預設不保存。
- 待確認：是否接受此技術、API 欄位、B 的來源 revision、C 的成員與確認資料、D 的待辦資料。若團隊已有未公開實作，應對齊其介面。
- 證據：`app.py`、`static/`、`tests/`、`docs/verification.md`、`docs/prompt_log.md`。

合併前需補上審查者、審查結果、PR 連結；不得填入未發生的團隊活動或 approvals。

## 2026-11-22 — 版本衝突時保留原文與未儲存輸入

- 決策（[#8](https://github.com/wchsiang/CSIC-group19/pull/8) 已合併）：更新遇到 409 時保留表單輸入，提供另存新會議及下載 UTF-8 文字備份。使用者確認後可載入最新版本。
- 比較：強制覆蓋會抹除已儲存的新版本，重新載入前要求手動複製可能遺失未儲存輸入。另存保留伺服器的原文與本次編輯，下載則提供本機備份。
- 後續修正（待審查）：另存標題加上「(衝突備份)」以便辨識。刪除比對 revision，避免移除確認前已被更新的版本。草稿依會議 ID 隔離，新會議使用獨立鍵值。

- ## 2026-11-23 — Code steward 交接
自 2026-11-23 起，由林為皓接任温竣翔的 code steward 職務。
## 2026-11-22 — B 模組：AI 會議整理與待辦萃取架構

狀態：Module B 實作完成，待團隊審查。

- 問題：學生開會時需手動筆記容易分心；B 模組需自動從會議逐字稿中萃取會議摘要、重要共識決策與行動項目（分工與期限）。
- 選擇：
  1. **資料架構**：採獨立 `summaries` 資料表（`meeting_id`, `source_revision`, `summary`, `decisions`, `action_items`, `provider`），以外鍵關聯 `meetings` 表；**絕對不覆寫原文**。
  2. **版本過期偵測（Staleness Detection）**：記錄 `source_revision`。當原文 `revision` 大於 `source_revision` 時，系統自動標記 `is_stale: true` 並在介面提示使用者重新產生。
  3. **分析引擎**：採用「本機確定性語法與規則萃取 + 可選環境變數 LLM 擴充」，確保在無網路、無外部 API 金鑰的環境下 100% 可單元測試與離線運行。
  4. **嚴格禁止捏造期限**：恪守「AI 不應替沒有明確期限的工作自行設定日期」原則，僅於原文明確提及時間時標記 `due`，未提及則填 `None`。
- 證據：`summarizer.py`、`app.py`、`tests/test_module_b.py`、`static/`。

## 2026-11-22 — B 模組多模型支援與介面金鑰設定（Gemini / Claude / OpenAI）

狀態：已完成實作並通過單元測試。

- 問題：單純依賴本機關鍵字抽取規則過於僵硬，無法理解口語化語境；且使用者需至系統終端機手動配置環境變數，操作門檻高，且原先發生 API 錯誤時容易被靜默吞沒。
- 選擇：
  1. **多模型支援**：全面支援 **Google Gemini**（`gemini-3.5-flash`）、**Anthropic Claude**（`claude-3-5-haiku-20241022`）與 **OpenAI**（`gpt-4o-mini`），均以 Python 原生標準庫 `urllib.request` 實作，維持零第三方套件依賴。
  2. **網頁介面金鑰設定**：提供「⚙️ AI 模型設定」彈出視窗，金鑰安全暫存於使用者瀏覽器（`localStorage`），每次呼叫以同源請求轉發，絕不寫入後端資料庫。
  3. **透明錯誤反饋**：去除靜默忽略錯誤的寫法；若填入之金鑰失效或連線異常，直接返回具體錯誤訊息，並提供連線測試按鈕（`POST /api/test-llm`）。
  4. **相容性與離線保障**：若未填入金鑰，系統平滑支援「本機離線規則抽取」，CI 測試中亦透過 Mock 模擬模型回傳，確保離線與自動化測試 100% 穩定。
- 證據：`summarizer.py`、`app.py`、`static/index.html`、`static/app.js`、`static/style.css`、`tests/test_module_b.py`。

## 2026-11-22 — 前端視覺化人工微調編輯模式（摘要、決策與待辦表格）

狀態：已完成實作並通過單元測試。

- 問題：AI 自動整理生成的內容偶有未盡事宜或需要微調，先前僅後端提供 PUT API，一般使用者無法在網頁介面上直接調整內容。
- 選擇：
  1. 在「AI 整理與會議結論」區塊新增「✏️ 編輯」按鈕，點擊後於原位切換為編輯模式表單。
  2. 摘要以多行文字框（Textarea）編輯，決策支援換行直接增刪改，待辦表格支援單列即時修改、增行與刪除列。
  3. 儲存時前端自動發送 `PUT /api/meetings/{id}/summary`，將來源標籤更新為 `✨ 由 人工微調 整理`，不影響原文版本與 revision 樂觀鎖衝突機制。
- 證據：`static/index.html`、`static/app.js`、`static/style.css`、`tests/test_module_b.py`。

## 2026-11-25 — D 模組：跨會議待辦總覽與重新產生摘要時的待辦對應

狀態：提案，待團隊審查。第 1、2 點會改動 B 的儲存流程（`save_summary`），合併前需 B 負責人（wchsiang）同意。

Led by: 莊沐學（以 Claude Code 協助實作，見 `docs/prompt_log.md`）。

- 問題：B 把行動項目以 JSON 整包存在 `summaries`，項目沒有 id；重新產生或人工編輯摘要時會覆蓋整包。若 D 直接在 JSON 上加「完成」狀態，原文更新後重新產生摘要就會遺失使用者已勾選的完成狀態。
- 選擇：
  1. **獨立 `action_items` 資料表**：每個待辦有穩定 id、`status`（open／done）、`origin`（ai／manual）、`missing_from_source` 旗標。B 的 `summaries.action_items` JSON 保留為 AI 原始輸出快照。B 擁有內容（負責人、事項、期限），D 擁有狀態。
  2. **由伺服器程式對應新舊清單（reconciliation）**：每次儲存摘要時，依序以 id、相同負責人＋相同事項（去除標點空白後）、相同負責人＋相似事項（相似度 ≥ 0.6）配對。配對成功保留 id 與完成狀態。
  3. **AI 不刪除、只標記**：重新產生時，AI 沒再找到的舊項目不刪除，改標記「原文已無此項」，由使用者按「保留」或「移除」。人工編輯是使用者的明確決定，所以編輯時刪掉的列會真正刪除。
  4. **AI 不覆蓋人工修改**：人工改過的項目（origin＝manual）在重新產生時保留人工內容。
  5. **D 先於 C 完成**：尚無共同確認功能，總覽中 AI 產生的項目標示「AI 產生 · 尚未確認」；C 完成後可改為只顯示已確認項目。
  6. **同時勾選採最後寫入為準**：完成狀態是單一欄位，不另加 revision 鎖；操作後重新載入清單，顯示其他裝置的最新狀態。
- 暫緩方案：
  - 在 JSON 加 `done` 欄位：最簡單，但重新產生即遺失狀態，且無法跨會議查詢。
  - 讓模型輸出差異操作（keep／update／remove／add）：可處理改寫用詞，但離線規則引擎無法產生，提示詞與測試量約加倍，且 CP2 前時間不足。之後可在有 API 金鑰時改用，並以本次的程式對應作為離線備援。
  - 等 C 完成再做 D：會讓 D 卡在尚未開始的模組。
- 已知限制：相似度只比對同一負責人；負責人改名（例如「小明」→「明」）會視為新項目並把舊項目標記為「原文已無此項」。期限仍是原文文字，未轉成日期，因此無法排序或判斷逾期。尚未做組外使用者測試。
- 證據：`app.py`（`_reconcile_action_items`、`/api/action-items`）、`static/`、`tests/test_module_d.py`、`tests/test_frontend.cjs`、`docs/module_d.md`。

## 2026-11-24 — 區域網路連線採用可選的 `--lan` 開關（待團隊審查）

狀態：已在 `feat/lan` 分支實作並通過本機測試；尚未推送、建立 PR 或經他人審查。審查者、審查結果與 PR 連結待補。

- 問題：服務固定綁定 `127.0.0.1`，其他裝置無法連線；後續的多裝置同步需要先能從區域網路連入。
- 選擇：新增 `python app.py --lan`，啟用時綁定 `0.0.0.0` 並顯示區域網路網址與無驗證警告；未指定時維持只綁定 `127.0.0.1`。
- 理由：目前沒有登入驗證，任何能連線的人都能讀取、修改、刪除會議並呼叫 AI 整理，因此開放網路連線必須由使用者明確選擇。
- 未採用：預設綁定 `0.0.0.0`（在公共網路上直接暴露資料）；任意 `--host` 參數（設定方式較多、較易誤用，日後有需求再加入）。
- 相容性：既有 Origin 檢查比對 `Origin` 與 `Host`，透過區域網路 IP 存取時仍可正常寫入，不需修改處理器。
- 待辦：多裝置同步另開 PR，尚未提出。在可信任區域網路以外使用前，需先決定驗證／存取控制方式。
- 證據：`app.py`（`parse_args`、`lan_ip`、`main`）、`tests/test_lan.py`、`docs/prompt_log.md`。

## 2026-11-27 — Code steward 交接
自 2026-11-27 起，由莊沐學接任林為皓的 code steward 職務。

## 2026-12-15 — Code steward 交接
自 2026-12-15 起，由林為皓接任莊沐學的 code steward 職務。

## 2026-12-15 — C 模組：雙人加入、協作編輯鎖定與共同確認

狀態：已在 `feat/module-c` 分支實作並通過 Python 後端整合測試（Node.js 前端測試待 CI 執行）。

- 問題：目前系統僅支援單機或 `--lan` 開放區網存取，缺乏成員身分識別、整理結果共同確認、多人編修衝突鎖定及與待辦總覽的確認連動，尚未成為完整的 CP2 雙人原型。
- 選擇：
  1. **獨立 `meeting_participants` 與 `summary_confirmations` 資料表**：將成員加入狀態與摘要確認紀錄獨立保存，刪除會議時一併清除；舊資料庫啟動時自動 `ALTER TABLE` 補齊 `summaries.summary_revision` 與 `updated_by`。
  2. **摘要版本樂觀鎖與過期失效**：`summaries` 每次產生或編修均遞增 `summary_revision`。共同編輯（`PUT /api/meetings/{id}/summary`）帶 `summary_revision` 檢查（不符回傳 409），確認紀錄綁定 `summary_revision`，一旦整理內容修改，舊版確認自動標記 `is_outdated` 並重置共識計數。
  3. **雙人共識門檻（`REQUIRED_CONFIRMATIONS = 2`）**：至少 2 位不同成員對最新 `summary_revision` 送出 `confirmed`、無成員標記 `needs_revision` 且摘要未相對於原文過期（`is_stale == false`），始判定為 `is_confirmed: true`。
  4. **相容性權限檢查**：保留不帶成員身分的既有 API 呼叫完全相容；當會議已有加入成員且請求帶有 `X-Member-Name` 或 `updated_by` 時，未加入成員不可編修整理結果，非本人或非主持人（`host`）不可撤回他人確認、移除他人或刪除會議（403）。
  5. **與 D 模組整合**：`GET /api/action-items` 附帶 `meeting_confirmed`、`confirmed_count`、`confirmed_by` 並支援 `?confirmed=true|false` 篩選；前端待辦總覽新增「只顯示已共同確認」篩選並切換顯示「✅ 已共同確認」／「⏳ 等待共同確認」標籤。
- 證據：`app.py`、`static/index.html`、`static/app.js`、`static/style.css`、`tests/test_module_c.py`、`tests/test_frontend.cjs`、`docs/module_c.md`。

## 2026-12-16｜Gemini 長逐字稿的回應與重試

完整逐字稿曾遇到讀取逾時。實測也觀察到 HTTP 503 和串流開始後的 503。19,897 字元的同一份原稿在單次請求成功時用了 5,140 個輸入 tokens，耗時約 4 秒。每個長度僅測一次，無法據此推估成功率。

保留完整上下文，讓後段更正能與前段討論一起解讀。分段後重新合併會增加請求數與跨段決策核對成本。後端接收串流，只在取得 STOP 且解析出非空摘要後回傳完整結果。兩種 503 共用最多三次嘗試，重試前捨棄前次片段。重試可能增加延遲與用量。摘要的 180 秒為單次網路操作的逾時設定，整體等待可能更久。

連線測試只要求小型 JSON 回覆，採 60 秒逾時。通過連線測試不保證長文生成一定成功。摘要提示詞不變。證據見 summarizer.py、tests/test_module_b.py 和 docs/prompt_log.md。

## 2026-12-22 — Code steward 交接
自 2026-12-22 起，由温竣翔接任林為皓的 code steward 職務。