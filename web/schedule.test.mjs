import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildOrderComparison, buildOrderHistory, buildReport, explainPricePoint, readRevisions } from "./schedule.mjs";

const fixture = async name => readFile(new URL("../examples/" + name, import.meta.url), "utf8");
const header = "change_id,revision,sku,action,effective_at,recorded_at,unit_cents";
const scope = {
  effective_from: "2026-01-01T08:00:00+08:00",
  effective_until: "2026-01-01T00:00:00.000004Z",
  from_cutoff: "2025-12-31T23:59:59.999999Z",
  cutoff: "2026-01-01T00:00:00Z",
};
const microseconds = [
  header,
  '"a,1",1,TEST,set,2026-01-01T00:00:00.000001Z,2025-12-31T23:59:59.999998Z,0',
  'b,1,TEST,set,2026-01-01T08:00:00.000001+08:00,2026-01-01T00:00:00Z,10',
  'b,2,TEST,withdraw,,2026-01-01T00:00:00.000003Z,',
].join("\r\n");

test("browser coverage and schedules match the published DuckDB CLI examples", async () => {
  const csv = await fixture("revisions.csv");
  for (const example of JSON.parse(await fixture("price-coverage.json"))) {
    assert.deepEqual(buildReport(csv, example.sku_reports.map(row => row.sku).reverse(), example), example);
  }
  for (const example of JSON.parse(await fixture("effective-schedule.json"))) {
    assert.deepEqual(buildReport(csv, [example.sku], example, "schedule"), example);
  }
});

test("quoted identifiers and exact cutoff edges match DuckDB with custom CSV", async t => {
  const parent = tmpdir();
  const directory = await mkdtemp(join(parent, "price-browser-"));
  assert.match(relative(parent, directory), /^price-browser-[^/\\]+$/);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const csv = join(directory, "revisions.csv");
  await writeFile(csv, microseconds);
  const tool = fileURLToPath(new URL("../price_schedule.py", import.meta.url));
  const child = spawnSync("python", ["-B", tool, csv, "--coverage", "--sku", "TEST", "--sku", "UNKNOWN",
    "--effective-from", scope.effective_from, "--effective-until", scope.effective_until,
    "--from-as-of", scope.from_cutoff, "--as-of", scope.cutoff], { encoding: "utf8", timeout: 20_000 });
  assert.equal(child.status, 0, child.error ?? child.stderr);
  const actual = buildReport(microseconds, ["UNKNOWN", "TEST"], scope);
  assert.deepEqual(actual, JSON.parse(child.stdout));
  assert.deepEqual(actual.sku_reports[0].after_us, { priced: 0, missing: 1, ambiguous: 3 });
  const later = buildReport(microseconds, ["TEST"], { ...scope, from_cutoff: scope.cutoff, cutoff: "2026-01-01T00:00:00.000003Z" });
  const resolved = later.sku_reports[0].issues.find(row => row.change === "resolved");
  assert.equal(resolved.after.sources[0].change_id, "a,1");
  assert.equal(resolved.duration_us, 3);
});

test("invalid histories fail and large prices stay exact", () => {
  const row = "big,1,BIG,set,2026-01-01T00:00:00Z,2026-01-01T00:00:00Z,9007199254740993";
  const csv = [header, row].join("\n");
  const report = buildReport(csv, ["BIG"], scope, "schedule");
  assert.equal(report.segments[0].after.unit_cents, "9007199254740993");
  assert.equal(report.segments[0].before.status, "missing");
  assert.doesNotThrow(() => readRevisions(csv + "\n" + row + "\n"));
  assert.throws(() => readRevisions(csv + "\n" + row.replace(/3$/, "4")), /同一修訂/);
  assert.throws(() => readRevisions(csv.replace(",1,BIG,", ",2,BIG,")), /第 1 版/);
  assert.throws(() => buildReport(csv, ["BIG"], { ...scope, cutoff: "2026-02-30T00:00:00Z" }), /無效日期/);
  assert.throws(() => buildReport(csv, ["BIG", "BIG"], scope), /只填一次/);
});

test("browser order history matches every published DuckDB order trace", async () => {
  const csv = await fixture("revisions.csv");
  for (const expected of JSON.parse(await fixture("history.json"))) {
    assert.deepEqual(buildOrderHistory(csv, expected.sku, expected), expected);
  }
});

test("order history matches DuckDB across atomic batches, ambiguity, reactivation and the exact cutoff", async t => {
  const parent = tmpdir();
  const directory = await mkdtemp(join(parent, "price-browser-"));
  assert.match(relative(parent, directory), /^price-browser-[^/\\]+$/);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const csv = [
    header,
    "base,1,TRACE,set,2025-12-30T00:00:00Z,2025-12-30T00:00:00Z,900",
    "promo,1,TRACE,set,2025-12-31T00:00:00Z,2025-12-31T00:00:00Z,850",
    "replacement,1,TRACE,set,2025-12-31T00:00:00Z,2026-01-01T08:00:00.000002+08:00,880",
    "promo,2,TRACE,set,2026-01-02T00:00:00Z,2026-01-01T00:00:00.000002Z,850",
    "extra,1,TRACE,set,2025-12-31T00:00:00Z,2026-01-01T00:00:00.000003Z,880",
    "extra,2,TRACE,withdraw,,2026-01-01T00:00:00.000004Z,",
    "future,1,TRACE,set,2026-01-03T00:00:00Z,2026-01-01T00:00:00.000005Z,1000",
    "replacement,2,TRACE,withdraw,,2026-01-01T00:00:00.000006Z,",
    "promo,3,TRACE,set,2025-12-31T00:00:00Z,2026-01-01T00:00:00.000007Z,850",
  ].join("\n");
  const input = { order_id:"T1", placed_at:"2026-01-01T00:00:00.000001Z", quantity:"3",
    cutoff:"2026-01-01T08:00:00.000006+08:00" };
  const revisions = join(directory, "revisions.csv"), orders = join(directory,"orders.csv");
  await writeFile(revisions, csv);
  await writeFile(orders, "order_id,sku,placed_at,quantity\nT1,TRACE," + input.placed_at + ",3\n");
  const tool = fileURLToPath(new URL("../audit.py",import.meta.url));
  for (const include of [false,true]) {
    const child = spawnSync("python", ["-B",tool,revisions,orders,"--as-of",input.cutoff,"--history","T1",
      ...(include ? ["--include-unchanged-revisions"] : [])], { encoding:"utf8", timeout:20000 });
    assert.equal(child.status,0,child.error??child.stderr);
    const actual = buildOrderHistory(csv,"TRACE",{ ...input, include_unchanged_revisions:include });
    assert.deepEqual(actual,JSON.parse(child.stdout));
    assert.equal(actual.history[1].recorded_revisions.length,2);
    assert.equal(actual.history[1].status,"priced");
    assert.equal(actual.history[2].status,"ambiguous");
    assert.equal(actual.history.at(-1).unit_cents,900);
    assert.equal(actual.history.some(row => row.change === "unchanged"),include);
  }
});

test("timeline keeps unsafe integer values exact and respects missing or invalid baselines", () => {
  const input = { order_id:"EMPTY", placed_at:"2026-01-01T00:00:00Z", cutoff:"2026-01-01T00:00:00Z", quantity:"9007199254740993" };
  const row = "huge,1,HUGE,set,2026-01-01T00:00:00Z,2026-01-01T00:00:00Z,9007199254740997";
  const csv = [header,row].join("\n");
  assert.equal(buildOrderHistory(csv,"HUGE",input).history[0].unit_cents,"9007199254740997");
  const missing = buildOrderHistory(csv,"UNKNOWN",input);
  assert.equal(missing.quantity,input.quantity);
  assert.equal(missing.history[0].status,"missing");
  assert.throws(() => buildOrderHistory(csv,"HUGE",{ ...input, quantity:"0" }),/範圍/);
  assert.throws(() => buildOrderHistory(csv,"HUGE",{ ...input, cutoff:"2025-12-31T00:00:00Z" }),/早於/);
});

test("point explanations agree with all published coverage intervals and isolate later registrations", async () => {
  const csv = await fixture("revisions.csv");
  for (const report of JSON.parse(await fixture("price-coverage.json"))) {
    for (const group of report.sku_reports) {
      for (const row of group.issues) {
        const trace = explainPricePoint(csv, group.sku, { ...report, effective_at: row.effective_from });
        assert.deepEqual(trace.before.state, row.before);
        assert.deepEqual(trace.after.state, row.after);
      }
    }
  }
  for (const report of JSON.parse(await fixture("effective-schedule.json"))) {
    for (const row of report.segments) {
      const trace = explainPricePoint(csv, report.sku, { ...report, effective_at: row.effective_from });
      assert.deepEqual(trace.before.state, row.before);
      assert.deepEqual(trace.after.state, row.after);
    }
  }
  const trace = explainPricePoint(microseconds, "TEST", { ...scope,
    effective_at: "2026-01-01T08:00:00.000001+08:00", cutoff: "2026-01-01T00:00:00.000003Z" });
  assert.equal(trace.effective_at, "2026-01-01T00:00:00.000001Z");
  assert.deepEqual(trace.before.decisions[1], { change_id: "b", decision: "not_recorded", revision: null });
  assert.deepEqual(trace.after.decisions[1], { change_id: "b", decision: "withdrawn", revision: 2, action: "withdraw",
    effective_at: null, recorded_at: "2026-01-01T00:00:00.000003Z", unit_cents: null });
  assert.equal(trace.after.decisions[0].decision, "candidate");
  assert.equal(trace.after.state.unit_cents, 0);

  const point = { effective_at: "2026-04-13T00:00:00Z", from_cutoff: "2026-04-16T00:00:00Z", cutoff: "2026-04-23T00:00:00Z" };
  const spring = explainPricePoint(csv, "KIT", point);
  assert.deepEqual(spring.before.decisions.map(row => row.decision), ["earlier_effective", "future_effective", "candidate"]);
  assert.deepEqual(spring.after.decisions.map(row => row.decision), ["candidate", "withdrawn", "future_effective"]);
  assert.equal(spring.after.decisions.find(row => row.change_id === "spring").revision, 2);
  const clip = explainPricePoint(csv, "KIT", { ...point, from_cutoff: "2026-04-10T00:00:00Z", cutoff: "2026-04-12T00:00:00Z" });
  assert.ok(clip.before.decisions.every(row => row.change_id !== "flash"));
  assert.ok(clip.after.decisions.every(row => row.change_id !== "flash"));
  const noData = explainPricePoint(csv, "UNKNOWN", point);
  assert.deepEqual(noData.after, { state: { status: "missing", unit_cents: null, sources: [] }, decisions: [] });
  assert.throws(() => explainPricePoint(csv, "KIT", { ...point, cutoff: point.effective_at }), /原截止日/);
});

test("browser batch comparison agrees with every published DuckDB cutoff comparison", async () => {
  const [revisions, orders, examples] = await Promise.all(["revisions.csv", "orders.csv", "cutoff-diff.json"].map(fixture));
  for (const expected of JSON.parse(examples)) {
    const { excluded_unchanged, ...actual } = buildOrderComparison(revisions, orders, expected);
    assert.deepEqual(actual, expected);
    assert.ok(excluded_unchanged.some(row => row.order_id === "X04" && row.after.status === "missing"));
    assert.equal(actual.changes.filter(row => row.delta_cents === null).length + excluded_unchanged.length, actual.excluded_orders);
  }
});

test("batch reports retain offset and microsecond boundaries while separating increases and decreases", async t => {
  const directory = await mkdtemp(join(tmpdir(), "price-browser-"));
  assert.match(relative(tmpdir(), directory), /^price-browser-[^/\\]+$/);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const revised = [
    header,
    "up,1,UP,set,2026-01-01T00:00:00.000001Z,2025-12-31T00:00:00Z,10",
    "up,2,UP,set,2026-01-01T00:00:00.000001Z,2026-01-01T00:00:00.000002Z,11",
    "down,1,DOWN,set,2026-01-01T00:00:00.000001Z,2025-12-31T00:00:00Z,20",
    "down,2,DOWN,set,2026-01-01T00:00:00.000001Z,2026-01-01T00:00:00.000002Z,19",
  ].join("\n");
  const orderHeader = "order_id,sku,placed_at,quantity";
  const rows = [
    orderHeader,
    '"sale,up",UP,2026-01-01T08:00:00.000001+08:00,7',
    "sale-down,DOWN,2026-01-01T00:00:00.000001Z,7",
    "unpriced,UNKNOWN,2026-01-01T00:00:00Z,1",
    "just-after,UP,2026-01-01T00:00:00.000002Z,1",
  ].join("\r\n");
  const input = { from_cutoff: "2026-01-01T00:00:00.000001Z", cutoff: "2026-01-01T00:00:00.000002Z" };
  const revisionFile = join(directory, "revisions.csv"), orderFile = join(directory, "orders.csv");
  await Promise.all([writeFile(revisionFile, revised), writeFile(orderFile, rows)]);
  const tool = fileURLToPath(new URL("../audit.py", import.meta.url));
  const child = spawnSync("python", ["-B", tool, revisionFile, orderFile, "--from-as-of", input.from_cutoff,
    "--as-of", input.cutoff], { encoding: "utf8", timeout: 20000 });
  assert.equal(child.status, 0, child.error ?? child.stderr);
  const { excluded_unchanged, ...actual } = buildOrderComparison(revised, "\uFEFF" + rows, input);
  assert.deepEqual(actual, JSON.parse(child.stdout));
  assert.equal(excluded_unchanged[0].order_id, "unpriced");
  assert.deepEqual([actual.cohort_orders, actual.orders_after_from_cutoff, actual.increase_cents,
    actual.decrease_cents, actual.net_delta_cents], [3, 1, 7, 7, 0]);

  const huge = "9007199254740993";
  const large = buildOrderComparison(revised, rows.replaceAll(",7", "," + huge), input);
  assert.deepEqual([large.increase_cents, large.decrease_cents, large.net_delta_cents], [huge, huge, 0]);
  assert.equal(large.changes.find(row => row.order_id === "sale,up").delta_cents, huge);
  assert.equal(buildOrderComparison(revised, orderHeader, input).net_delta_cents, null);
  assert.throws(() => buildOrderComparison(revised, rows + "\nsale-down,UP,2026-01-01T00:00:00Z,1", input), /訂單編號重複/);
  assert.throws(() => buildOrderComparison(revised, rows, { ...input, cutoff: input.from_cutoff }), /新截止日不得早於/);
});
