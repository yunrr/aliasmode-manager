use sha2::{Digest, Sha256};
use uuid::Uuid;

pub(super) fn node_identity(source_id: &str, name: &str) -> String {
    // Keep the Electron identity domain and JSON string encoding byte-for-byte.
    let encoded = serde_json::to_vec(&["aliasmode-node-v1", source_id, name])
        .expect("JSON serialization of strings cannot fail");
    let digest = Sha256::digest(encoded);
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes).to_string()
}
