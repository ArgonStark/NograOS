use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::error::Error;
use std::fs::File;
use std::io::Read;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Document {
    id: String,
    text: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Order {
    version: u8,
    order_id: String,
    network: String,
    asset: String,
    max_amount_atomic: String,
    delivery_window_secs: u32,
    question: String,
    documents: Vec<Document>,
}

fn valid_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

impl Order {
    fn validate(&self) -> Result<u64> {
        if self.version != 1 || !valid_id(&self.order_id) {
            return Err("unsupported version or invalid order_id".into());
        }
        if self.network != "hedera:mainnet" || self.asset != "0.0.0" {
            return Err("expected native HBAR on hedera:mainnet".into());
        }
        let ceiling: i64 = self.max_amount_atomic.parse()?;
        if ceiling <= 0 || ceiling.to_string() != self.max_amount_atomic {
            return Err("max_amount_atomic must be a positive canonical integer".into());
        }
        if !(1..=86_400).contains(&self.delivery_window_secs) {
            return Err("delivery_window_secs must be between 1 and 86400".into());
        }
        if self.question.trim().is_empty() || self.question.len() > 512 {
            return Err("question must contain text and fit in 512 bytes".into());
        }
        if !(1..=16).contains(&self.documents.len()) {
            return Err("expected 1 to 16 documents".into());
        }
        let mut ids = HashSet::new();
        let mut bytes = 0;
        for document in &self.documents {
            if !valid_id(&document.id) || !ids.insert(&document.id) {
                return Err("invalid or duplicate document ID".into());
            }
            if document.text.trim().is_empty() || document.text.len() > 8192 {
                return Err("document must contain text and fit in 8192 bytes".into());
            }
            bytes += document.text.len();
        }
        if bytes > 32_768 {
            return Err("document batch exceeds 32768 bytes".into());
        }
        Ok(ceiling as u64)
    }

    fn snapshot(&self, ceiling: u64, now: u64) -> Value {
        // The one-slot worker makes a separate model request for each document.
        let input_bytes: usize = self
            .documents
            .iter()
            .map(|document| self.question.len() + document.text.len())
            .sum();
        let seconds = 2 * self.documents.len() as u64 + input_bytes.div_ceil(512) as u64;
        let cost = seconds * 1000 + 500;
        let quote = cost + cost.div_ceil(5);
        let (status, decision, reason) = if quote > ceiling {
            ("rejected", "denied", "over_budget")
        } else if seconds > u64::from(self.delivery_window_secs) {
            ("rejected", "denied", "deadline_too_short")
        } else {
            ("quoted", "approved", "within_budget_and_deadline")
        };
        json!({
            "order_id": self.order_id, "mission_id": format!("mission-{}", self.order_id),
            "status": status, "guard": {"decision": decision, "reason": reason},
            "steps": [{"status": status, "at_unix_s": now}],
            "worker": null, "receipt": null,
            "quote": {"network": self.network, "asset": self.asset, "amount_atomic": quote.to_string(),
                      "estimated_cost_atomic": cost.to_string(), "estimated_seconds": seconds,
                      "deadline_unix_s": now + u64::from(self.delivery_window_secs)}
        })
    }
}

fn admit(db: &mut Connection, order: &Order, now: u64) -> Result<Value> {
    let ceiling = order.validate()?;
    let request = serde_json::to_string(order)?;
    db.busy_timeout(Duration::from_secs(5))?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS admissions (
        order_id TEXT PRIMARY KEY, request_json TEXT NOT NULL, snapshot_json TEXT NOT NULL
    )",
    )?;
    let existing: Option<(String, String)> = tx
        .query_row(
            "SELECT request_json, snapshot_json FROM admissions WHERE order_id = ?1",
            [&order.order_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if let Some((original, snapshot)) = existing {
        if original != request {
            return Err("order_id conflict: existing request has different content".into());
        }
        return Ok(serde_json::from_str(&snapshot)?);
    }
    let snapshot = order.snapshot(ceiling, now);
    tx.execute(
        "INSERT INTO admissions (order_id, request_json, snapshot_json) VALUES (?1, ?2, ?3)",
        params![order.order_id, request, serde_json::to_string(&snapshot)?],
    )?;
    tx.commit()?;
    Ok(snapshot)
}

fn run() -> Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.len() != 2 {
        return Err("usage: nogra-intake DATABASE.sqlite3 ORDER.json".into());
    }
    let mut bytes = Vec::new();
    const MAX_REQUEST_BYTES: u64 = 256 * 1024;
    File::open(&args[1])?
        .take(MAX_REQUEST_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_REQUEST_BYTES {
        return Err("request exceeds 256 KiB".into());
    }
    let order = serde_json::from_slice(&bytes)?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
    let snapshot = admit(&mut Connection::open(&args[0])?, &order, now)?;
    println!("{}", serde_json::to_string_pretty(&snapshot)?);
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("nogra-intake: {error}");
        std::process::exit(1);
    }
}
