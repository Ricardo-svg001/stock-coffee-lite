# 每日收盤資料更新

台灣時間每日 07:30。台股及美股各用自己的交易時區判斷最近完整交易日，Yahoo Finance 日線和指數，TradingView 市值名單，台股指數缺當日資料時查臺灣證交所。資料日期和覆蓋率驗證後一起更新 RS、均線、飆股結構、先知不等式、跑贏大盤、個股日 K 線及 EPS 預估。EPS 抓取台股、美股各自市值前 300 檔的公開年度預估，來源缺少的年度留白。EPS 頁的個股圖表使用 Yahoo Finance 最近最多 252 個完整交易日的開高低收與成交股數。興櫃資料缺漏時，使用鉅亨日線並以櫃買中心資料核對高、低、成交股數。

台股 EPS 查詢鉅亨網最近 180 天公開的 FactSet 報導，每檔採用最新一篇可解析的平均預估並記錄報導發布日。美股優先查 Nasdaq。若主要來源沒有資料，再查 Yahoo Finance。

大盤選擇權頁保存近兩個月可取得的資料。台股以臺灣期貨交易所的 TXO 日盤結算價和未沖銷契約量計算價位及圖表。美股從 SquawkFlow 更新 SPX Gamma 價位歷史，從 Optionistics 公開頁保存最新可查的 SPX 和 SPXW 期權鏈。來源失敗時保留上次成功資料。

執行環境需要 Python 3.10 以上與 Node.js 20 以上。每次以本站的 Sites get_site 取得服務存取權，將授權綁定到此站 origin，透過 stdin 傳遞。授權不得寫入檔案、指令列、排程提示或輸出。

1. GET https://stock-coffee-rs-lab.seer51000.chatgpt.site/internal/updater.zip，使用 OAI-Sites-Authorization: Bearer <token>。不要跟隨轉址。解壓縮至本次執行的臨時資料夾。
2. 在該資料夾執行 python3 scheduled_refresh.py，服務存取權透過 stdin 傳入。正式排程使用預設參數。
3. updated 表示上傳後已讀回並驗證。unchanged 表示來源與已發布的市場日期一致。無法驗證或發布時保留上次成功的資料。短暫連線或併發衝突可用同一指令重試一次。
