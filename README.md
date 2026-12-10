# Stock Coffee 極簡版本

台股與美股的收盤選股工具。兩個市場各從市值前 300 檔普通股計算，不需另外申請行情 API 金鑰。

| 功能 | 用法 |
| --- | --- |
| RS 與均線 | 比較近 20、60、120、250 個交易日的相對強弱，搭配均線排列及乖離條件。 |
| 飆股結構 | 用 6 個月到 5 年的期間篩選深度回落後重新接近前高的個股，支援單股逐日回放。 |
| 先知不等式 | 依回看天數、持有期間和 z 係數試算停利價與停損線。 |
| 跑贏大盤 | 比較 5、10、20、60 個交易日超額報酬，可篩選四期皆跑贏。 |
| EPS 預估 | 台股和美股各取市值前 300 檔，依 EPS 年化成長率排列，並顯示年度 EPS 與前瞻本益比。點股票代號可看日 K 線與成交量。 |

行情來自 Yahoo Finance、TradingView 與臺灣證交所。台股基準為加權指數，美股基準為那斯達克綜合指數。各工具的除息、拆股及指數口徑見頁面說明。

## 本機預覽

準備 Python 3.10 以上。儲存庫附有 2026 年 12 月 2 日的收盤快照，啟動後即可操作。

```bash
python3 -m http.server 8000 --bind 127.0.0.1 --directory web
```

在瀏覽器開啟 [本機選股工具](http://127.0.0.1:8000)。

## 重新抓取行情

需 Python 3.10 以上及 Node.js 20 以上。將日期改為要納入的最近已收盤交易日。台美股日期不同時，可另用 `--through-us` 指定美股截止日。

```bash
python3 refresh.py --through 2026-12-02 --cache /tmp/stock-coffee-price-cache
```

`refresh.py` 在 `web/` 產生市場快照及個股日線，並執行 `compile-structures.mjs` 產生結構分析。前端程式在 `web/`，部署版行情讀寫在 `worker/index.js`。執行 `npm run build` 會將 Worker 產物寫入 `dist/server/`。

## 部署與排程

[現行線上版](https://stock-coffee-rs-lab.seer51000.chatgpt.site) 使用 ChatGPT Sites 與 R2 資料儲存，台灣時間每天 07:30 由既有排程更新。排程與正式站更新方式見 [UPDATE.md](UPDATE.md)。若要另建一個部署，先在自己的 Sites 專案設定該部署的 project_id、R2 綁定及更新程式使用的站點網址。

日 K 線與成交量由收盤更新程式從行情來源取得，並隨快照寫入網站。公開倉庫可直接建置，K 線資料會在首次成功更新後出現。
