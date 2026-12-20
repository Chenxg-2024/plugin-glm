//! 0.10.2 Rust scheduler core.
//!
//! preflight(): files are processed in parallel across worker threads; each file is read once,
//! hashed with SHA-256 and scanned with the KB regex rules (skipping binary files containing NUL).
//! plan_schedule(): Rust port of the scheduler tick selection/metrics (priority aging, starvation
//! guard, per-agent serial, queue metrics) using a compact JSON projection from JS.
#![forbid(unsafe_code)]

use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

fn default_max_bytes() -> u64 {
    20 * 1024 * 1024
}

#[derive(Deserialize)]
struct RuleIn {
    #[allow(dead_code)]
    id: Option<String>,
    pattern: String,
}

#[derive(Deserialize)]
struct PreflightIn {
    #[serde(default)]
    files: Vec<String>,
    #[serde(default)]
    rules: Vec<RuleIn>,
    #[serde(default = "default_max_bytes")]
    max_file_bytes: u64,
    threads: Option<usize>,
}

#[derive(Serialize, Clone)]
struct LineHit {
    line: usize,
}

#[derive(Serialize)]
struct FileOut {
    path: String,
    name: String,
    size: usize,
    sha256: String,
    matches: Vec<LineHit>,
    binary: bool,
}

fn js_abs(raw: &str) -> Result<PathBuf, String> {
    let p = Path::new(raw);
    let abs = std::path::absolute(p).map_err(|_| format!("文件不存在：{}", raw))?;
    let s = abs.to_string_lossy().to_string();
    let s = s.strip_prefix(r"\\?\").unwrap_or(&s).to_string();
    Ok(PathBuf::from(s))
}

fn canonical_path(abs: &Path) -> String {
    let canon = std::fs::canonicalize(abs).unwrap_or_else(|_| abs.to_path_buf());
    let s = canon.to_string_lossy().to_string();
    let s = s.strip_prefix(r"\\?\").unwrap_or(&s);
    let mut out = s.replace('\\', "/");
    if out.len() >= 2 && out.as_bytes()[0].is_ascii_uppercase() && out.as_bytes()[1] == b':' {
        let lower = (out.as_bytes()[0] as char).to_ascii_lowercase();
        out.replace_range(0..1, &lower.to_string());
    }
    out
}

fn hex(bytes: &[u8]) -> String {
    const TABLE: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(TABLE[(b >> 4) as usize] as char);
        out.push(TABLE[(b & 0x0f) as usize] as char);
    }
    out
}

fn scan_text(text: &str, rules: &[regex::Regex]) -> Vec<LineHit> {
    let mut found: Vec<usize> = Vec::new();
    for re in rules {
        let mut count = 0usize;
        for m in re.find_iter(text) {
            if count >= 5 {
                break;
            }
            let line = text.as_bytes()[..m.start()].iter().filter(|b| **b == b'\n').count() + 1;
            found.push(line);
            count += 1;
        }
    }
    found.sort_unstable();
    found.dedup();
    found.truncate(5);
    found.into_iter().map(|line| LineHit { line }).collect()
}

fn process_one(raw: &str, rules: &[regex::Regex], max_bytes: u64) -> Result<FileOut, String> {
    let abs = js_abs(raw)?;
    let display = raw.trim().to_string();
    let meta = std::fs::metadata(&abs).map_err(|_| format!("文件不存在：{}", display))?;
    if !meta.is_file() {
        return Err(format!("不是文件：{}", display));
    }
    if meta.len() > max_bytes {
        return Err(format!("单文件超过 20MB：{}", display));
    }
    let buf = std::fs::read(&abs).map_err(|_| format!("文件不存在：{}", display))?;
    let size = buf.len();
    let sha256 = {
        let digest = Sha256::digest(&buf);
        hex(&digest)
    };
    let name = abs
        .file_name()
        .map(|x| x.to_string_lossy().to_string())
        .unwrap_or_default();
    let path = canonical_path(&abs);
    let binary = buf.contains(&0);
    let matches = if binary || rules.is_empty() {
        Vec::new()
    } else {
        let text = String::from_utf8_lossy(&buf);
        scan_text(&text, rules)
    };
    Ok(FileOut {
        path,
        name,
        size,
        sha256,
        matches,
        binary,
    })
}

fn cached_rule(pattern: &str) -> Result<regex::Regex, String> {
    static CACHE: OnceLock<Mutex<std::collections::HashMap<String, regex::Regex>>> = OnceLock::new();
    let map = CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    if let Ok(guard) = map.lock() {
        if let Some(re) = guard.get(pattern) {
            return Ok(re.clone());
        }
    }
    let re = RegexBuilder::new(pattern)
        .case_insensitive(true)
        .build()
        .map_err(|e| format!("invalid-rule: {}", e))?;
    if let Ok(mut guard) = map.lock() {
        guard.insert(pattern.to_string(), re.clone());
    }
    Ok(re)
}

type Job = Box<dyn FnOnce() + Send + 'static>;

struct WorkerPool {
    tx: Mutex<std::sync::mpsc::Sender<Job>>,
    workers: usize,
}

fn pool_workers() -> usize {
    std::thread::available_parallelism()
        .map(|p| p.get())
        .unwrap_or(4)
        .clamp(2, 12)
}

fn worker_pool() -> &'static WorkerPool {
    static POOL: OnceLock<WorkerPool> = OnceLock::new();
    POOL.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<Job>();
        let rx = std::sync::Arc::new(Mutex::new(rx));
        let workers = pool_workers();
        for idx in 0..workers {
            let rx_ref = rx.clone();
            let _ = std::thread::Builder::new()
                .name(format!("glm-sched-worker-{}", idx))
                .spawn(move || loop {
                    let job = {
                        let guard = match rx_ref.lock() {
                            Ok(g) => g,
                            Err(_) => break,
                        };
                        guard.recv()
                    };
                    match job {
                        Ok(j) => j(),
                        Err(_) => break,
                    }
                });
        }
        WorkerPool { tx: Mutex::new(tx), workers }
    })
}

fn submit_job(job: Job) -> bool {
    let pool = worker_pool();
    match pool.tx.lock() {
        Ok(tx) => tx.send(job).is_ok(),
        Err(_) => false,
    }
}

pub fn preflight(input: &str) -> Result<String, String> {
    let parsed: PreflightIn = serde_json::from_str(input).map_err(|e| format!("invalid-input: {}", e))?;
    let mut rules = Vec::with_capacity(parsed.rules.len());
    for r in &parsed.rules {
        rules.push(cached_rule(&r.pattern)?);
    }
    let n = parsed.files.len();
    if n == 0 {
        return serde_json::to_string(&json!({ "files": [], "threads": 0, "rules": rules.len() }))
            .map_err(|e| e.to_string());
    }
    let pool = worker_pool();
    let active_threads = match parsed.threads {
        Some(1) => 1,
        Some(t) => t.clamp(1, n).min(pool.workers.max(1)),
        None => n.min(pool.workers.max(1)),
    };
    let max_bytes = parsed.max_file_bytes;
    let mut out: Vec<FileOut> = Vec::with_capacity(n);
    if n == 1 || parsed.threads == Some(1) {
        for raw in &parsed.files {
            out.push(process_one(raw, &rules, max_bytes)?);
        }
    } else {
        let (tx, rx) = std::sync::mpsc::channel::<(usize, Result<FileOut, String>)>();
        for (i, raw) in parsed.files.iter().enumerate() {
            let raw_owned = raw.clone();
            let rules_owned = rules.clone();
            let tx_owned = tx.clone();
            let sent = submit_job(Box::new(move || {
                let r = process_one(&raw_owned, &rules_owned, max_bytes);
                let _ = tx_owned.send((i, r));
            }));
            if !sent {
                return Err("内部错误：worker pool 不可用".to_string());
            }
        }
        drop(tx);
        let mut slots: Vec<Option<Result<FileOut, String>>> = (0..n).map(|_| None).collect();
        for _ in 0..n {
            match rx.recv() {
                Ok((i, r)) => slots[i] = Some(r),
                Err(_) => break,
            }
        }
        for (i, slot) in slots.into_iter().enumerate() {
            match slot {
                Some(Ok(f)) => out.push(f),
                Some(Err(e)) => return Err(e),
                None => return Err(format!("内部错误：文件未处理 index={}", i)),
            }
        }
    }
    serde_json::to_string(&json!({
        "files": out,
        "threads": active_threads,
        "rules": rules.len(),
    }))
    .map_err(|e| e.to_string())
}

// ------------------------- planSchedule -------------------------

#[derive(Deserialize)]
struct PlanIn {
    #[serde(default)]
    cache_key: Option<String>,
    #[serde(default)]
    rows: Option<Vec<Value>>,
    now: i64,
    priority_max: i64,
    priority_aging_sec: i64,
    starvation_guard_sec: i64,
    max_concurrent: i64,
    #[serde(default)]
    busy_agents: Vec<String>,
    #[serde(default)]
    skip_task_ids: Vec<String>,
}

fn norm_status(raw: &str) -> &'static str {
    let s = raw.trim().to_lowercase();
    if ["killed", "kill", "aborted", "abort", "cancelled"].contains(&s.as_str()) {
        return "canceled";
    }
    if ["abandon", "discarded", "discard", "dropped"].contains(&s.as_str()) {
        return "abandoned";
    }
    if ["complete", "completed", "success", "succeeded"].contains(&s.as_str()) {
        return "done";
    }
    if ["in_progress", "executing", "working"].contains(&s.as_str()) {
        return "running";
    }
    if ["pending", "waiting", "received"].contains(&s.as_str()) {
        return "queued";
    }
    if s == "retried" {
        return "queued";
    }
    if ["error", "errored"].contains(&s.as_str()) {
        return "failed";
    }
    if s == "block" {
        return "blocked";
    }
    match s.as_str() {
        "queued" => "queued",
        "running" => "running",
        "done" => "done",
        "failed" => "failed",
        "timeout" => "timeout",
        "blocked" => "blocked",
        "canceled" => "canceled",
        "abandoned" => "abandoned",
        _ => "queued",
    }
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn parse_digits(b: &[u8], start: usize, len: usize) -> Option<i64> {
    if start + len > b.len() {
        return None;
    }
    let mut v: i64 = 0;
    for i in 0..len {
        let c = b[start + i];
        if !c.is_ascii_digit() {
            return None;
        }
        v = v * 10 + (c - b'0') as i64;
    }
    Some(v)
}

// Parse ISO-8601 like `2026-12-19T20:11:52.123Z` (also tolerates +08:00 offsets).
fn parse_iso_ms(s: &str) -> i64 {
    let b = s.as_bytes();
    if b.len() < 19 {
        return 0;
    }
    let (y, mo, d) = match (parse_digits(b, 0, 4), parse_digits(b, 5, 2), parse_digits(b, 8, 2)) {
        (Some(y), Some(mo), Some(d)) => (y, mo, d),
        _ => return 0,
    };
    let (mut h, mi, se) = match (parse_digits(b, 11, 2), parse_digits(b, 14, 2), parse_digits(b, 17, 2)) {
        (Some(h), Some(mi), Some(s)) => (h, mi, s),
        _ => return 0,
    };
    let mut ms: i64 = 0;
    let mut pos = 19usize;
    if pos < b.len() && b[pos] == b'.' {
        pos += 1;
        let start = pos;
        while pos < b.len() && b[pos].is_ascii_digit() {
            pos += 1;
        }
        let frac = &s[start..pos];
        let digits: String = frac.chars().chain("000".chars()).take(3).collect();
        ms = digits.parse::<i64>().unwrap_or(0);
    }
    let mut offset_min: i64 = 0;
    if pos < b.len() {
        match b[pos] {
            b'Z' | b'z' => {}
            b'+' | b'-' => {
                let sign = if b[pos] == b'+' { 1 } else { -1 };
                let oh = parse_digits(b, pos + 1, 2).unwrap_or(0);
                let om = if pos + 4 <= b.len() && b[pos + 3] == b':' {
                    parse_digits(b, pos + 4, 2).unwrap_or(0)
                } else {
                    parse_digits(b, pos + 3, 2).unwrap_or(0)
                };
                offset_min = sign * (oh * 60 + om);
            }
            _ => {}
        }
    }
    h -= offset_min / 60;
    let rem_min = offset_min % 60;
    let days = days_from_civil(y, mo, d);
    let total_ms = days * 86_400_000 + h * 3_600_000 + (mi - rem_min) * 60_000 + se * 1000 + ms;
    total_ms
}

fn row_str<'a>(row: &'a Value, idx: usize) -> &'a str {
    row.get(idx).and_then(|v| v.as_str()).unwrap_or("")
}
fn row_i64(row: &Value, idx: usize) -> i64 {
    row.get(idx).and_then(|v| v.as_i64()).unwrap_or(0)
}

#[derive(Clone)]
struct Rec {
    id: String,
    agent: String,
    status: &'static str,
    phase: String,
    priority: i64,
    created_ms: i64,
    queued_ms: i64,
    eligible_ms: i64,
    updated_ms: i64,
    merged: bool,
}

fn base_priority(p: i64, max: i64) -> i64 {
    p.clamp(0, max)
}

fn schedulable_wait_sec(r: &Rec, now: i64) -> i64 {
    if r.status == "queued" {
        if r.phase == "awaiting-duplicate-decision" {
            return 0;
        }
        let q = if r.queued_ms > 0 { r.queued_ms } else { now };
        return ((now - q) / 1000).max(0);
    }
    if r.status == "running" && r.phase == "retrying" {
        let e = if r.eligible_ms > 0 { r.eligible_ms } else { now };
        return ((now - e) / 1000).max(0);
    }
    0
}

fn effective_priority(r: &Rec, now: i64, max: i64, aging_sec: i64) -> i64 {
    let base = base_priority(r.priority, max);
    let eligible = (r.status == "queued" && r.phase != "awaiting-duplicate-decision")
        || (r.status == "running" && r.phase == "retrying");
    if !eligible {
        return base;
    }
    let wait = schedulable_wait_sec(r, now);
    let aged = base + wait / aging_sec.max(1);
    aged.min(max)
}

static PLAN_CACHE: OnceLock<Mutex<Option<(String, Vec<Rec>)>>> = OnceLock::new();

fn plan_cache() -> &'static Mutex<Option<(String, Vec<Rec>)>> {
    PLAN_CACHE.get_or_init(|| Mutex::new(None))
}

fn parse_rows(rows: &[Value]) -> Vec<Rec> {
    let mut recs: Vec<Rec> = Vec::with_capacity(rows.len());
    for row in rows {
        if !row.is_array() {
            continue;
        }
        recs.push(Rec {
            id: row_str(row, 0).to_string(),
            agent: row_str(row, 1).to_string(),
            status: norm_status(row_str(row, 2)),
            phase: row_str(row, 3).to_string(),
            priority: row_i64(row, 4),
            created_ms: parse_iso_ms(row_str(row, 5)),
            queued_ms: parse_iso_ms(row_str(row, 6)),
            eligible_ms: parse_iso_ms(row_str(row, 7)),
            updated_ms: parse_iso_ms(row_str(row, 8)),
            merged: row_i64(row, 9) != 0,
        });
    }
    recs
}

pub fn plan_schedule(input: &str) -> Result<String, String> {
    let inp: PlanIn = serde_json::from_str(input).map_err(|e| format!("invalid-input: {}", e))?;
    let key = inp.cache_key.clone().unwrap_or_default();
    let recs_owned: Vec<Rec>;
    if let Some(rows) = &inp.rows {
        let recs = parse_rows(rows);
        if !key.is_empty() {
            if let Ok(mut guard) = plan_cache().lock() {
                *guard = Some((key.clone(), recs.clone()));
            }
        }
        recs_owned = recs;
    } else {
        let guard = plan_cache().lock().map_err(|_| "plan-cache-lock".to_string())?;
        match guard.as_ref() {
            Some((k, recs)) if !key.is_empty() && k == &key => recs_owned = recs.clone(),
            _ => return Err("plan-cache-miss".to_string()),
        }
    }
    let now = inp.now;
    let max = inp.priority_max.max(0);
    let aging = inp.priority_aging_sec.max(1);
    let starve = inp.starvation_guard_sec.max(1);
    let recs: &[Rec] = &recs_owned;

    // ---- queue metrics (equivalent to computeQueueMetrics) ----
    let mut queue_depth = 0i64;
    let mut oldest_queued_sec = 0i64;
    let mut active_tasks = 0i64;
    let mut retrying_tasks = 0i64;
    let mut blocked_tasks = 0i64;
    let mut retry_queued = 0i64;
    let mut aged_promoted_metric = 0i64;
    for r in recs {
        if r.status == "queued" {
            queue_depth += 1;
            if r.phase != "awaiting-duplicate-decision" {
                oldest_queued_sec = oldest_queued_sec.max(schedulable_wait_sec(r, now));
            }
            if effective_priority(r, now, max, aging) > base_priority(r.priority, max) {
                aged_promoted_metric += 1;
            }
        } else if r.status == "running" {
            if r.phase == "retrying" {
                retrying_tasks += 1;
                if r.eligible_ms == 0 || r.eligible_ms <= now {
                    retry_queued += 1;
                }
                if effective_priority(r, now, max, aging) > base_priority(r.priority, max) {
                    aged_promoted_metric += 1;
                }
            } else if r.phase != "recover-wait" && r.phase != "answer_stopped" {
                active_tasks += 1;
            }
        } else if r.status == "blocked" {
            blocked_tasks += 1;
        }
    }
    let metrics = json!({
        "queueDepth": queue_depth,
        "oldestQueuedSec": oldest_queued_sec,
        "activeTasks": active_tasks,
        "retryingTasks": retrying_tasks,
        "blockedTasks": blocked_tasks,
        "retryQueued": retry_queued,
        "agedPromoted": aged_promoted_metric,
    });

    // ---- selectNextTasks ----
    let mut busy: HashSet<String> = inp.busy_agents.iter().cloned().collect();
    let skip: HashSet<String> = inp.skip_task_ids.iter().cloned().collect();
    let mut active_slots = 0i64;
    for r in recs {
        if r.status == "running" && r.phase != "retrying" && r.phase != "recover-wait" && r.phase != "answer_stopped" {
            busy.insert(r.agent.clone());
            active_slots += 1;
        }
    }
    struct Row {
        idx: usize,
        eff: i64,
        forced: bool,
        aged: bool,
        created_ms: i64,
        task_id: String,
        agent_id: String,
        wait_sec: i64,
    }
    let mut sel_rows: Vec<Row> = Vec::new();
    let mut starvation_forced = 0i64;
    for (idx, r) in recs.iter().enumerate() {
        if r.merged || skip.contains(&r.id) {
            continue;
        }
        let eligible = if r.status == "queued" && r.phase != "awaiting-duplicate-decision" {
            true
        } else if r.status == "running" && r.phase == "retrying" {
            r.eligible_ms == 0 || r.eligible_ms <= now
        } else {
            false
        };
        if !eligible {
            continue;
        }
        let base = base_priority(r.priority, max);
        let mut eff = effective_priority(r, now, max, aging);
        let wait_sec = schedulable_wait_sec(r, now);
        let base_sched = (r.status == "queued" && r.phase != "awaiting-duplicate-decision")
            || (r.status == "running" && r.phase == "retrying");
        let mut forced = false;
        if base_sched && wait_sec >= starve {
            eff = max;
            forced = true;
            starvation_forced += 1;
        }
        let _ = base;
        sel_rows.push(Row {
            idx,
            eff,
            forced,
            aged: eff > base,
            created_ms: r.created_ms,
            task_id: r.id.clone(),
            agent_id: r.agent.clone(),
            wait_sec,
        });
    }
    sel_rows.sort_by(|a, b| {
        b.eff
            .cmp(&a.eff)
            .then(a.created_ms.cmp(&b.created_ms))
            .then(a.task_id.cmp(&b.task_id))
    });
    let aged_promoted = sel_rows.iter().filter(|r| r.aged).count() as i64;
    let configured_max = inp.max_concurrent.max(1);
    let limit = (configured_max - active_slots).max(0) as usize;
    let mut picked: Vec<&Row> = Vec::new();
    let mut taken: HashSet<String> = HashSet::new();
    for r in &sel_rows {
        if picked.len() >= limit {
            break;
        }
        if busy.contains(&r.agent_id) || taken.contains(&r.agent_id) {
            continue;
        }
        taken.insert(r.agent_id.clone());
        picked.push(r);
    }
    let eligible_json: Vec<Value> = sel_rows
        .iter()
        .map(|r| {
            json!({
                "taskId": r.task_id,
                "agentId": r.agent_id,
                "eff": r.eff,
                "forced": r.forced,
                "aged": r.aged,
                "waitSec": r.wait_sec,
                "createdAtMs": r.created_ms,
                "index": r.idx,
            })
        })
        .collect();
    let picked_json: Vec<Value> = picked
        .iter()
        .map(|r| {
            json!({
                "taskId": r.task_id,
                "agentId": r.agent_id,
                "eff": r.eff,
                "forced": r.forced,
                "aged": r.aged,
                "waitSec": r.wait_sec,
                "createdAtMs": r.created_ms,
                "index": r.idx,
            })
        })
        .collect();
    serde_json::to_string(&json!({
        "eligible": eligible_json,
        "picked": picked_json,
        "agedPromoted": aged_promoted,
        "starvationForced": starvation_forced,
        "metrics": metrics,
        "activeSlots": active_slots,
    }))
    .map_err(|e| e.to_string())
}
