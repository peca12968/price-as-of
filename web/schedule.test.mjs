import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildReport, readRevisions } from "./schedule.mjs";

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
