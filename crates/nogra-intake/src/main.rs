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

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct TextInferenceOrder {
    version: u8,
    service_id: String,
    order_id: String,
    network: String,
    asset: String,
    max_amount_atomic: String,
    delivery_window_secs: u32,
    model: String,
    prompt: String,
    max_output_tokens: u16,
}

#[derive(Serialize)]
#[serde(untagged)]
enum AdmissionRequest {
    Extraction(Order),
    TextInference(TextInferenceOrder),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InferencePilot {
    #[serde(rename = "policy")]
    _policy: String,
    model: String,
    max_prompt_bytes: usize,
    max_output_tokens: u16,
    min_delivery_window_secs: u32,
    max_delivery_window_secs: u32,
    estimated_seconds: u64,
    estimated_cost_atomic: String,
    quote_amount_atomic: String,
}

impl InferencePilot {
    fn allows(&self, order: &AdmissionRequest) -> bool {
        matches!(order, AdmissionRequest::TextInference(order)
            if order.model == self.model && order.prompt.len() <= self.max_prompt_bytes
                && order.max_output_tokens <= self.max_output_tokens
                && (self.min_delivery_window_secs..=self.max_delivery_window_secs).contains(&order.delivery_window_secs))
    }
}

enum AdmissionOutcome {
    Accepted(Value),
    Conflict,
    OutsidePilot,
}

fn valid_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

fn positive_tinybar(raw: &str) -> Option<u64> {
    let value = raw.parse::<i64>().ok()?;
    (value > 0 && value.to_string() == raw).then_some(value as u64)
}

fn validate_terms(
    order_id: &str,
    network: &str,
    asset: &str,
    max_amount_atomic: &str,
    delivery_window_secs: u32,
) -> Result<u64> {
    if !valid_id(order_id) {
        return Err("invalid order_id".into());
    }
    if network != "hedera:mainnet" || asset != "0.0.0" {
        return Err("expected native HBAR on hedera:mainnet".into());
    }
    let ceiling = positive_tinybar(max_amount_atomic)
        .ok_or("max_amount_atomic must be a positive canonical integer")?;
    if !(1..=86_400).contains(&delivery_window_secs) {
        return Err("delivery_window_secs must be between 1 and 86400".into());
    }
    Ok(ceiling)
}

impl Order {
    fn validate(&self) -> Result<u64> {
        if self.version != 1 {
            return Err("unsupported extraction version".into());
        }
        let ceiling = validate_terms(
            &self.order_id,
            &self.network,
            &self.asset,
            &self.max_amount_atomic,
            self.delivery_window_secs,
        )?;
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
        Ok(ceiling)
    }

    fn estimated_seconds(&self) -> u64 {
        // The one-slot worker makes a separate model request for each document.
        let input_bytes: usize = self
            .documents
            .iter()
            .map(|document| self.question.len() + document.text.len())
            .sum();
        2 * self.documents.len() as u64 + input_bytes.div_ceil(512) as u64
    }
}

impl TextInferenceOrder {
    fn validate(&self) -> Result<u64> {
        if self.version != 2 || self.service_id != "text-inference" {
            return Err("expected text-inference version 2".into());
        }
        let ceiling = validate_terms(
            &self.order_id,
            &self.network,
            &self.asset,
            &self.max_amount_atomic,
            self.delivery_window_secs,
        )?;
        if !valid_id(&self.model) || self.prompt.trim().is_empty() || self.prompt.len() > 8192 {
            return Err("invalid model alias or prompt".into());
        }
        if !(1..=256).contains(&self.max_output_tokens) {
            return Err("max_output_tokens must be between 1 and 256".into());
        }
        Ok(ceiling)
    }

    fn estimated_seconds(&self) -> u64 {
        // Provisional local estimate. Actual token usage comes from the inference worker.
        2 + self.prompt.len().div_ceil(512) as u64 + u64::from(self.max_output_tokens).div_ceil(32)
    }
}

impl AdmissionRequest {
    fn order_id(&self) -> &str {
        match self {
            Self::Extraction(order) => &order.order_id,
            Self::TextInference(order) => &order.order_id,
        }
    }

    fn snapshot(
        &self,
        ceiling: u64,
        now: u64,
        min_order_tinybar: u64,
        pilot: Option<&InferencePilot>,
    ) -> Result<Value> {
        let (window, local_seconds) = match self {
            Self::Extraction(order) => (order.delivery_window_secs, order.estimated_seconds()),
            Self::TextInference(order) => (order.delivery_window_secs, order.estimated_seconds()),
        };
        let order_id = self.order_id();
        let (seconds, cost, quote) = if let Some(policy) = pilot {
            (
                policy.estimated_seconds,
                positive_tinybar(&policy.estimated_cost_atomic).ok_or("invalid pilot cost")?,
                positive_tinybar(&policy.quote_amount_atomic).ok_or("invalid pilot price")?,
            )
        } else {
            let cost = local_seconds * 1000 + 500;
            (
                local_seconds,
                cost,
                (cost + cost.div_ceil(5)).max(min_order_tinybar),
            )
        };
        let (status, decision, reason) = if quote > ceiling {
            ("rejected", "denied", "over_budget")
        } else if seconds > u64::from(window) {
            ("rejected", "denied", "deadline_too_short")
        } else {
            ("quoted", "approved", "within_budget_and_deadline")
        };
        let mut snapshot = json!({
            "order_id": order_id, "mission_id": format!("mission-{order_id}"),
            "status": status, "guard": {"decision": decision, "reason": reason},
            "steps": [{"status": status, "at_unix_s": now}],
            "worker": null, "receipt": null,
            "quote": {"network": "hedera:mainnet", "asset": "0.0.0", "amount_atomic": quote.to_string(),
                      "estimated_cost_atomic": cost.to_string(), "estimated_seconds": seconds,
                      "deadline_unix_s": now + u64::from(window)}
        });
        if let Self::TextInference(order) = self {
            snapshot["version"] = json!(order.version);
            snapshot["service_id"] = json!(order.service_id);
            snapshot["model"] = json!(order.model);
            snapshot["max_output_tokens"] = json!(order.max_output_tokens);
        }
        Ok(snapshot)
    }
}

fn admit(
    db: &mut Connection,
    order: &AdmissionRequest,
    ceiling: u64,
    now: u64,
    reader_digest: Option<&str>,
    min_order_tinybar: u64,
    pilot: Option<&InferencePilot>,
) -> Result<AdmissionOutcome> {
    let request = serde_json::to_string(order)?;
    let order_id = order.order_id();
    db.busy_timeout(Duration::from_secs(5))?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS admissions (
        order_id TEXT PRIMARY KEY, request_json TEXT NOT NULL, snapshot_json TEXT NOT NULL
    )",
    )?;
    if reader_digest.is_some() {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS result_readers (
                order_id TEXT PRIMARY KEY NOT NULL REFERENCES admissions(order_id) ON DELETE CASCADE,
                token_digest TEXT UNIQUE NOT NULL
            );
            CREATE TRIGGER IF NOT EXISTS forget_replaced_result_reader AFTER INSERT ON admissions
            BEGIN DELETE FROM result_readers WHERE order_id=NEW.order_id; END;
            CREATE TRIGGER IF NOT EXISTS forget_changed_result_reader AFTER UPDATE ON admissions
            WHEN OLD.order_id != NEW.order_id OR OLD.request_json != NEW.request_json OR OLD.snapshot_json != NEW.snapshot_json
            BEGIN DELETE FROM result_readers WHERE order_id=OLD.order_id; END;",
        )?;
    }
    let existing: Option<(String, String)> = tx
        .query_row(
            "SELECT request_json, snapshot_json FROM admissions WHERE order_id = ?1",
            [order_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if let Some((original, snapshot)) = existing {
        if original != request {
            return Ok(AdmissionOutcome::Conflict);
        }
        let readers_exist: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='result_readers' AND type='table')",
            [], |row| row.get(0),
        )?;
        let stored: Option<String> = if readers_exist {
            tx.query_row(
                "SELECT token_digest FROM result_readers WHERE order_id=?1",
                [order_id],
                |row| row.get(0),
            )
            .optional()?
        } else {
            None
        };
        if stored.as_deref() != reader_digest {
            return Ok(AdmissionOutcome::Conflict);
        }
        return Ok(AdmissionOutcome::Accepted(serde_json::from_str(&snapshot)?));
    }
    if pilot.is_some_and(|policy| !policy.allows(order)) {
        return Ok(AdmissionOutcome::OutsidePilot);
    }
    if reader_digest.is_some() {
        // A restored queue may still contain delivery history for a missing admission.
        // Never attach a new buyer to that history, even on databases without FK enforcement.
        let deliveries_exist: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='deliveries' AND type='table')",
            [],
            |row| row.get(0),
        )?;
        if deliveries_exist {
            let used: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM deliveries WHERE order_id=?1)",
                [order_id],
                |row| row.get(0),
            )?;
            if used {
                return Ok(AdmissionOutcome::Conflict);
            }
        }
    }
    let snapshot = order.snapshot(ceiling, now, min_order_tinybar, pilot)?;
    tx.execute(
        "INSERT INTO admissions (order_id, request_json, snapshot_json) VALUES (?1, ?2, ?3)",
        params![order_id, request, serde_json::to_string(&snapshot)?],
    )?;
    if let Some(digest) = reader_digest {
        let inserted = tx.execute(
            "INSERT INTO result_readers(order_id,token_digest) VALUES (?1,?2)
             ON CONFLICT(token_digest) DO NOTHING",
            params![order_id, digest],
        )?;
        if inserted == 0 {
            return Ok(AdmissionOutcome::Conflict); // Roll back the admission if this key already belongs to an order.
        }
    }
    tx.commit()?;
    Ok(AdmissionOutcome::Accepted(snapshot))
}

fn read_order(input: impl Read, text_inference: bool) -> Result<(AdmissionRequest, u64)> {
    const MAX_REQUEST_BYTES: u64 = 256 * 1024;
    let mut bytes = Vec::new();
    input.take(MAX_REQUEST_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_REQUEST_BYTES {
        return Err("request exceeds 256 KiB".into());
    }
    if text_inference {
        let order: TextInferenceOrder = serde_json::from_slice(&bytes)?;
        let ceiling = order.validate()?;
        Ok((AdmissionRequest::TextInference(order), ceiling))
    } else {
        let order: Order = serde_json::from_slice(&bytes)?;
        let ceiling = order.validate()?;
        Ok((AdmissionRequest::Extraction(order), ceiling))
    }
}

fn run() -> Result<i32> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.len() == 1
        && (args[0] == "--validate-stdin" || args[0] == "--validate-text-inference-stdin")
    {
        return Ok(
            if read_order(
                std::io::stdin().lock(),
                args[0] == "--validate-text-inference-stdin",
            )
            .is_ok()
            {
                0
            } else {
                2
            },
        );
    }
    let (min_order_tinybar, args) = match args.as_slice() {
        [flag, amount, rest @ ..] if flag == "--min-order-tinybar" => {
            let value = amount
                .to_str()
                .and_then(positive_tinybar)
                .ok_or("--min-order-tinybar requires a canonical positive signed-64-bit integer")?;
            (value, rest)
        }
        args => (0, args),
    };
    let (pilot, args) = if let [flag, rest @ ..] = args {
        if flag == "--inference-pilot" {
            let policy = serde_json::from_str::<InferencePilot>(include_str!(
                "../../../contracts/text-inference-pilot.json"
            ))?;
            (Some(policy), rest)
        } else {
            (None, args)
        }
    } else {
        (None, args)
    };
    let text_inference = args.first().is_some_and(|arg| {
        arg == "--stdin-text-inference" || arg == "--stdin-text-inference-with-result"
    });
    let bound = args.first().is_some_and(|arg| {
        arg == "--stdin-with-result" || arg == "--stdin-text-inference-with-result"
    });
    if pilot.is_some() && (!text_inference || !bound || min_order_tinybar > 0) {
        return Err(
            "--inference-pilot requires bound v2 admission with the published price".into(),
        );
    }
    let reader_digest = if bound && args.len() == 3 {
        let digest = args[2].to_str().ok_or("invalid result reader digest")?;
        if digest.len() != 64
            || !digest
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        {
            return Err("invalid result reader digest".into());
        }
        Some(digest)
    } else if !bound && args.len() == 2 {
        None
    } else {
        return Err("usage: nogra-intake [--min-order-tinybar T] (DATABASE.sqlite3 ORDER.json | --stdin DATABASE.sqlite3 | --stdin-with-result DATABASE.sqlite3 SHA256 | --stdin-text-inference DATABASE.sqlite3 | --stdin-text-inference-with-result DATABASE.sqlite3 SHA256) or nogra-intake (--validate-stdin | --validate-text-inference-stdin)".into());
    };
    let stdin = bound || text_inference || args[0] == "--stdin";
    let (database, parsed) = if stdin {
        (
            &args[1],
            read_order(std::io::stdin().lock(), text_inference),
        )
    } else {
        (&args[0], read_order(File::open(&args[1])?, false))
    };
    let (order, ceiling) = match parsed {
        Ok(pair) => pair,
        Err(_) if stdin => return Ok(2),
        Err(error) => return Err(error),
    };
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
    match admit(
        &mut Connection::open(database)?,
        &order,
        ceiling,
        now,
        reader_digest,
        min_order_tinybar,
        pilot.as_ref(),
    )? {
        AdmissionOutcome::Accepted(snapshot) => {
            println!("{}", serde_json::to_string_pretty(&snapshot)?);
            Ok(0)
        }
        AdmissionOutcome::OutsidePilot => Ok(4),
        AdmissionOutcome::Conflict if stdin => Ok(3),
        AdmissionOutcome::Conflict => {
            Err("order_id conflict: existing request has different content".into())
        }
    }
}

fn main() {
    match run() {
        Ok(code) => std::process::exit(code),
        Err(error) => {
            eprintln!("nogra-intake: {error}");
            std::process::exit(1);
        }
    }
}
