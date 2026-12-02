import { buildOrderHistory, buildReport } from "./schedule.mjs";

const $ = id => document.getElementById(id);
const dateIds = ["effective_from", "effective_until", "from_cutoff", "cutoff"];
const labels = { priced: "有價格", missing: "缺價", ambiguous: "價格歧義" };
const changes = { opened: "新增異常", resolved: "已解決", persisted: "仍有異常", status_changed: "狀態改變",
  unchanged: "未變更", unit_price_changed: "價格變更", source_changed: "來源修訂改變" };
const print = new Intl.NumberFormat("zh-TW");
let active;
let importId = 0;
let sample;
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

function showRange(item) {
  const panel = element("details", undefined, "range");
  panel.append(element("summary", changes[item.change] + " · " + item.effective_from + " 至 " + item.effective_until));
  if (item.duration_us !== undefined) panel.append(element("p", print.format(BigInt(item.duration_us)) + " 微秒"));
  if (item.unit_delta_cents != null) panel.append(element("p", "價格差額 " + print.format(BigInt(item.unit_delta_cents)) + " 分"));
  panel.append(describe(item.before, "原截止日"), describe(item.after, "新截止日"));
  return panel;
}

function render(report) {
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
    for (const row of rows) block.append(showRange(row));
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

function updateMode() {
  const history = $("mode").value === "history";
  for (const id of dateIds.filter(id => id !== "cutoff")) {
    const field = $(id);
    field.disabled = history;
    field.closest("div").hidden = history;
  }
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
    } else {
      report = buildReport($("csv").value, skus, dates, mode);
      render(report);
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
    calculate();
  } catch (error) {
    if (token === importId) fail(error);
  }
}

$("csv-file").addEventListener("change", async event => {
  const file = event.currentTarget.files[0];
  event.currentTarget.value = "";
  if (!file) return;
  const token = ++importId;
  reset("讀取 CSV 中…");
  try {
    const value = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    if (token !== importId) return;
    $("csv").value = value;
    reset("CSV 已載入，請輸入 SKU 和查核區間。");
  } catch {
    if (token === importId) fail(new Error("無法讀取 UTF-8 CSV。"));
  }
});
form.addEventListener("submit", event => {
  event.preventDefault();
  importId++;
  calculate();
});
for (const input of [$("csv"), $("mode"), $("sku"), ...dateIds.map($), ...["order_id", "placed_at", "quantity", "include_all"].map($)]) {
  input.addEventListener("input", () => {
    importId++;
    reset("輸入已變更，請重新計算。");
  });
}
$("mode").addEventListener("change", updateMode);
$("sample").addEventListener("click", () => loadSample($("mode").value));
$("download").addEventListener("click", () => {
  if (!active) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(active, null, 2) + "\n"], { type: "application/json" }));
  const link = element("a");
  link.href = url;
  link.download = "price-as-of-report.json";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
});
loadSample(new URLSearchParams(location.search).get("mode") === "history" ? "history" : "coverage");
