use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Barrier};
use std::thread;

static NEXT: AtomicU64 = AtomicU64::new(0);

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "nogra-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn set_request(&self, order: &Value) {
        fs::write(self.0.join("order.json"), order.to_string()).unwrap();
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn run(folder: &Path) -> Output {
    Command::new(env!("CARGO_BIN_EXE_nogra-intake"))
        .arg(folder.join("db.sqlite3"))
        .arg(folder.join("order.json"))
        .output()
        .unwrap()
}

fn read(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn example() -> Value {
    serde_json::from_str(include_str!("../../../contracts/examples/order.json")).unwrap()
}

fn inference_example() -> Value {
    serde_json::from_str(include_str!(
        "../../../contracts/examples/text-inference-order.json"
    ))
    .unwrap()
}

fn run_with_order(dir: &Fixture, flags: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_nogra-intake"))
        .args(flags)
        .current_dir(&dir.0)
        .stdin(fs::File::open(dir.0.join("order.json")).unwrap())
        .output()
        .unwrap()
}

#[test]
fn text_inference_is_local_and_replays_its_quote_without_cross_service_reuse() {
    let dir = Fixture::new();
    let mut order = inference_example();
    dir.set_request(&order);
    for flags in [
        vec!["--stdin", "db.sqlite3"],
        vec!["--stdin-with-result", "db.sqlite3", &"f".repeat(64)],
        vec!["--validate-stdin"],
    ] {
        assert_eq!(run_with_order(&dir, &flags).status.code(), Some(2));
    }
    assert!(run_with_order(&dir, &["--validate-text-inference-stdin"])
        .status
        .success());
    assert!(!dir.0.join("db.sqlite3").exists());
    let flags = ["--stdin-text-inference", "db.sqlite3"];
    let first = read(run_with_order(&dir, &flags));
    assert_eq!(first["status"], "quoted");
    for field in [
        "version",
        "service_id",
        "order_id",
        "model",
        "max_output_tokens",
    ] {
        assert_eq!(first[field], order[field]);
    }
    assert_eq!(first["quote"]["estimated_seconds"], 5);
    assert_eq!(first["quote"]["amount_atomic"], "6600");
    for field in ["prompt", "question", "documents", "rows", "usage"] {
        assert!(first.get(field).is_none());
    }
    assert_eq!(
        read(run_with_order(
            &dir,
            &["--min-order-tinybar", "8000", flags[0], flags[1]]
        )),
        first
    );
    let mut extraction = example();
    extraction["order_id"] = order["order_id"].clone();
    dir.set_request(&extraction);
    assert_eq!(
        run_with_order(&dir, &["--stdin", "db.sqlite3"])
            .status
            .code(),
        Some(3)
    );
    for (field, changed) in [
        ("prompt", json!("A different prompt")),
        ("model", json!("another-model")),
        ("max_output_tokens", json!(65)),
    ] {
        let before = std::mem::replace(&mut order[field], changed);
        dir.set_request(&order);
        assert_eq!(
            run_with_order(&dir, &flags).status.code(),
            Some(3),
            "{field}"
        );
        order[field] = before;
    }
}

#[test]
fn text_inference_uses_exact_limits_and_estimates_generation_headroom() {
    let dir = Fixture::new();
    for (id, cap, window, output, reason, price) in [
        ("over-budget", "6599", 5, 64, "over_budget", "6600"),
        ("too-short", "6600", 4, 64, "deadline_too_short", "6600"),
        ("fits", "6600", 5, 64, "within_budget_and_deadline", "6600"),
        ("more-tokens", "6600", 5, 65, "over_budget", "7800"),
    ] {
        let mut order = inference_example();
        order["order_id"] = json!(id);
        order["max_amount_atomic"] = json!(cap);
        order["delivery_window_secs"] = json!(window);
        order["max_output_tokens"] = json!(output);
        dir.set_request(&order);
        let snapshot = read(run_with_order(
            &dir,
            &["--stdin-text-inference", "db.sqlite3"],
        ));
        assert_eq!(snapshot["guard"]["reason"], reason);
        assert_eq!(snapshot["quote"]["amount_atomic"], price);
    }
}

#[test]
fn text_inference_rejects_mixed_and_invalid_requests_before_creating_database() {
    let dir = Fixture::new();
    let flags = ["--stdin-text-inference", "db.sqlite3"];
    for (field, bad) in [
        ("version", json!(1)),
        ("service_id", json!("evidence-extraction")),
        ("model", json!(" ")),
        ("prompt", json!("\n")),
        ("prompt", json!("é".repeat(4097))),
        ("max_output_tokens", json!(0)),
        ("max_output_tokens", json!(257)),
        ("max_output_tokens", json!("64")),
        ("max_amount_atomic", json!("0100")),
        ("delivery_window_secs", json!(0)),
        ("network", json!("hedera:testnet")),
        ("documents", json!([])),
        ("rows", json!([])),
        ("usage", json!({})),
    ] {
        let mut order = inference_example();
        order[field] = bad;
        dir.set_request(&order);
        assert_eq!(
            run_with_order(&dir, &flags).status.code(),
            Some(2),
            "{field}"
        );
    }
    for field in [
        "model",
        "prompt",
        "max_output_tokens",
        "max_amount_atomic",
        "delivery_window_secs",
        "service_id",
    ] {
        let mut order = inference_example();
        order.as_object_mut().unwrap().remove(field);
        dir.set_request(&order);
        assert_eq!(
            run_with_order(&dir, &flags).status.code(),
            Some(2),
            "{field}"
        );
    }
    let raw = inference_example()
        .to_string()
        .replacen('{', "{\"model\":\"duplicate\",", 1);
    fs::write(dir.0.join("order.json"), raw).unwrap();
    assert_eq!(run_with_order(&dir, &flags).status.code(), Some(2));
    assert!(!dir.0.join("db.sqlite3").exists());

    let mut order = inference_example();
    order["prompt"] = json!("é".repeat(4096));
    dir.set_request(&order);
    assert!(run_with_order(&dir, &["--validate-text-inference-stdin"])
        .status
        .success());
}

#[test]
fn service_profile_sample_is_accepted_for_a_demo_quote() {
    let profile_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../contracts/service-profile");
    let profile: Value =
        serde_json::from_slice(&fs::read(profile_dir.join("profile.json")).unwrap()).unwrap();
    assert_eq!(profile["status"], "demo");
    assert_eq!(profile["purchase_enabled"], false);
    let order_path = profile_dir.join(profile["sample_order"].as_str().unwrap());
    let order: Value = serde_json::from_slice(&fs::read(&order_path).unwrap()).unwrap();
    let dir = Fixture::new();
    fs::copy(order_path, dir.0.join("order.json")).unwrap();
    let admission = read(run(&dir.0));
    assert_eq!(admission["order_id"], order["order_id"]);
    assert_eq!(admission["status"], "quoted");
    assert_eq!(admission["receipt"], Value::Null);
}

#[test]
fn quote_survives_restart_and_a_conflicting_replay() {
    let dir = Fixture::new();
    let mut order = example();
    dir.set_request(&order);
    let first = read(run(&dir.0));
    assert_eq!(first["quote"]["amount_atomic"], "6600");
    assert_eq!(first["status"], "quoted");
    assert_eq!(first["receipt"], Value::Null);
    order["question"] = json!("Another question?");
    dir.set_request(&order);
    assert!(String::from_utf8_lossy(&run(&dir.0).stderr).contains("order_id conflict"));
    dir.set_request(&example());
    assert_eq!(read(run(&dir.0)), first);
}

#[test]
fn low_budget_and_short_deadline_are_recorded_denials() {
    let dir = Fixture::new();
    for (field, value, reason) in [
        ("max_amount_atomic", json!("4199"), "over_budget"),
        ("delivery_window_secs", json!(2), "deadline_too_short"),
    ] {
        let mut order = example();
        order["order_id"] = json!(reason);
        order[field] = value;
        dir.set_request(&order);
        let snapshot = read(run(&dir.0));
        assert_eq!(snapshot["guard"]["reason"], reason);
        assert_eq!(snapshot["status"], "rejected");
        assert_eq!(read(run(&dir.0)), snapshot);
    }
}

#[test]
fn malformed_requests_leave_order_id_available() {
    let dir = Fixture::new();
    for (field, invalid) in [
        ("max_amount_atomic", json!("01")),
        ("max_amount_atomic", json!("9223372036854775808")),
        ("network", json!("hedera:testnet")),
        (
            "documents",
            json!([{"id":"a","text":"one"},{"id":"a","text":"two"}]),
        ),
        ("documents", json!([{"id":"a","text":"é".repeat(4097)}])),
    ] {
        let mut order = example();
        order[field] = invalid;
        dir.set_request(&order);
        assert!(!run(&dir.0).status.success());
    }
    dir.set_request(&example());
    assert_eq!(read(run(&dir.0))["status"], "quoted");
}

#[test]
fn concurrent_retries_under_different_floors_create_one_record() {
    let dir = Fixture::new();
    dir.set_request(&example());
    let start = Arc::new(Barrier::new(6));
    let handles: Vec<_> = ["7001", "8000", "9000", "10000", "11000", "12000"]
        .into_iter()
        .map(|floor| {
            let folder = dir.0.clone();
            let start = start.clone();
            thread::spawn(move || {
                start.wait();
                read(with_floor(&folder, floor))
            })
        })
        .collect();
    let snapshots: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    assert!(snapshots.iter().all(|value| value == &snapshots[0]));
    let db = rusqlite::Connection::open(dir.0.join("db.sqlite3")).unwrap();
    let count: u32 = db
        .query_row("SELECT count(*) FROM admissions", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 1);
}

fn with_floor(folder: &Path, floor: &str) -> Output {
    Command::new(env!("CARGO_BIN_EXE_nogra-intake"))
        .args(["--min-order-tinybar", floor])
        .arg(folder.join("db.sqlite3"))
        .arg(folder.join("order.json"))
        .output()
        .unwrap()
}

#[test]
fn operator_floor_is_in_the_saved_quote_and_guard_checks_the_buyers_ceiling() {
    let dir = Fixture::new();
    for (id, floor, ceiling, amount, status) in [
        ("lower", "1", "6600", "6600", "quoted"),
        ("equal", "7001", "7001", "7001", "quoted"),
        ("too-high", "7001", "7000", "7001", "rejected"),
        (
            "max",
            "9223372036854775807",
            "9223372036854775807",
            "9223372036854775807",
            "quoted",
        ),
    ] {
        let mut order = example();
        order["order_id"] = json!(id);
        order["max_amount_atomic"] = json!(ceiling);
        dir.set_request(&order);
        let first = read(with_floor(&dir.0, floor));
        assert_eq!(first["quote"]["amount_atomic"], amount);
        assert_eq!(first["quote"]["estimated_cost_atomic"], "5500");
        assert_eq!(first["status"], status);
        if status == "rejected" {
            assert_eq!(first["guard"]["reason"], "over_budget");
        }
        assert_eq!(read(with_floor(&dir.0, "9223372036854775806")), first);
        assert_eq!(read(run(&dir.0)), first);
    }
    dir.set_request(&example());
    let before_floor = read(run(&dir.0));
    assert_eq!(read(with_floor(&dir.0, "99999")), before_floor);
}

#[test]
fn validate_only_accepts_a_well_formed_order_below_the_floor_without_persisting() {
    let dir = Fixture::new();
    let mut order = example();
    order["max_amount_atomic"] = json!("1");
    dir.set_request(&order);
    let output = Command::new(env!("CARGO_BIN_EXE_nogra-intake"))
        .arg("--validate-stdin")
        .current_dir(&dir.0)
        .stdin(std::fs::File::open(dir.0.join("order.json")).unwrap())
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(output.stdout.is_empty());
    assert!(!dir.0.join("db.sqlite3").exists());
    assert_eq!(
        read(with_floor(&dir.0, "7001"))["guard"]["reason"],
        "over_budget"
    );
}

#[test]
fn invalid_operator_floor_never_creates_a_database() {
    let dir = Fixture::new();
    dir.set_request(&example());
    for invalid in [
        "",
        "0",
        "01",
        "+1",
        "-1",
        "١",
        " 1",
        "1.5",
        "9223372036854775808",
    ] {
        let output = with_floor(&dir.0, invalid);
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        assert!(!dir.0.join("db.sqlite3").exists());
    }
}

#[test]
fn byte_pricing_and_exact_budget_boundary() {
    let dir = Fixture::new();
    for (chars, ceiling, seconds, expected_status) in [
        (255_usize, "4200", 3, "quoted"),
        (256, "4200", 4, "rejected"),
        (256, "5400", 4, "quoted"),
    ] {
        let mut order = example();
        order["order_id"] = json!(format!("boundary-{chars}-{ceiling}"));
        order["question"] = json!("Q?");
        order["documents"] = json!([{"id":"a","text":"é".repeat(chars)}]);
        order["max_amount_atomic"] = json!(ceiling);
        order["delivery_window_secs"] = json!(seconds);
        dir.set_request(&order);
        let snapshot = read(run(&dir.0));
        assert_eq!(snapshot["quote"]["estimated_seconds"], seconds);
        assert_eq!(snapshot["status"], expected_status);
    }
}

#[test]
fn batch_deadline_counts_each_model_call_and_repeated_question() {
    let dir = Fixture::new();
    let mut order = example();
    order["question"] = json!("Q".repeat(64));
    order["documents"] = json!((0..8)
        .map(|i| json!({"id": format!("doc-{i}"), "text": "x"}))
        .collect::<Vec<_>>());
    order["max_amount_atomic"] = json!("22200");
    for (window, status) in [(17, "rejected"), (18, "quoted")] {
        order["order_id"] = json!(format!("batch-{window}"));
        order["delivery_window_secs"] = json!(window);
        dir.set_request(&order);
        let snapshot = read(run(&dir.0));
        assert_eq!(snapshot["quote"]["estimated_seconds"], 18);
        assert_eq!(snapshot["quote"]["amount_atomic"], "22200");
        assert_eq!(snapshot["status"], status);
        if window == 17 {
            assert_eq!(snapshot["guard"]["reason"], "deadline_too_short");
        }
    }
}

#[test]
fn previously_saved_quote_keeps_its_original_price_and_deadline() {
    let dir = Fixture::new();
    dir.set_request(&example());
    let mut prior = read(run(&dir.0));
    prior["quote"]["estimated_seconds"] = json!(3);
    prior["quote"]["estimated_cost_atomic"] = json!("3500");
    prior["quote"]["amount_atomic"] = json!("4200");
    let db = rusqlite::Connection::open(dir.0.join("db.sqlite3")).unwrap();
    db.execute(
        "UPDATE admissions SET snapshot_json=?1 WHERE order_id='sample-001'",
        [prior.to_string()],
    )
    .unwrap();
    drop(db);
    assert_eq!(read(run(&dir.0)), prior);
}
