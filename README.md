# 資料回溯與品質查核

## 瀏覽器價格回溯查核

[開啟私人網頁 Demo](https://peca-app-demos.peca12968.chatgpt.site/price-as-of/)。載入或貼入自己的修訂 CSV，逐行指定 SKU 和兩個截止時間。覆蓋查核列出多 SKU 的缺價、價格歧義與候選修訂。價格比較列出單一 SKU 在各生效區間的價格及來源變更。查核在瀏覽器內完成，結果可下載 JSON。

展開生效區間後，可選「查看兩個截止日的來源判定」。以區間的含首起點核對每個修訂識別碼在兩次截止時各自可見的最新版。畫面區分適用候選、已撤回、尚未生效、有較晚生效的候選，以及原截止時尚未登錄。只列出新截止時間以前已登錄的識別碼。判定可另外下載 JSON，並保留兩側的實際價格狀態及微秒時間。

時間以微秒精確核對，截止時間當下的登錄會納入，生效區間包含起點並排除終點。報表中超出 JavaScript 安全整數的價格與期間長度保留十進位字串。可用 node --test web/schedule.test.mjs 核對網頁結果與既有 DuckDB 報表。自訂 CSV 的對照測試需要和 Python CLI 相同的 DuckDB 套件。


重播歷史價格、留存及去重統計，並核對資料湖掃描、資料庫遷移與分頁結果。[工具入口與各模組的重跑方式](modules/README.md)。

4 月 13 日下單時，系統記載套件單價為 8.50 美元。4 月 20 日，商品團隊將特價生效日從 10 日更正為 14 日。此時回查同一筆訂單，適用單價變成 10.00 美元。這個 DuckDB 工具同時保留下單當時與指定查核日的答案，並列出各自採用的價格版本。

## 跑一次歷史查核

使用 Python 3.12 或 3.13，從專案根目錄執行。

```sh
python -m pip install -r requirements.txt
python audit.py examples/revisions.csv examples/orders.csv --as-of 2026-04-23T00:00:00Z
python -m unittest -v
```

| 訂單 | 下單當時的單價（美分） | 4 月 23 日回查 | 數量 | 金額差（美分） |
| --- | ---: | ---: | ---: | ---: |
| K11 | 1,000 | 1,000 | 1 | 0 |
| K13 | 850 | 1,000 | 2 | +300 |
| K16 | 750 | 800 | 3 | +150 |
| G07 | 同時有 400 及 450 兩個候選價 | 400 | 1 | 無法計算 |
| B04 | 尚未登錄 | 500 | 1 | 無法計算 |
| X04 | 找不到商品價格 | 找不到商品價格 | 1 | 無法計算 |

3 筆可比較訂單的數量加權差額為 **+450 美分**。K13 由特價回到原價，K16 則因快閃特價被撤回而改採修正後的春季價。其餘 3 筆列入 `excluded_orders`，各自保留兩個時間點的狀態。此報告只重建價目表；實際收款、折扣碼及退款須有另外的交易資料。[價格修訂](examples/revisions.csv) · [訂單](examples/orders.csv)

## 在瀏覽器追查一筆訂單

開啟 [私人時間軸](https://peca-app-demos.peca12968.chatgpt.site/price-as-of/?mode=history)，填入訂單編號、單一 SKU、數量、下單時間和查核截止時間。展開各時間點可核對同批登錄的修訂及當次適用的價格來源。打開「列出結果未變的登錄」可追查所有納入截止範圍的登錄，同一微秒的變動會一起套用。

瀏覽器依登錄時間重播，只在生效時間不晚於下單時間的可見版本中找候選。先前適用的價格撤回或移到未來時，會重新選擇當時可見的候選。下載 JSON 可用相同 CSV 與 DuckDB 的 `--history` 結果核對。超出 JavaScript 安全整數的價格與數量以十進位字串保留。

## 兩個時間怎麼進入查詢

1. 每次價格修訂記錄業務生效時間 `effective_at` 與系統登錄時間 `recorded_at`。SQL 先用 `lead(recorded_at)` 求出同一筆價格變更的下一次登錄時間，每版從登錄時刻起可見，到下一版登錄時結束。這一步保留撤回版本，才能正確結束舊版本。
2. 每筆訂單提出兩次查詢。業務時間皆為下單時刻，可用資料的截止時間分別為下單時刻及 `--as-of`。從當時可見的版本中，找出訂單成立前或同時已生效的價格。
3. 以 `dense_rank` 找出最近生效的所有候選。只有一個候選時輸出 `priced`，完全缺少則輸出 `missing`。多筆變更同時生效會輸出 `ambiguous`，即使候選金額相同也保留所有來源。每個來源附變更 ID、版本、生效時間、登錄時間及單價。[查詢原始碼](prices.sql) · [DuckDB 視窗函式](https://duckdb.org/docs/2.0/sql/functions/window_functions)

## 追查單筆訂單的價格怎麼改變

```sh
python audit.py examples/revisions.csv examples/orders.csv --as-of 2026-04-23T00:00:00Z --history K16
```

下單時採用 750 美分的快閃價。4 月 20 日的春季價更正當下沒有改變答案，因為快閃價仍適用。4 月 22 日撤回快閃價後，回查原訂單才改採 800 美分的春季價第 2 版。

時間軸從下單時刻開始，逐一列出截至查核時間的價格、狀態或來源版本變化。同一登錄時刻的修訂會一併套用，該時刻登錄的同商品修訂列在 `recorded_revisions`，該步實際採用的候選價格則列在 `sources`。這讓查核者看到即使最後回到原價，中途是否曾有歧義或短暫調價。此模式適用於單筆訂單追查，查詢點數量依該商品的歷史修訂增加。[四筆可重現的範例](examples/history.json)

需要稽核未影響結果的登錄時，可在單筆查詢加上 `--include-unchanged-revisions`。例如，K16 在 4 月 20 日仍使用 750 美分的快閃價，當日更正的春季價會列在 `recorded_revisions`，變動分類為 `unchanged`。等到 4 月 22 日撤回快閃價，春季價才成為候選。完整時間軸也會標示初始狀態及單價、來源與狀態異動。[完整登錄樣本](examples/history-all-revisions.json)

```sh
python audit.py examples/revisions.csv examples/orders.csv --as-of 2026-04-23T00:00:00Z --history K16 --include-unchanged-revisions
```

## 比較兩次查核的舊單差異

[開啟批次訂單比較（私人 Demo）](https://peca-app-demos.peca12968.chatgpt.site/price-as-of/?mode=orders)。載入價格修訂及訂單 CSV，選兩個資料截止日。整批及各 SKU 會分別列出增額、減額、淨額及無法比較的件數。展開訂單可查下單時刻在兩個截止日採用的候選。兩次都缺少唯一價格而未變動的訂單另列在下載報表的 `excluded_unchanged`。所有計算在瀏覽器內完成，超出安全整數的差額會以十進位字串保存。

```sh
python audit.py examples/revisions.csv examples/orders.csv --from-as-of 2026-04-13T00:00:00Z --as-of 2026-04-23T00:00:00Z
```

`--from-as-of` 固定比較範圍，只看起始時刻及以前已下單的訂單。上例比較同一批 5 筆訂單，4 月 16 日成立的 K16 另計為一筆新單。若將起始時刻改為 4 月 16 日零時，K16 就會納入，數量加權淨差由 **+450 美分**增為 **+600 美分**。

每筆異動包含兩個查核時點的狀態、單價與來源。比較 4 月 23 日至 25 日時，K16 的單價仍為 800 美分，但採用來源從春季價第 2 版改到第 3 版，因此列為來源異動。歧義消解或補登價格會列為狀態異動。整批與每個 SKU 都分列增額、減額及淨額，便於追查互相抵銷的變動。未取得兩端唯一價格的訂單不參與金額加總。若無可比訂單，金額為 `null`，有可比訂單且差額為零時則保留 `0`。比較以兩個截止點為準，途中變動可另用 `--history` 追查。[三組範例](examples/cutoff-diff.json) · [獨立歷史重播測試](test_cutoff_comparison.py)

## 核對整段期間的價格生效區間

要查特價改期影響哪些日期，可只提供價格修訂檔。以下比較 4 月 16 日與 23 日各自知道的價格，在 4 月 8 日至 18 日之間逐段列出適用版本。

```sh
python price_schedule.py examples/revisions.csv --sku KIT \
  --effective-from 2026-04-08T00:00:00Z --effective-until 2026-04-18T00:00:00Z \
  --from-as-of 2026-04-16T00:00:00Z --as-of 2026-04-23T00:00:00Z
```

| 生效區間（UTC，含左端、不含右端） | 4 月 16 日已知 | 4 月 23 日已知 | 單價差（美分） |
| --- | ---: | ---: | ---: |
| 4/8–4/10 | 1,000 | 1,000 | 0 |
| 4/10–4/14 | 850 | 1,000 | +150 |
| 4/14–4/15 | 850 | 800 | −50 |
| 4/15–4/18 | 750 | 800 | +50 |

兩個資料截止點皆包含當下登錄的修訂。DuckDB 取兩邊可見的版本作為區間邊界，再按與訂單查核相同的規則判定每段價格。相鄰且價格、狀態及來源均相同的區間會合併。全區間均無價格時，仍回傳一段 `missing`。查核可涵蓋截止點當時已登錄的未來生效日期。

每段並列 `before` 與 `after`，保留來源版本和時間。兩端有唯一價格才計算 `unit_delta_cents`；同價換版保留零美分與來源異動，歧義消解保留兩邊候選、金額為 `null`。這些差額代表價目表中的單價變動。三個範例可用命令列逐一重跑，另以獨立實作逐微秒核對 540 個時點在兩個截止點的結果。[區間範例](examples/effective-schedule.json) · [區間與 CLI 測試](test_price_schedule.py)

## 批次巡檢價格覆蓋

用同一個 DuckDB 查詢比較多個 SKU 的生效區間。報告列出各 SKU 在前後兩次查核的唯一價格、缺價與價格歧義時間，並保留每一段例外的開始、排除的結束時間、候選來源及異動類型。時間合計採整數微秒。即使價格金額相同，重疊的候選來源也會列入歧義；完全沒有歷史記錄的 SKU 會列為全區間缺價。

```sh
python price_schedule.py examples/revisions.csv --coverage --sku KIT --sku GIFT --sku BOOK --sku UNKNOWN \
  --effective-from 2026-04-02T00:00:00Z --effective-until 2026-04-12T00:00:00Z \
  --from-as-of 2026-04-16T00:00:00Z --as-of 2026-04-23T00:00:00Z
```

在範例中，GIFT 解除了 7 天的價格歧義，BOOK 補登後仍有 1 天缺價，KIT 全程有唯一價格。[可重跑的巡檢樣本](examples/price-coverage.json) · [線上展示（私人預覽）](https://peca-github-demo.peca12968.chatgpt.site/?demo=priceCoverage#demos)

## 輸入與重跑

- 兩份 CSV 的表頭及欄位順序見範例。每個訂單 ID 對應一筆訂單明細，數量須為正整數。所有價格採單一幣別，以非負整數美分表示；零元是有效價格。兩份檔案均可只含表頭。
- 同一 `change_id` 從第 1 版 `set` 開始，版本連續、SKU 固定、登錄時間嚴格遞增。後續 `set` 可以更正金額或生效日。`withdraw` 的生效時間與金額留白，撤回後會重新尋找當時可用的其他價格。
- 接受含 `Z` 或時區偏移的時間，支援至微秒，內部統一換算成 UTC。查核截止時間須涵蓋輸入的所有訂單。修訂可亂序或重送；相同版本若內容相異會回報錯誤。報告寫到標準輸出，無法驗證的輸入會以結束碼 2 結束。
- 每次執行將輸入載入記憶體中的 DuckDB。適用單機批次歷史回查，執行所需資源依修訂數、訂單數及每個 SKU 的候選價格數而變動。

## 如何驗證

### 匯出可查詢的稽核明細

```sh
python audit.py examples/revisions.csv examples/orders.csv --as-of 2026-04-23T00:00:00Z --parquet april.parquet
```

每筆訂單輸出一列，包含查核截止時間、兩次單價與狀態、兩組巢狀來源明細及數量加權差額。時間統一為 UTC；來源明細的生效及登錄欄位使用 UTC 的無時區時間戳。無法比較的差額保持 NULL，零元差額保留為零。金額差採 DECIMAL(38,0)，即使單價與數量都到達輸入上限也能精確保存。提供新的目的檔名即可匯出，程式在同一目錄暫存完整結果，再透過硬連結發布，既有目的檔會得到結束碼 2。

檔案依回查單價、訂單編號排序，以便下游依價格範圍查核。跨專案演練交錯建立 6,144 筆訂單，尋找單價 800 美分且數量為 2 的訂單。Rowgroup Scout 從檔尾識別出三組中只有一組需要保留，再以 DuckDB 實查並逐筆核對全部 1,024 個訂單編號。[整合演練](layout_drill.py) · [Rowgroup Scout](https://github.com/peca12968/price-as-of/tree/main/modules/rowgroup-scout)

### 匯出兩個截止點的比較明細

```sh
python audit.py examples/revisions.csv examples/orders.csv --from-as-of 2026-04-13T00:00:00Z --as-of 2026-04-23T00:00:00Z --parquet comparison.parquet
```

可將同一批舊訂單交給下游查核。Parquet 每一列保留兩個截止時間、兩組價格來源和 `change` 分類，包含未異動的訂單。結果按 SKU 和訂單號排序。K16 在起始截止時間之後成立，所以範例的報告檔有 5 筆，另有 1 筆新單計入命令輸出的 `orders_after_from_cutoff`。

```sql
SELECT change, count(*) AS orders, sum(delta_cents) AS net_cents
FROM read_parquet('comparison.parquet')
GROUP BY change
ORDER BY change;
```

兩端皆有唯一價格時，`delta_cents` 是精確的 `DECIMAL(38,0)` 數量加權差額。無法比較時為 NULL，價格相同時為 0，兩者可用 SQL 分開核對。匯出空批次仍會建立具有完整欄位型別的 Parquet。Windows 使用同磁碟重新命名發布完整檔案，已在 exFAT 核對寫入、回讀和同名並行匯出。兩個匯出程序競爭同一檔名時只有一個會成功。執行 `python cutoff_parquet_demo.py` 可重跑兩個範例，並列出從實際 Parquet 讀回的資料。[回讀範例](examples/cutoff-parquet.json) · [Parquet 回讀與並行測試](test_parquet.py)

### 核對雙時間查詢

測試以固定種子建立 180 筆價格修訂與 240 筆訂單，在 3 個查核截止時間逐筆比對兩種觀點，共 1,440 次價格查詢。獨立 Python 實作按登錄順序逐筆套用修訂與撤回，再搜尋當時有效的候選，核對狀態、價格、來源版本及時間。邊界測試另外涵蓋修訂前一微秒、修訂當下、零元價格、相同金額的歧義及亂序重送。[測試程式](test_audit.py)

**履歷用語**　以 DuckDB 視窗函式實作雙時間價格查核，支援補登、更正、撤回及同時生效的價格衝突；用 Python 重播歷史版本，逐筆核對 1,440 次查詢結果。

本專案使用 AI 輔助開發。商品、價格與訂單皆為合成資料。

[同庫模組與整合測試](modules/README.md)
