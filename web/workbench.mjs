import { buildReport } from "./schedule.mjs";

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

function calculate() {
  reset("計算中…");
  try {
    const dates = Object.fromEntries(dateIds.map(key => [key, $(key).value]));
    const skus = $("sku").value.split(/\r?\n/).filter(Boolean);
    const report = buildReport($("csv").value, skus, dates, $("mode").value);
    render(report);
    active = report;
  } catch (error) {
    fail(error);
  }
}

async function loadSample() {
  const token = ++importId;
  reset("載入範例中…");
  try {
    sample ??= await Promise.all([fetch("./revisions.csv"), fetch("./price-coverage.json")]).then(async ([a, b]) => {
      if (!a.ok || !b.ok) throw new Error("範例目前無法讀取。");
      return [await a.text(), (await b.json())[0]];
    });
    if (token !== importId) return;
    $("csv").value = sample[0];
    $("mode").value = "coverage";
    $("sku").value = sample[1].sku_reports.map(({ sku }) => sku).join("\n");
    for (const key of dateIds) $(key).value = sample[1][key];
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
for (const input of [$("csv"), $("mode"), $("sku"), ...dateIds.map($)]) {
  input.addEventListener("input", () => {
    importId++;
    reset("輸入已變更，請重新計算。");
  });
}
$("sample").addEventListener("click", loadSample);
$("download").addEventListener("click", () => {
  if (!active) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(active, null, 2) + "\n"], { type: "application/json" }));
  const link = element("a");
  link.href = url;
  link.download = "price-as-of-report.json";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
});
loadSample();
