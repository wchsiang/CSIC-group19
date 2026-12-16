# C：雙人加入、共同編輯與共同確認

讓兩位以上成員透過本機多視窗或 `--lan` 區域網路加入同一場會議，針對整理結果進行版本安全編修、共同確認與同步，並將確認狀態串接至 D 模組待辦總覽。

## 資料與版本設計

- `meeting_participants` 資料表：`meeting_id`、`member_name`、`role`（`host`／`member`）、`joined_at`、`last_seen_at`。第一位加入者預設為 `host`，主持人離開時會自動遞補下一位成員為 `host`。
- `summary_confirmations` 資料表：`meeting_id`、`member_name`、`summary_revision`、`status`（`confirmed`／`needs_revision`）、`note`、`confirmed_at`。
- `summaries` 新增欄位：`summary_revision`（每次產生或人工編輯遞增）與 `updated_by`。
- 共同確認判定（`consensus`）：至少 2 位不同成員對最新 `summary_revision` 送出 `confirmed`、無成員標記 `needs_revision`，且摘要未相對於原文過期（`is_stale == false`），即為 `is_confirmed: true`。若有人修改整理結果使 `summary_revision` 提升，舊版確認會標記 `is_outdated: true`，需重新確認最新版。

## API

| 方法 | 路徑 | 說明 |
|---|---|---|
| GET | `/api/meetings/{id}/collaboration` | 回傳成員清單、確認紀錄、`summary_revision` 與 `consensus` 共識狀態 |
| POST | `/api/meetings/{id}/participants` | 以 `{"member_name": "..."}` 加入會議或更新在線時間 |
| DELETE | `/api/meetings/{id}/participants/{member_name}` | 離開會議或由主持人移除其他成員（需提供 `X-Member-Name`，非本人且非主持人回傳 403） |
| POST | `/api/meetings/{id}/confirmations` | 送出確認或修改建議（`status`: `confirmed` / `needs_revision`）；若 `summary_revision` 過期或摘要相對於原文過期回傳 409 |
| DELETE | `/api/meetings/{id}/confirmations/{member_name}` | 撤回自己的確認紀錄，或由主持人撤回（需提供 `X-Member-Name`，否則回傳 403） |

此外：
- `POST`／`PUT /api/meetings/{id}/summary`：會議已有成員加入時，需提供已加入成員身分（否則回傳 403），且更新既有摘要時必須提供符合最新版的 `summary_revision`（缺漏回傳 400、不符或並發衝突回傳 409）。
- `DELETE /api/meetings/{id}`：若會議已有成員加入，必須提供 `host` 身分（`X-Member-Name`）才可刪除（缺漏或非主持人皆回傳 403）。
- `GET /api/action-items` 新增 `meeting_confirmed`、`confirmed_count`、`confirmed_by` 欄位，支援 `?confirmed=true|false` 篩選。

## 驗證

```powershell
python -m unittest discover -s tests -v
```
