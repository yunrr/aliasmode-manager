use aliasmode_manager::{
    compiler,
    model::{validate_state, Cancel, State},
    parser,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

#[derive(Deserialize)]
struct Case {
    name: String,
    input: Value,
    output: Value,
}

fn oracle(suite: &str) -> Vec<Case> {
    let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut child = Command::new("node")
        .arg("tests/rust/parity.cjs")
        .current_dir(repository)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("NODE_COMPILE_CACHE")
        .env_remove("NODE_V8_COVERAGE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap_or_else(|_| panic!("{suite}: could not start the Node parity oracle"));
    let sent = child
        .stdin
        .take()
        .expect("Node parity oracle has piped stdin")
        .write_all(format!("{suite}\n").as_bytes());
    let output = child
        .wait_with_output()
        .unwrap_or_else(|_| panic!("{suite}: could not read the Node parity oracle pipe"));
    assert!(
        output.status.success(),
        "{suite}: Node parity oracle failed ({})",
        output.status
    );
    assert!(sent.is_ok(), "{suite}: could not send oracle request");
    let cases: Vec<Case> = serde_json::from_slice(&output.stdout)
        .unwrap_or_else(|_| panic!("{suite}: Node parity oracle returned an invalid frame"));
    assert!(!cases.is_empty(), "{suite}: Node parity corpus is empty");
    cases
}

// Mapping keys and values can both contain credentials. Report only positions.
fn difference_at(actual: &Value, expected: &Value) -> String {
    match (actual, expected) {
        (Value::Array(actual), Value::Array(expected)) => {
            if actual.len() != expected.len() {
                return " (array length)".into();
            }
            for (index, (actual, expected)) in actual.iter().zip(expected).enumerate() {
                if actual != expected {
                    return format!("[{index}]{}", difference_at(actual, expected));
                }
            }
        }
        (Value::Object(actual), Value::Object(expected)) => {
            if actual.len() != expected.len() {
                return " (object field count)".into();
            }
            for (index, (key, expected)) in expected.iter().enumerate() {
                match actual.get(key) {
                    None => return format!(" (missing object field #{index})"),
                    Some(actual) if actual != expected => {
                        return format!(".field#{index}{}", difference_at(actual, expected));
                    }
                    Some(_) => {}
                }
            }
        }
        (Value::String(actual), Value::String(expected)) => {
            let offset = actual
                .bytes()
                .zip(expected.bytes())
                .take_while(|(left, right)| left == right)
                .count();
            return format!(" (string byte {offset})");
        }
        _ => {}
    }
    " (value or type)".into()
}

fn compare(name: &str, field: &str, actual: &Value, expected: &Value) {
    assert!(
        actual == expected,
        "{name}: {field} differs at ${}",
        difference_at(actual, expected)
    );
}

#[test]
fn states_match_typescript_oracle() {
    for case in oracle("states") {
        let name = &case.name;
        let state = State::deserialize(&case.input)
            .ok()
            .filter(|state| validate_state(state).is_ok());
        assert!(
            case.output["valid"].as_bool() == Some(state.is_some()),
            "{name}: state validity differs"
        );
        let Some(state) = state else { continue };
        let encoded = serde_json::to_value(&state)
            .unwrap_or_else(|_| panic!("{name}: could not serialize a validated state"));
        compare(name, "state round trip", &encoded, &case.input);
        compare(
            name,
            "state DTO",
            &compiler::dto(&state),
            &case.output["dto"],
        );

        let compiled = match compiler::compile(&state) {
            Ok(plan) => json!({"ok": true, "plan": {
                "config": plan.config,
                "ports": plan.ports,
                "fingerprint": plan.fingerprint,
            }}),
            Err(issue) => json!({"ok": false, "issue": issue}),
        };
        // The config remains a string so this checks every canonical byte as well as the plan.
        compare(name, "compiler result", &compiled, &case.output["compiled"]);
    }
}

#[test]
fn subscriptions_match_typescript_oracle() {
    for case in oracle("subscriptions") {
        let name = &case.name;
        let input = case
            .input
            .as_str()
            .unwrap_or_else(|| panic!("{name}: expected synthetic subscription text"));
        let parsed = match parser::parse(input, &Cancel::default()) {
            Ok(parser::Parsed { payload, providers }) => {
                let mut parsed = json!({"proxies": payload.proxies, "groups": payload.groups});
                if let Some(skipped_count) = payload.skipped_count {
                    parsed["skippedCount"] = json!(skipped_count);
                }
                if let Some(usage) = payload.usage {
                    parsed["usage"] = usage;
                }
                if !providers.is_empty() {
                    parsed["providerUrls"] = json!(providers);
                }
                json!({"ok": true, "parsed": parsed})
            }
            Err(fault) => {
                assert!(
                    fault.stage == "subscription" && !fault.retryable,
                    "{name}: unexpected parse fault metadata"
                );
                json!({"ok": false, "code": fault.code})
            }
        };
        compare(name, "subscription parse", &parsed, &case.output);
    }
}
