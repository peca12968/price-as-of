import { buildOrderComparison, buildOrderHistory, buildReport, explainPricePoint } from "./schedule.mjs";

const $ = id => document.getElementById(id);
const dateIds = ["effective_from", "effective_until", "from_cutoff", "cutoff"];
const labels = { priced: "有價格", missing: "缺價", ambiguous: "價格歧義" };
const changes = { opened: "新增異常", resolved: "已解決", persisted: "仍有異常", status_changed: "狀態改變",
  unchanged: "未變更", unit_price_changed: "價格變更", source_changed: "來源修訂改變" };
const print = new Intl.NumberFormat("zh-TW");
let active;
let importId = 0;
let sample, orderSample;
const form = document.querySelector("form");

function element(tag, text, css) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (css) node.className = css;
  return node;
}

function reset(status) {
  active = null;
  $("result").hidden = true;
  $("error").hidden = true;
  $("status").textContent = status;
}

function fail(error) {
  reset("查核未完成");
  $("error").textContent = error.message;
  $("error").hidden = false;
}

function describe(state, label) {
  const region = element("div");
  const price = state.unit_cents === null ? "" : " · " + print.format(BigInt(state.unit_cents)) + " 分";
  region.append(element("p", label + " · " + labels[state.status] + price));
  if (state.sources.length) {
    const list = element("ul");
    for (const source of state.sources) {
      list.append(element("li", source.change_id + " 第 " + source.revision + " 版 · " + print.format(BigInt(source.unit_cents)) +
        " 分 · 生效 " + source.effective_at + " · 登錄 " + source.recorded_at));
    }
    region.append(list);
  }
  return region;
}


function saveJson(data, name) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" }));
  const link = element("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function describeDecisions({ decisions }, heading) {
  const block = element("section", undefined, "source-decisions");
  block.append(element("h4", heading));
  if (!decisions.length) {
    block.append(element("p", "截至新截止日，此 SKU 無修訂登錄。"));
    return block;
  }
  const labels = { candidate: "適用候選", withdrawn: "已撤回", future_effective: "尚未生效",
    earlier_effective: "有較晚生效的候選", not_recorded: "尚未登錄" };
  const list = element("ul");
  for (const row of decisions) {
    const detail = row.revision === null ? "" : " · 第 " + row.revision + " 版 · 登錄 " + row.recorded_at;
    const price = row.unit_cents === null || row.unit_cents === undefined ? "" :
      " · " + print.format(BigInt(row.unit_cents)) + " 分 · 生效 " + row.effective_at;
    list.append(element("li", row.change_id + " · " + labels[row.decision] + detail + price));
  }
  block.append(list);
  return block;
}

function sourceTrace(point, sku, report, csv, position = "本段生效起點") {
  const panel = element("details", undefined, "source-trace");
  panel.append(element("summary", "查看兩個截止日的來源判定"));
  panel.addEventListener("toggle", () => {
    if (!panel.open || panel.childElementCount > 1) return;
    try {
      const trace = explainPricePoint(csv, sku, { effective_at: point, from_cutoff: report.from_cutoff, cutoff: report.cutoff });
      panel.append(element("p", "以" + position + " " + trace.effective_at + " 查核。"),
        describeDecisions(trace.before, "原截止日 " + trace.from_cutoff),
        describeDecisions(trace.after, "新截止日 " + trace.cutoff));
      const download = element("button", "下載這段判定 JSON");
      download.type = "button";
      download.onclick = () => saveJson(trace, "price-source-decision.json");
      panel.append(download);
    } catch (error) {
      panel.append(element("p", error.message));
    }
  });
  return panel;
}

function showRange(item, sku, report, csv) {
  const panel = element("details", undefined, "range");
  panel.append(element("summary", changes[item.change] + " · " + item.effective_from + " 至 " + item.effective_until));
  if (item.duration_us !== undefined) panel.append(element("p", print.format(BigInt(item.duration_us)) + " 微秒"));
  if (item.unit_delta_cents != null) panel.append(element("p", "價格差額 " + print.format(BigInt(item.unit_delta_cents)) + " 分"));
  panel.append(describe(item.before, "原截止日"), describe(item.after, "新截止日"),
    sourceTrace(item.effective_from, sku, report, csv));
  return panel;
}

function render(report, csv) {
  const groups = report.sku_reports ?? [{ sku: report.sku, segments: report.segments }];
  $("groups").replaceChildren(...groups.map(group => {
    const block = element("section", undefined, "report-group");
    block.append(element("h3", group.sku));
    if (group.before_us) {
      const totals = element("div", undefined, "totals");
      for (const [status, label] of Object.entries(labels)) {
        const item = element("div");
        item.append(element("strong", label), element("p", "原 " + print.format(BigInt(group.before_us[status]))),
          element("p", "新 " + print.format(BigInt(group.after_us[status]))));
        totals.append(item);
      }
      block.append(element("p", "覆蓋時間（微秒）"), totals);
    }
    const rows = group.issues ?? group.segments;
    if (!rows.length) block.append(element("p", "這個區間沒有缺價或歧義。"));
    for (const row of rows) block.append(showRange(row, group.sku, report, csv));
    return block;
  }));
  $("result").hidden = false;
  $("status").textContent = "已完成查核";
}

function renderHistory(report) {
  const block = element("section", undefined, "report-group");
  block.append(element("h3", report.order_id + " · " + report.sku),
    element("p", "下單 " + report.placed_at + " · " + print.format(BigInt(report.quantity)) + " 件"),
    element("p", "查核截止 " + report.cutoff));
  for (const [index, step] of report.history.entries()) {
    const panel = element("details", undefined, "range");
    const label = index === 0 ? "下單時" : changes[step.change] ?? "修訂登錄後";
    panel.append(element("summary", label + " · " + step.known_at + " · " + labels[step.status]));
    if (step.recorded_revisions.length) {
      panel.append(element("p", "同一時間登錄的修訂"));
      const revisions = element("ul");
      for (const row of step.recorded_revisions) {
        revisions.append(element("li", row.change_id + " 第 " + row.revision + " 版 · " +
          (row.action === "withdraw" ? "撤回" : "設價")));
      }
      panel.append(revisions);
    }
    panel.append(describe(step, "適用價格"));
    block.append(panel);
  }
  $("groups").replaceChildren(block);
  $("result").hidden = false;
  $("status").textContent = "已完成追查 · " + report.history.length + " 個時間點";
}

function money(value, signed = false) {
  if (value === null) return "無可比金額";
  const amount = BigInt(value);
  return (signed && amount > 0n ? "+" : "") + print.format(amount) + " 分";
}

function comparisonTotals(report) {
  const totals = element("div", undefined, "totals");
  for (const [label, value] of [
    ["淨額", money(report.net_delta_cents, true)],
    ["增額", money(report.increase_cents)],
    ["減額", money(report.decrease_cents)],
  ]) {
    const cell = element("div");
    cell.append(element("strong", label), element("p", value));
    totals.append(cell);
  }
  return [
    element("p", report.cohort_orders + " 筆舊單 · " + report.comparable_orders + " 筆可比較 · " +
      report.excluded_orders + " 筆無法比較金額"),
    totals,
  ];
}

function comparisonRow(row, report, csv) {
  const details = element("details", undefined, "range");
  const label = row.change === "unchanged" ? "兩次皆無唯一價格" : changes[row.change];
  details.append(element("summary", row.order_id + " · " + label + " · " + money(row.delta_cents, true)),
    element("p", "下單 " + row.placed_at + " · " + print.format(BigInt(row.quantity)) + " 件"),
    describe(row.before, "原截止日"), describe(row.after, "新截止日"),
    sourceTrace(row.placed_at, row.sku, report, csv, "下單時間"));
  return details;
}

function renderOrderComparison(report, csv) {
  const overview = element("section", undefined, "report-group");
  overview.append(element("h3", "同一批舊單"),
    element("p", report.from_cutoff + " 至 " + report.cutoff),
    ...comparisonTotals(report));
  if (report.orders_after_from_cutoff) {
    overview.append(element("p", "另有 " + report.orders_after_from_cutoff + " 筆較新的訂單未納入比較。"));
  }

  const rowsBySku = new Map();
  for (const row of [...report.changes, ...report.excluded_unchanged]) {
    if (!rowsBySku.has(row.sku)) rowsBySku.set(row.sku, []);
    rowsBySku.get(row.sku).push(row);
  }

  const skuGroups = report.by_sku.map(skuReport => {
    const group = element("details", undefined, "report-group range");
    group.append(element("summary", skuReport.sku + " · 淨額 " + money(skuReport.net_delta_cents, true)),
      ...comparisonTotals(skuReport));
    const rows = rowsBySku.get(skuReport.sku) ?? [];
    if (!rows.length) {
      group.append(element("p", "這個 SKU 的訂單沒有異動或價格缺漏。"));
      return group;
    }
    const list = element("div");
    const more = element("button", "顯示更多訂單");
    more.type = "button";
    let visible = 0;
    function showMore() {
      const page = rows.slice(visible, visible + 30);
      list.append(...page.map(row => comparisonRow(row, report, csv)));
      visible += page.length;
      more.hidden = visible === rows.length;
    }
    more.onclick = showMore;
    group.append(list, more);
    more.hidden = true;
    group.addEventListener("toggle", () => {
      if (group.open && !visible) showMore();
    });
    return group;
  });
  $("groups").replaceChildren(overview, ...skuGroups);
  $("result").hidden = false;
  $("status").textContent = "已比較 · " + report.cohort_orders + " 筆舊單";
}

function updateMode() {
  const mode = $("mode").value;
  const history = mode === "history", orders = mode === "orders";
  for (const id of ["sku", ...dateIds.filter(id => id !== "cutoff")]) {
    const hidden = id === "sku" ? orders : history || (orders && id !== "from_cutoff");
    $(id).disabled = hidden;
    $(id).closest("div").hidden = hidden;
  }
  $("order-csv-fields").hidden = !orders;
  for (const field of $("order-csv-fields").querySelectorAll("input, textarea")) field.disabled = !orders;
  document.querySelector('label[for="sku"]').textContent = history ? "SKU（限一個）" : "SKU（每行一個）";
  document.querySelector('label[for="cutoff"]').textContent = history ? "查核截止時間" : "新資料截止日";
  $("history-fields").hidden = !history;
  for (const field of $("history-fields").querySelectorAll("input")) field.disabled = !history;
}

function calculate() {
  reset("計算中…");
  try {
    const dates = Object.fromEntries(dateIds.map(key => [key, $(key).value]));
    const skus = $("sku").value.split(/\r?\n/).filter(Boolean);
    const mode = $("mode").value;
    let report;
    if (mode === "history") {
      if (skus.length !== 1) throw new Error("訂單追查請輸入一個 SKU。");
      report = buildOrderHistory($("csv").value, skus[0], {
        order_id: $("order_id").value, placed_at: $("placed_at").value, quantity: $("quantity").value,
        cutoff: dates.cutoff, include_unchanged_revisions: $("include_all").checked,
      });
      renderHistory(report);
    } else if (mode === "orders") {
      const csv = $("csv").value;
      report = buildOrderComparison(csv, $("orders").value, dates);
      renderOrderComparison(report, csv);
    } else {
      const csv = $("csv").value;
      report = buildReport(csv, skus, dates, mode);
      render(report, csv);
    }
    active = report;
  } catch (error) {
    fail(error);
  }
}

async function loadSample(mode = "coverage") {
  const token = ++importId;
  reset("載入範例中…");
  try {
    sample ??= await Promise.all([fetch("./revisions.csv"), fetch("./price-coverage.json")]).then(async ([a, b]) => {
      if (!a.ok || !b.ok) throw new Error("範例目前無法讀取。");
      return [await a.text(), (await b.json())[0]];
    });
    if (mode === "orders" && orderSample === undefined) {
      const response = await fetch("./orders.csv");
      if (!response.ok) throw new Error("範例訂單目前無法讀取。");
      orderSample = await response.text();
    }
    if (token !== importId) return;
    $("csv").value = sample[0];
    $("mode").value = mode;
    $("sku").value = mode === "coverage" ? sample[1].sku_reports.map(({ sku }) => sku).join("\n") : "KIT";
    $("order_id").value = "K16";
    $("placed_at").value = "2026-04-16T00:00:00Z";
    $("quantity").value = "3";
    $("include_all").checked = false;
    updateMode();
    for (const key of dateIds) $(key).value = sample[1][key];
    if (mode === "history") $("cutoff").value = "2026-04-25T00:00:00Z";
    if (mode === "orders") {
      $("orders").value = orderSample;
      $("from_cutoff").value = "2026-04-13T00:00:00Z";
      $("cutoff").value = "2026-04-23T00:00:00Z";
    }
    calculate();
  } catch (error) {
    if (token === importId) fail(error);
  }
}

async function importCsv(event, destination, message) {
  const file = event.currentTarget.files[0];
  event.currentTarget.value = "";
  if (!file) return;
  const token = ++importId;
  reset("讀取 CSV 中…");
  try {
    const value = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    if (token !== importId) return;
    $(destination).value = value;
    reset(message);
  } catch {
    if (token === importId) fail(new Error("無法讀取 UTF-8 CSV。"));
  }
}
$("csv-file").addEventListener("change", event => importCsv(event, "csv", $("mode").value === "orders"
  ? "CSV 已載入，請確認查核條件。" : "CSV 已載入，請輸入 SKU 和查核區間。"));
$("orders-file").addEventListener("change", event => importCsv(event, "orders", "訂單 CSV 已載入，請確認兩個截止日。"));
form.addEventListener("submit", event => {
  event.preventDefault();
  importId++;
  calculate();
});
for (const input of [$("csv"), $("orders"), $("mode"), $("sku"), ...dateIds.map($), ...["order_id", "placed_at", "quantity", "include_all"].map($)]) {
  input.addEventListener("input", () => {
    importId++;
    reset("輸入已變更，請重新計算。");
  });
}
$("mode").addEventListener("change", updateMode);
$("sample").addEventListener("click", () => loadSample($("mode").value));
$("download").addEventListener("click", () => {
  if (!active) return;
  saveJson(active, $("mode").value === "orders" ? "price-order-comparison.json" : "price-as-of-report.json");
});
const requested = new URLSearchParams(location.search).get("mode");
loadSample(["history", "orders", "schedule"].includes(requested) ? requested : "coverage");
