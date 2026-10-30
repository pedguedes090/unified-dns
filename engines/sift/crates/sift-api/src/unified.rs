//! Stable integration contract. Served behind the existing control API auth.
//! Capabilities describe API availability, not resolver health or readiness.
pub const CAPABILITIES: &str = r#"{"contract_version":1,"engine":"sift","capabilities":["doh","filtering","rewrites","clients","dns-settings"]}"#;

#[cfg(test)]
mod tests {
    use super::CAPABILITIES;
    #[test]
    fn contract_is_versioned_and_does_not_claim_health() {
        assert!(CAPABILITIES.contains("\"contract_version\":1"));
        assert!(CAPABILITIES.contains("\"engine\":\"sift\""));
        assert!(!CAPABILITIES.contains("ready"));
        assert!(!CAPABILITIES.contains("password"));
    }
}
