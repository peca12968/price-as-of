const stampPattern = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|([+-])([01]\d|2[0-3]):([0-5]\d))$/;
const revisionHeader = "change_id,revision,sku,action,effective_at,recorded_at,unit_cents".split(",");
const orderHeader = "order_id,sku,placed_at,quantity".split(",");
const orderChanges = ["unchanged", "status_changed", "unit_price_changed", "source_changed"];
const maxInteger = 2n ** 63n - 1n;
const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
const missing = { status: "missing", unit_cents: null, sources: [] };
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function compareText(a, b) {
  const left = Array.from(a);
  const right = Array.from(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const difference = left[i].codePointAt(0) - right[i].codePointAt(0);
    if (difference) return difference;
  }
  return left.length - right.length;
}

function timestamp(value) {
  const match = stampPattern.exec(value);
  if (!match) throw new Error("時間須含時區，且小數最多六位 · " + value);
  const [, local, fraction = "", zone, sign, hours, minutes] = match;
  const base = Date.parse(local + "Z");
  if (!Number.isFinite(base) || local.startsWith("0000") || new Date(base).toISOString().slice(0, 19) !== local) {
    throw new Error("無效日期或時間 · " + value);
  }
  const offset = zone === "Z" ? 0 : (Number(hours) * 60 + Number(minutes)) * (sign === "-" ? -1 : 1);
  const utc = base - offset * 60_000;
  const utcYear = new Date(utc).getUTCFullYear();
  if (utcYear < 1 || utcYear > 9999) throw new Error("UTC 日期超出 0001 至 9999 年。");
  return BigInt(utc) * 1000n + BigInt(fraction.padEnd(6, "0"));
}

function utc(value) {
  const us = ((value % 1_000_000n) + 1_000_000n) % 1_000_000n;
  const whole = new Date(Number((value - us) / 1000n)).toISOString().slice(0, 19);
  return whole + (us ? "." + String(us).padStart(6, "0") : "") + "Z";
}

const exactNumber = value => value >= -maxSafe && value <= maxSafe ? Number(value) : String(value);

function identifier(value) {
  if (!value || value.trim() !== value) throw new Error("識別碼不可空白或含有前後空白。");
  return value;
}

function integer(value, minimum) {
  if (!/^[0-9]+$/.test(value)) throw new Error("價格與修訂版號須為整數。");
  const number = BigInt(value);
  if (number < minimum || number > maxInteger) throw new Error("價格或修訂版號超出範圍。");
  return number;
}

function* csvRows(text) {
  const input = text.replace(/^\uFEFF/, "");
  const quoted = /"((?:""|[^"])*)"/y;
  const plain = /[^,\r\n]*/y;
  let at = 0;
  while (at < input.length) {
    const row = [];
    for (;;) {
      const isQuoted = input[at] === '"';
      const token = isQuoted ? quoted : plain;
      token.lastIndex = at;
      const result = token.exec(input);
      if (!result) throw new Error("CSV 的引號沒有正確結束。");
      row.push(isQuoted ? result[1].replaceAll('""', '"') : result[0]);
      at = token.lastIndex;
      if (input[at] === ",") {
        at++;
        continue;
      }
      if (input[at] === "\r") {
        at++;
        if (input[at] === "\n") at++;
      } else if (input[at] === "\n") {
        at++;
      } else if (at !== input.length) {
        throw new Error("CSV 欄位後需要逗號或換行。");
      }
      yield row;
      break;
    }
  }
}

function csvWithHeader(csv, columns) {
  const rows = csvRows(csv);
  const head = rows.next().value;
  if (!head || head.length !== columns.length || !head.every((value, i) => value === columns[i])) {
    throw new Error("CSV 表頭須為 " + columns.join(",") + "。");
  }
  return rows;
}

export function readRevisions(csv) {
  const rows = csvWithHeader(csv, revisionHeader);
  const history = new Map();
  let record = 1;
  for (const fields of rows) {
    record++;
    try {
      if (fields.length !== revisionHeader.length) throw new Error("需要 7 個欄位。");
      const [id, version, product, action, effective, recorded, cents] = fields;
      const change = identifier(id), rev = integer(version, 1n), sku = identifier(product), at = timestamp(recorded);
      const row = { change, rev, sku, action, when: at, effective: null, cents: null };
      if (action === "set") {
        row.effective = timestamp(effective);
        row.cents = integer(cents, 0n);
      } else if (action !== "withdraw" || effective || cents) {
        throw new Error("撤回須使用 withdraw，且生效時間與價格須留空。");
      }
      if (!history.has(change)) history.set(change, new Map());
      const versions = history.get(change);
      const previous = versions.get(rev);
      if (previous && ["sku", "action", "when", "effective", "cents"].some(key => previous[key] !== row[key])) {
        throw new Error("同一修訂版號含有不同的資料。");
      }
      versions.set(rev, row);
    } catch (error) {
      throw new Error("CSV 第 " + record + " 筆 · " + error.message);
    }
  }
  const bySku = new Map();
  for (const [change, versions] of history) {
    const rows = [...versions.values()].sort((a, b) => compare(a.rev, b.rev));
    const [first] = rows;
    if (first.rev !== 1n || first.action !== "set") throw new Error(change + " 須由第 1 版 set 開始。");
    for (let i = 1; i < rows.length; i++) {
      if (rows[i].rev !== rows[i - 1].rev + 1n || rows[i].sku !== first.sku || rows[i].when <= rows[i - 1].when) {
        throw new Error(change + " 須使用連續版號、同一 SKU 及遞增的登錄時間。");
      }
    }
    if (!bySku.has(first.sku)) bySku.set(first.sku, []);
    bySku.get(first.sku).push(rows);
  }
  return bySku;
}

function effectiveEvents(history, cutoff) {
  const events = new Map();
  for (const revisions of history) {
    const visible = revisions.findLast(row => row.when <= cutoff);
    if (!visible || visible.action !== "set") continue;
    if (!events.has(visible.effective)) events.set(visible.effective, []);
    events.get(visible.effective).push(visible);
  }
  return [...events].sort(([a], [b]) => compare(a, b)).map(([start, changes]) => [start, priceState(changes)]);
}

function priceState(changes) {
  const sources = changes.sort((a, b) => compareText(a.change, b.change)).map(row => ({
    change_id: row.change, revision: exactNumber(row.rev), unit_cents: exactNumber(row.cents),
    effective_at: utc(row.effective), recorded_at: utc(row.when),
  }));
  const unique = sources.length === 1;
  return { status: unique ? "priced" : "ambiguous", unit_cents: unique ? sources[0].unit_cents : null, sources };
}


function segments(history, { starts, stops, earlier, later }) {
  const paths = [effectiveEvents(history, earlier), effectiveEvents(history, later)];
  const points = [...new Set([starts, ...paths.flatMap(list => list.map(([time]) => time)
    .filter(time => time > starts && time < stops)), stops])].sort(compare);
  const positions = [0, 0];
  const states = [missing, missing];
  return points.slice(0, -1).map((start, i) => {
    paths.forEach((events, index) => {
      while (positions[index] < events.length && events[positions[index]][0] <= start) {
        states[index] = events[positions[index]++][1];
      }
    });
    return { start, stop: points[i + 1], before: states[0], after: states[1] };
  });
}

function kind(before, after) {
  if (before.status !== after.status) return "status_changed";
  if (before.unit_cents !== after.unit_cents) return "unit_price_changed";
  return JSON.stringify(before.sources) === JSON.stringify(after.sources) ? "unchanged" : "source_changed";
}

function timings(start, stop) {
  return { effective_from: utc(start), effective_until: utc(stop) };
}

function coverage(sku, ranges) {
  const before = { priced: 0n, missing: 0n, ambiguous: 0n };
  const after = { ...before };
  const issues = [];
  for (const segment of ranges) {
    const { start, stop, before: a, after: b } = segment;
    const span = stop - start;
    before[a.status] += span;
    after[b.status] += span;
    if (a.status === "priced" && b.status === "priced") continue;
    const change = a.status === "priced" ? "opened" : b.status === "priced" ? "resolved"
      : a.status === b.status ? "persisted" : "status_changed";
    issues.push({ ...timings(start, stop), duration_us: exactNumber(span), change, before: a, after: b });
  }
  const convert = values => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, exactNumber(value)]));
  return { sku, before_us: convert(before), after_us: convert(after), issues };
}

export function buildReport(csv, skus, input, mode = "coverage") {
  if (mode !== "coverage" && mode !== "schedule") throw new Error("請選擇查核模式。");
  if (!skus.length || new Set(skus).size !== skus.length) throw new Error("請輸入至少一個 SKU，且每個 SKU 只填一次。");
  if (mode === "schedule" && skus.length !== 1) throw new Error("價格比較請選擇一個 SKU。");
  skus.forEach(identifier);
  const starts = timestamp(input.effective_from), stops = timestamp(input.effective_until);
  const earlier = timestamp(input.from_cutoff), later = timestamp(input.cutoff);
  if (starts >= stops) throw new Error("生效起點須早於區間結束時間。");
  if (earlier > later) throw new Error("原截止日不得晚於新截止日。");
  const revisions = readRevisions(csv);
  const meta = { ...timings(starts, stops), from_cutoff: utc(earlier), cutoff: utc(later) };
  const get = sku => segments(revisions.get(sku) ?? [], { starts, stops, earlier, later });
  if (mode === "coverage") return { ...meta, sku_reports: [...skus].sort(compareText).map(sku => coverage(sku, get(sku))) };
  const [sku] = skus;
  return { sku, ...meta, segments: get(sku).map(({ start, stop, before, after }) => ({
    ...timings(start, stop), change: kind(before, after),
    unit_delta_cents: before.unit_cents !== null && after.unit_cents !== null
      ? exactNumber(BigInt(after.unit_cents) - BigInt(before.unit_cents)) : null,
    before, after,
  })) };
}


function readOrders(csv) {
  const orders = new Map();
  let record = 1;
  for (const fields of csvWithHeader(csv, orderHeader)) {
    record++;
    try {
      if (fields.length !== orderHeader.length) throw new Error("需要 4 個欄位。");
      const [id, sku, placed, quantity] = fields;
      const key = identifier(id);
      if (orders.has(key)) throw new Error("訂單編號重複 · " + key);
      orders.set(key, { order_id: key, sku: identifier(sku), placed: timestamp(placed), quantity: integer(quantity, 1n) });
    } catch (error) {
      throw new Error("訂單 CSV 第 " + record + " 筆 · " + error.message);
    }
  }
  return [...orders.values()].sort((a, b) => compareText(a.order_id, b.order_id));
}

function priceAt(events, placed) {
  let start = 0, end = events.length;
  while (start < end) {
    const middle = start + Math.floor((end - start) / 2);
    if (events[middle][0] <= placed) start = middle + 1;
    else end = middle;
  }
  return events[start - 1]?.[1] ?? missing;
}

function orderTotals(items) {
  const counts = Object.fromEntries(orderChanges.map(change => [change, 0]));
  let comparable = 0, increase = 0n, decrease = 0n;
  for (const item of items) {
    counts[item.change]++;
    if (item.delta_cents === null) continue;
    comparable++;
    const delta = BigInt(item.delta_cents);
    if (delta > 0n) increase += delta;
    else decrease -= delta;
  }
  return { cohort_orders: items.length, comparable_orders: comparable, excluded_orders: items.length - comparable,
    counts, net_delta_cents: comparable ? exactNumber(increase - decrease) : null,
    increase_cents: comparable ? exactNumber(increase) : null, decrease_cents: comparable ? exactNumber(decrease) : null };
}

export function buildOrderComparison(revisionCsv, orderCsv, input) {
  const earlier = timestamp(input.from_cutoff), later = timestamp(input.cutoff);
  if (earlier > later) throw new Error("原截止日不得晚於新截止日。");
  const orders = readOrders(orderCsv);
  if (orders.some(order => order.placed > later)) throw new Error("新截止日不得早於 CSV 中的下單時間。");
  const revisions = readRevisions(revisionCsv);
  const paths = new Map(), bySku = new Map(), cohort = [];

  for (const { order_id, sku, placed, quantity } of orders) {
    if (placed > earlier) continue;
    if (!paths.has(sku)) {
      const history = revisions.get(sku) ?? [];
      paths.set(sku, [effectiveEvents(history, earlier), effectiveEvents(history, later)]);
      bySku.set(sku, []);
    }
    const [before, after] = paths.get(sku).map(events => priceAt(events, placed));
    const delta = before.unit_cents === null || after.unit_cents === null
      ? null : (BigInt(after.unit_cents) - BigInt(before.unit_cents)) * quantity;
    const item = { order_id, sku, placed_at: utc(placed), quantity: exactNumber(quantity), before, after,
      change: kind(before, after), delta_cents: delta === null ? null : exactNumber(delta) };
    cohort.push(item);
    bySku.get(sku).push(item);
  }
  return { from_cutoff: utc(earlier), cutoff: utc(later), orders_after_from_cutoff: orders.length - cohort.length,
    ...orderTotals(cohort), by_sku: [...bySku.keys()].sort(compareText).map(sku => ({ sku, ...orderTotals(bySku.get(sku)) })),
    changes: cohort.filter(item => item.change !== "unchanged"),
    excluded_unchanged: cohort.filter(item => item.change === "unchanged" && item.delta_cents === null) };
}

export function explainPricePoint(csv, sku, input) {
  identifier(sku);
  const point = timestamp(input.effective_at);
  const before = timestamp(input.from_cutoff), after = timestamp(input.cutoff);
  if (before > after) throw new Error("原截止日不得晚於新截止日。");
  const revisions = readRevisions(csv).get(sku) ?? [];
  const knownChanges = revisions.filter(rows => rows[0].when <= after)
    .sort(([a], [b]) => compareText(a.change, b.change));

  function snapshot(cutoff) {
    const state = effectiveEvents(knownChanges, cutoff).findLast(([time]) => time <= point)?.[1] ?? missing;
    const chosen = new Set(state.sources.map(row => row.change_id));
    const decisions = knownChanges.map(rows => {
      const change_id = rows[0].change;
      const row = rows.findLast(entry => entry.when <= cutoff);
      if (!row) return { change_id, decision: "not_recorded", revision: null };
      const decision = row.action === "withdraw" ? "withdrawn" : row.effective > point ? "future_effective" :
        chosen.has(change_id) ? "candidate" : "earlier_effective";
      return { change_id, decision, revision: exactNumber(row.rev), action: row.action,
        effective_at: row.effective === null ? null : utc(row.effective), recorded_at: utc(row.when),
        unit_cents: row.cents === null ? null : exactNumber(row.cents) };
    });
    return { state, decisions };
  }
  return { sku, effective_at: utc(point), from_cutoff: utc(before), cutoff: utc(after),
    before: snapshot(before), after: snapshot(after) };
}

function pushTime(heap, value) {
  let index = heap.length;
  heap.push(value);
  while (index > 0) {
    const parent = (index - 1) >> 1;
    if (heap[parent] >= value) break;
    heap[index] = heap[parent];
    index = parent;
  }
  heap[index] = value;
}

function dropLatest(heap) {
  const last = heap.pop();
  if (!heap.length) return;
  let index = 0;
  while (index * 2 + 1 < heap.length) {
    let child = index * 2 + 1;
    if (child + 1 < heap.length && heap[child + 1] > heap[child]) child++;
    if (heap[child] <= last) break;
    heap[index] = heap[child];
    index = child;
  }
  heap[index] = last;
}

export function buildOrderHistory(csv, sku, input) {
  const order_id = identifier(input.order_id);
  identifier(sku);
  const quantity = exactNumber(integer(input.quantity, 1n));
  const placed = timestamp(input.placed_at);
  const cutoff = timestamp(input.cutoff);
  if (cutoff < placed) throw new Error("查核截止時間不得早於下單時間。");
  const includeAll = input.include_unchanged_revisions === true;
  const revisions = (readRevisions(csv).get(sku) ?? []).flat()
    .filter(row => row.when <= cutoff)
    .sort((a, b) => compare(a.when, b.when) || compareText(a.change, b.change));
  const visible = new Map();
  const buckets = new Map();
  const times = [];
  const history = [];
  let previous, index = 0;

  function apply(row) {
    const old = visible.get(row.change);
    if (old) {
      const bucket = buckets.get(old.effective);
      bucket.rows.delete(row.change);
      bucket.state = null;
      if (!bucket.rows.size) buckets.delete(old.effective);
      visible.delete(row.change);
    }
    if (row.action !== "set" || row.effective > placed) return;
    if (!buckets.has(row.effective)) {
      buckets.set(row.effective, { rows: new Map(), state: null });
      pushTime(times, row.effective);
    }
    const bucket = buckets.get(row.effective);
    bucket.rows.set(row.change, row);
    bucket.state = null;
    visible.set(row.change, row);
  }

  function capture(when, batch) {
    while (times.length && !buckets.has(times[0])) dropLatest(times);
    const bucket = buckets.get(times[0]);
    const state = bucket ? bucket.state ??= priceState([...bucket.rows.values()]) : missing;
    const change = previous ? (previous === state ? "unchanged" : kind(previous, state)) : "initial";
    if (change !== "unchanged" || includeAll) {
      history.push({ known_at: utc(when), recorded_revisions: batch, ...state, ...(includeAll ? { change } : {}) });
    }
    previous = state;
  }

  while (index < revisions.length && revisions[index].when <= placed) apply(revisions[index++]);
  capture(placed, []);
  while (index < revisions.length) {
    const when = revisions[index].when;
    const batch = [];
    while (index < revisions.length && revisions[index].when === when) {
      const row = revisions[index++];
      apply(row);
      batch.push({ change_id: row.change, revision: exactNumber(row.rev), action: row.action });
    }
    capture(when, batch);
  }
  return { order_id, sku, placed_at: utc(placed), quantity, cutoff: utc(cutoff), history };
}
