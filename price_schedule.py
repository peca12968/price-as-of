"""Compare effective price schedules or audit coverage as known at two cutoffs."""
import argparse
import csv
from datetime import timedelta
import json
from pathlib import Path

import duckdb

from audit import ROOT, identifier, load_history, load_revisions, price_change, price_state, timestamp


SCHEDULE_QUESTIONS = """
    WITH inputs AS (
        SELECT unnest(?::VARCHAR[]) AS sku, ?::TIMESTAMP AS starts, ?::TIMESTAMP AS stops,
               ?::TIMESTAMP AS from_cutoff, ?::TIMESTAMP AS cutoff
    ), cutoffs AS (
        SELECT sku, 'before' AS perspective, from_cutoff AS known_at FROM inputs
        UNION ALL
        SELECT sku, 'after', cutoff FROM inputs
    ), visible AS (
        SELECT r.sku, r.effective_at, r.action
        FROM revisions r JOIN cutoffs c USING (sku)
        WHERE r.recorded_at <= c.known_at
        QUALIFY row_number() OVER (PARTITION BY c.perspective, r.change_id ORDER BY r.revision DESC) = 1
    ), boundaries AS (
        SELECT sku, starts AS placed_at FROM inputs
        UNION
        SELECT v.sku, v.effective_at FROM visible v JOIN inputs i USING (sku)
        WHERE action = 'set' AND effective_at > starts AND effective_at < stops
    )
    SELECT b.placed_at::VARCHAR AS order_id, b.sku, b.placed_at, 1::BIGINT AS quantity, c.perspective, c.known_at
    FROM boundaries b JOIN cutoffs c USING (sku)
"""


def utc(value):
    return value.isoformat() + "Z"


def schedules(revisions, skus, effective_from, effective_until, from_cutoff, cutoff):
    skus = [identifier(sku) for sku in skus]
    selected = set(skus)
    if not skus or len(selected) != len(skus):
        raise ValueError("select at least one SKU and do not repeat it")
    if effective_from >= effective_until:
        raise ValueError("effective start must be before the exclusive end")
    if from_cutoff > cutoff:
        raise ValueError("comparison start must be at or before the audit cutoff")

    revisions = [row for row in revisions if row[2] in selected and row[5] <= cutoff]
    with duckdb.connect(":memory:") as db:
        load_revisions(db, revisions)
        db.execute("CREATE TEMP TABLE price_questions AS " + SCHEDULE_QUESTIONS,
                   [skus, effective_from, effective_until, from_cutoff, cutoff])
        rows = db.execute((ROOT / "prices.sql").read_text(encoding="utf-8")).fetchall()

    by_sku = {sku: {} for sku in sorted(skus)}
    for _, sku, start, _, view, status, unit, sources, _ in rows:
        by_sku[sku].setdefault(start, {})[view] = price_state(status, unit, sources)
    return {sku: schedule_segments(by_start, effective_until) for sku, by_start in by_sku.items()}


def schedule_segments(by_start, effective_until):
    segments = []
    points = [*sorted(by_start), effective_until]
    for start, end in zip(points, points[1:]):
        before, after = (by_start[start][view] for view in ("before", "after"))
        if segments and segments[-1][2:] == (before, after):
            segments[-1] = (segments[-1][0], end, before, after)
            continue
        segments.append((start, end, before, after))
    return segments


def compare_schedule(revisions, sku, effective_from, effective_until, from_cutoff, cutoff):
    windows = schedules(revisions, [sku], effective_from, effective_until, from_cutoff, cutoff)
    segments = []
    for start, end, before, after in windows[sku]:
        old, new = before["unit_cents"], after["unit_cents"]
        segments.append({"effective_from": utc(start), "effective_until": utc(end),
                         "change": price_change(before, after),
                         "unit_delta_cents": new - old if old is not None and new is not None else None,
                         "before": before, "after": after})
    return {"sku": sku, "effective_from": utc(effective_from), "effective_until": utc(effective_until),
            "from_cutoff": utc(from_cutoff), "cutoff": utc(cutoff), "segments": segments}


def audit_coverage(revisions, skus, effective_from, effective_until, from_cutoff, cutoff):
    windows = schedules(revisions, skus, effective_from, effective_until, from_cutoff, cutoff)
    reports = []
    for sku, segments in windows.items():
        statuses = ("priced", "missing", "ambiguous")
        before_us, after_us = dict.fromkeys(statuses, 0), dict.fromkeys(statuses, 0)
        issues = []
        for start, end, before, after in segments:
            duration_us = (end - start) // timedelta(microseconds=1)
            old, new = before["status"], after["status"]
            before_us[old] += duration_us
            after_us[new] += duration_us
            if old == new == "priced":
                continue
            if old == "priced":
                change = "opened"
            elif new == "priced":
                change = "resolved"
            else:
                change = "persisted" if old == new else "status_changed"
            issues.append({"effective_from": utc(start), "effective_until": utc(end),
                           "duration_us": duration_us, "change": change, "before": before, "after": after})
        reports.append({"sku": sku, "before_us": before_us, "after_us": after_us, "issues": issues})
    return {"effective_from": utc(effective_from), "effective_until": utc(effective_until),
            "from_cutoff": utc(from_cutoff), "cutoff": utc(cutoff), "sku_reports": reports}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("revisions", type=Path)
    parser.add_argument("--sku", required=True, action="append", help="repeat with --coverage")
    parser.add_argument("--coverage", action="store_true", help="report missing and ambiguous effective spans")
    parser.add_argument("--effective-from", required=True)
    parser.add_argument("--effective-until", required=True)
    parser.add_argument("--from-as-of", required=True)
    parser.add_argument("--as-of", required=True)
    args = parser.parse_args()
    if len(args.sku) != 1 and not args.coverage:
        parser.error("use --coverage to audit multiple SKUs")
    try:
        report = audit_coverage if args.coverage else compare_schedule
        selection = args.sku if args.coverage else args.sku[0]
        result = report(load_history(args.revisions), selection, timestamp(args.effective_from),
                        timestamp(args.effective_until), timestamp(args.from_as_of), timestamp(args.as_of))
    except (ValueError, OverflowError, OSError, csv.Error, duckdb.Error) as exc:
        parser.exit(2, f"schedule failed: {exc}\n")
    print(json.dumps(result, ensure_ascii=True, indent=2))


if __name__ == "__main__":
    main()
