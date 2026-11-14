use std::env;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::OnceLock;

use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use rand::RngCore;
use scrypt::{scrypt, Params};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::safety::validate_workspace_root;
use crate::state::{http_status_error, http_status_error_with_code, now_iso_approx, AppState};

static HOSTNAME_CACHE: OnceLock<String> = OnceLock::new();

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UserProfile {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github_username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github_avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ide: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_opened_at: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProfilesStore {
    #[serde(default)]
    pub profiles: Vec<UserProfile>,
    #[serde(default)]
    pub active_profile_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GithubSessionRecord {
    #[serde(default)]
    pub token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

fn machine_hostname() -> &'static str {
    HOSTNAME_CACHE
        .get_or_init(|| {
            if let Ok(output) = Command::new("hostname").output() {
                if output.status.success() {
                    let s = String::from_utf8_lossy(&output.stdout).trim().to_string();
                    if !s.is_empty() {
                        return s;
                    }
                }
            }
            env::var("COMPUTERNAME")
                .or_else(|_| env::var("HOSTNAME"))
                .unwrap_or_else(|_| "localhost".to_string())
        })
        .as_str()
}

fn encryption_seed() -> String {
    let user = env::var("USER")
        .or_else(|_| env::var("USERNAME"))
        .unwrap_or_else(|_| "omnisync".to_string());
    let home = dirs::home_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let host = machine_hostname();
    format!("{user}-{home}-{host}")
}

fn ensure_salt_bytes(data_dir: &Path) -> Vec<u8> {
    let _ = fs::create_dir_all(data_dir);
    let salt_path = data_dir.join("encryption-salt.bin");
    if let Ok(existing) = fs::read(&salt_path) {
        if existing.len() >= 16 {
            return existing;
        }
    }
    let mut salt = vec![0u8; 32];
    rand::thread_rng().fill_bytes(&mut salt);
    let _ = fs::write(&salt_path, &salt);
    salt
}

fn derive_modern_key(data_dir: &Path) -> [u8; 32] {
    let seed = encryption_seed();
    let salt = ensure_salt_bytes(data_dir);
    let params = Params::new(14, 8, 1, 32).expect("valid scrypt params");
    let mut key = [0u8; 32];
    let _ = scrypt(seed.as_bytes(), &salt, &params, &mut key);
    key
}

fn derive_legacy_key() -> [u8; 32] {
    let seed = encryption_seed();
    let params = Params::new(14, 8, 1, 32).expect("valid scrypt params");
    let mut key = [0u8; 32];
    let _ = scrypt(seed.as_bytes(), b"omnisync-salt-123", &params, &mut key);
    key
}

pub fn encrypt_secret(data_dir: &Path, plain: &str) -> String {
    if plain.is_empty() {
        return String::new();
    }
    let key = derive_modern_key(data_dir);
    let cipher = Aes256Gcm::new_from_slice(&key).expect("256-bit key");
    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv);
    let nonce = Nonce::from_slice(&iv);
    let Ok(ct_with_tag) = cipher.encrypt(nonce, plain.as_bytes()) else {
        return String::new();
    };
    if ct_with_tag.len() < 16 {
        return String::new();
    }
    let split = ct_with_tag.len() - 16;
    let cipher_bytes = &ct_with_tag[..split];
    let tag_bytes = &ct_with_tag[split..];
    format!(
        "{}:{}:{}",
        hex::encode(iv),
        hex::encode(tag_bytes),
        hex::encode(cipher_bytes)
    )
}

pub fn decrypt_secret(data_dir: &Path, encrypted: &str) -> String {
    let trimmed = encrypted.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let parts: Vec<&str> = trimmed.split(':').collect();
    if parts.len() == 3 {
        let Ok(iv) = hex::decode(parts[0]) else {
            return String::new();
        };
        let Ok(tag) = hex::decode(parts[1]) else {
            return String::new();
        };
        let Ok(ct) = hex::decode(parts[2]) else {
            return String::new();
        };
        if iv.len() != 12 || tag.len() != 16 {
            return String::new();
        }
        let key = derive_modern_key(data_dir);
        let Ok(cipher) = Aes256Gcm::new_from_slice(&key) else {
            return String::new();
        };
        let mut combined = Vec::with_capacity(ct.len() + tag.len());
        combined.extend_from_slice(&ct);
        combined.extend_from_slice(&tag);
        let nonce = Nonce::from_slice(&iv);
        return cipher
            .decrypt(nonce, combined.as_slice())
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .unwrap_or_default();
    }

    if parts.len() == 2 {
        let Ok(iv) = hex::decode(parts[0]) else {
            return String::new();
        };
        let Ok(mut ct) = hex::decode(parts[1]) else {
            return String::new();
        };
        if iv.len() != 16 {
            return String::new();
        }
        let key = derive_legacy_key();
        let Ok(dec) = cbc::Decryptor::<aes::Aes256>::new_from_slices(&key, &iv) else {
            return String::new();
        };
        return dec
            .decrypt_padded_mut::<Pkcs7>(&mut ct)
            .ok()
            .and_then(|bytes| String::from_utf8(bytes.to_vec()).ok())
            .unwrap_or_default();
    }

    String::new()
}

pub fn hash_password(password: &str) -> String {
    let mut salt = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut salt);
    let salt_hex = hex::encode(salt);
    let params = Params::new(14, 8, 1, 64).expect("valid scrypt params");
    let mut out = [0u8; 64];
    let _ = scrypt(password.as_bytes(), salt_hex.as_bytes(), &params, &mut out);
    format!("scrypt${salt_hex}${}", hex::encode(out))
}

pub fn verify_password(password: &str, stored_hash: &str) -> bool {
    if stored_hash.starts_with("scrypt$") {
        let parts: Vec<&str> = stored_hash.split('$').collect();
        if parts.len() != 3 {
            return false;
        }
        let salt_hex = parts[1];
        let Ok(expected) = hex::decode(parts[2]) else {
            return false;
        };
        let Ok(params) = Params::new(14, 8, 1, expected.len().clamp(16, 128)) else {
            return false;
        };
        let mut derived = vec![0u8; expected.len()];
        if scrypt(password.as_bytes(), salt_hex.as_bytes(), &params, &mut derived).is_err() {
            return false;
        }
        return constant_time_eq(&derived, &expected);
    }

    constant_time_eq(password.as_bytes(), stored_hash.as_bytes())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn new_uuid_v4() -> String {
    let mut b = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{}-{}-{}-{}-{}",
        hex::encode(&b[0..4]),
        hex::encode(&b[4..6]),
        hex::encode(&b[6..8]),
        hex::encode(&b[8..10]),
        hex::encode(&b[10..16])
    )
}

pub fn read_profiles_store_raw(data_dir: &Path) -> ProfilesStore {
    let path = data_dir.join("profiles.json");
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(store) = serde_json::from_str::<ProfilesStore>(&raw) {
            return store;
        }
    }
    ProfilesStore::default()
}

pub fn write_profiles_store_raw(data_dir: &Path, store: &ProfilesStore) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    let path = data_dir.join("profiles.json");
    let tmp = data_dir.join("profiles.json.tmp");
    let json_text = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
    fs::write(&tmp, json_text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn read_github_session(data_dir: &Path) -> Option<(String, Option<String>, Option<String>)> {
    let path = data_dir.join("github-session.json");
    let raw = fs::read_to_string(path).ok()?;
    let rec = serde_json::from_str::<GithubSessionRecord>(&raw).ok()?;
    let dec = decrypt_secret(data_dir, &rec.token);
    if dec.trim().is_empty() {
        return None;
    }
    Some((dec, rec.username, rec.avatar_url))
}

pub fn save_github_session_record(
    data_dir: &Path,
    plain_token: &str,
    username: Option<String>,
    avatar_url: Option<String>,
) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    let enc = encrypt_secret(data_dir, plain_token.trim());
    let rec = GithubSessionRecord {
        token: enc,
        username,
        avatar_url,
        updated_at: Some(now_iso_approx()),
    };
    let path = data_dir.join("github-session.json");
    let tmp = data_dir.join("github-session.json.tmp");
    fs::write(&tmp, serde_json::to_string_pretty(&rec).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn clear_github_session_record(data_dir: &Path) {
    let path = data_dir.join("github-session.json");
    let _ = fs::remove_file(path);
}

pub fn resolve_effective_token(data_dir: &Path, profile_id: Option<&str>) -> Option<String> {
    let store = read_profiles_store_raw(data_dir);
    let target_id = profile_id
        .map(|s| s.to_string())
        .or(store.active_profile_id.clone());

    if let Some(pid) = target_id {
        if let Some(profile) = store.profiles.iter().find(|p| p.id == pid) {
            if let Some(enc) = &profile.git_token {
                let dec = decrypt_secret(data_dir, enc);
                if !dec.trim().is_empty() {
                    return Some(dec);
                }
            }
        }
    }

    if let Some((sess_tok, _, _)) = read_github_session(data_dir) {
        return Some(sess_tok);
    }

    for p in &store.profiles {
        if let Some(enc) = &p.git_token {
            let dec = decrypt_secret(data_dir, enc);
            if !dec.trim().is_empty() {
                return Some(dec);
            }
        }
    }

    None
}

pub fn sanitize_profile(data_dir: &Path, profile: &UserProfile) -> Value {
    let mut map = Map::new();
    map.insert("id".into(), json!(profile.id));
    map.insert("name".into(), json!(profile.name));
    map.insert(
        "hasPassword".into(),
        json!(profile
            .password
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)),
    );
    let has_git_token = profile
        .git_token
        .as_deref()
        .map(|enc| !decrypt_secret(data_dir, enc).trim().is_empty())
        .unwrap_or(false);
    map.insert("hasGitToken".into(), json!(has_git_token));

    if let Some(v) = &profile.github_username {
        map.insert("githubUsername".into(), json!(v));
    }
    if let Some(v) = &profile.github_avatar_url {
        map.insert("githubAvatarUrl".into(), json!(v));
    }
    if let Some(v) = &profile.workspace_path {
        map.insert("workspacePath".into(), json!(v));
    }
    if let Some(v) = &profile.run_command {
        map.insert("runCommand".into(), json!(v));
    }
    if let Some(v) = profile.port {
        map.insert("port".into(), json!(v));
    }
    if let Some(v) = &profile.ide {
        map.insert("ide".into(), json!(v));
    }
    if let Some(v) = &profile.created_at {
        map.insert("createdAt".into(), json!(v));
    }
    if let Some(v) = &profile.last_opened_at {
        map.insert("lastOpenedAt".into(), json!(v));
    }

    for (k, v) in &profile.extra {
        if k != "password" && k != "gitToken" && !map.contains_key(k) {
            map.insert(k.clone(), v.clone());
        }
    }

    Value::Object(map)
}

#[tauri::command]
pub fn profiles_list(state: tauri::State<'_, AppState>) -> Value {
    let _guard = state.store_lock.lock().ok();
    let store = read_profiles_store_raw(&state.data_dir);
    let sanitized: Vec<Value> = store
        .profiles
        .iter()
        .map(|p| sanitize_profile(&state.data_dir, p))
        .collect();

    let session = read_github_session(&state.data_dir);
    let active_has_tok = store
        .active_profile_id
        .as_deref()
        .and_then(|aid| store.profiles.iter().find(|p| p.id == aid))
        .and_then(|p| p.git_token.as_deref())
        .map(|enc| !decrypt_secret(&state.data_dir, enc).trim().is_empty())
        .unwrap_or(false);

    let github_connected = session.is_some() || active_has_tok;

    json!({
        "profiles": sanitized,
        "activeProfileId": store.active_profile_id,
        "githubConnected": github_connected,
    })
}

fn str_field(obj: &Map<String, Value>, key: &str) -> Option<String> {
    obj.get(key)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

fn target_profile_id(obj: &Map<String, Value>) -> Option<String> {
    str_field(obj, "id").or_else(|| str_field(obj, "profileId"))
}

#[tauri::command]
pub fn profiles_action(state: tauri::State<'_, AppState>, payload: Value) -> Value {
    let _guard = state.store_lock.lock().ok();
    let obj = match payload.as_object() {
        Some(m) => m,
        None => return http_status_error(400, "Invalid profile request payload."),
    };

    let action = obj.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let mut store = read_profiles_store_raw(&state.data_dir);

    match action {
        "create" => {
            let name = str_field(obj, "name").unwrap_or_default().trim().to_string();
            if name.is_empty() {
                return http_status_error(400, "Profile name is required.");
            }

            let workspace_raw = str_field(obj, "workspacePath").unwrap_or_default();
            let workspace_path = if workspace_raw.trim().is_empty() {
                None
            } else {
                match validate_workspace_root(&workspace_raw) {
                    Ok(canon) => Some(canon.to_string_lossy().into_owned()),
                    Err((status, msg)) => return http_status_error(status, msg),
                }
            };

            let password = str_field(obj, "password").and_then(|p| {
                let t = p.trim();
                if t.is_empty() {
                    None
                } else {
                    Some(hash_password(t))
                }
            });

            let session = read_github_session(&state.data_dir);
            let passed_token = str_field(obj, "gitToken").unwrap_or_default();
            let effective_plain_token = if !passed_token.trim().is_empty() {
                Some(passed_token.trim().to_string())
            } else {
                session.as_ref().map(|(tok, _, _)| tok.clone())
            };

            let git_token = effective_plain_token
                .as_deref()
                .map(|t| encrypt_secret(&state.data_dir, t));

            let github_username = str_field(obj, "githubUsername")
                .filter(|s| !s.trim().is_empty())
                .or_else(|| session.as_ref().and_then(|(_, u, _)| u.clone()));

            let github_avatar_url = str_field(obj, "githubAvatarUrl")
                .filter(|s| !s.trim().is_empty())
                .or_else(|| session.as_ref().and_then(|(_, _, a)| a.clone()));

            let port = obj.get("port").and_then(|v| v.as_u64()).map(|n| n as u16);
            let now = now_iso_approx();

            let profile = UserProfile {
                id: new_uuid_v4(),
                name,
                password,
                git_token,
                github_username,
                github_avatar_url,
                workspace_path,
                run_command: str_field(obj, "runCommand").filter(|s| !s.trim().is_empty()),
                port,
                ide: str_field(obj, "ide").filter(|s| !s.trim().is_empty()),
                created_at: Some(now.clone()),
                last_opened_at: Some(now),
                extra: Map::new(),
            };

            let id = profile.id.clone();
            let sanitized = sanitize_profile(&state.data_dir, &profile);
            store.profiles.push(profile);
            store.active_profile_id = Some(id.clone());

            if let Err(e) = write_profiles_store_raw(&state.data_dir, &store) {
                return http_status_error(500, e);
            }

            json!({
                "success": true,
                "profile": sanitized,
                "activeProfileId": store.active_profile_id,
            })
        }

        "select" => {
            let Some(pid) = target_profile_id(obj) else {
                return http_status_error(400, "Profile id is required.");
            };

            let Some(idx) = store.profiles.iter().position(|p| p.id == pid) else {
                return http_status_error(404, "Profile not found.");
            };

            if let Some(stored_pw) = store.profiles[idx].password.as_deref() {
                if !stored_pw.trim().is_empty() {
                    let candidate = str_field(obj, "password").unwrap_or_default();
                    if !verify_password(&candidate, stored_pw) {
                        return http_status_error(403, "Incorrect profile password.");
                    }
                }
            }

            store.profiles[idx].last_opened_at = Some(now_iso_approx());
            store.active_profile_id = Some(pid);
            let sanitized = sanitize_profile(&state.data_dir, &store.profiles[idx]);

            if let Err(e) = write_profiles_store_raw(&state.data_dir, &store) {
                return http_status_error(500, e);
            }

            json!({
                "success": true,
                "profile": sanitized,
                "activeProfileId": store.active_profile_id,
            })
        }

        "verify-password" => {
            let Some(pid) = target_profile_id(obj) else {
                return http_status_error(400, "Profile id is required.");
            };
            let Some(profile) = store.profiles.iter().find(|p| p.id == pid) else {
                return http_status_error(404, "Profile not found.");
            };
            let candidate = str_field(obj, "password").unwrap_or_default();
            let valid = match profile.password.as_deref() {
                Some(h) if !h.trim().is_empty() => verify_password(&candidate, h),
                _ => true,
            };
            if !valid {
                return http_status_error_with_code(
                    403,
                    "INVALID_PASSWORD",
                    "Incorrect profile password.",
                    Some(json!({ "valid": false })),
                );
            }
            json!({ "valid": true })
        }

        "update" => {
            let Some(pid) = target_profile_id(obj) else {
                return http_status_error(400, "Profile id is required.");
            };
            let Some(idx) = store.profiles.iter().position(|p| p.id == pid) else {
                return http_status_error(404, "Profile not found.");
            };

            let updates_obj = obj
                .get("updates")
                .and_then(|v| v.as_object())
                .unwrap_or(obj);

            if let Some(name) = updates_obj.get("name").and_then(|v| v.as_str()) {
                let t = name.trim();
                if !t.is_empty() {
                    store.profiles[idx].name = t.to_string();
                }
            }

            if let Some(ws) = updates_obj.get("workspacePath").and_then(|v| v.as_str()) {
                if ws.trim().is_empty() {
                    store.profiles[idx].workspace_path = None;
                } else {
                    match validate_workspace_root(ws) {
                        Ok(canon) => {
                            store.profiles[idx].workspace_path =
                                Some(canon.to_string_lossy().into_owned());
                        }
                        Err((status, msg)) => return http_status_error(status, msg),
                    }
                }
            }

            if let Some(rc) = updates_obj.get("runCommand").and_then(|v| v.as_str()) {
                store.profiles[idx].run_command = Some(rc.to_string());
            }

            if let Some(port_val) = updates_obj.get("port") {
                if port_val.is_null() {
                    store.profiles[idx].port = None;
                } else if let Some(p) = port_val.as_u64() {
                    store.profiles[idx].port = Some(p as u16);
                }
            }

            if let Some(ide) = updates_obj.get("ide").and_then(|v| v.as_str()) {
                store.profiles[idx].ide = Some(ide.to_string());
            }

            if updates_obj
                .get("clearPassword")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                store.profiles[idx].password = None;
            } else if let Some(pw) = updates_obj.get("password").and_then(|v| v.as_str()) {
                let t = pw.trim();
                if t.is_empty() {
                    store.profiles[idx].password = None;
                } else {
                    store.profiles[idx].password = Some(hash_password(t));
                }
            }

            if updates_obj
                .get("clearGitToken")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                store.profiles[idx].git_token = None;
            } else if let Some(tok) = updates_obj.get("gitToken").and_then(|v| v.as_str()) {
                let t = tok.trim();
                if t.is_empty() {
                    store.profiles[idx].git_token = None;
                } else {
                    store.profiles[idx].git_token = Some(encrypt_secret(&state.data_dir, t));
                }
            }

            if let Some(u) = updates_obj.get("githubUsername").and_then(|v| v.as_str()) {
                store.profiles[idx].github_username = Some(u.to_string());
            }
            if let Some(a) = updates_obj.get("githubAvatarUrl").and_then(|v| v.as_str()) {
                store.profiles[idx].github_avatar_url = Some(a.to_string());
            }

            let sanitized = sanitize_profile(&state.data_dir, &store.profiles[idx]);
            if let Err(e) = write_profiles_store_raw(&state.data_dir, &store) {
                return http_status_error(500, e);
            }

            json!({
                "success": true,
                "profile": sanitized,
                "activeProfileId": store.active_profile_id,
            })
        }

        "delete" => {
            let Some(pid) = target_profile_id(obj) else {
                return http_status_error(400, "Profile id is required.");
            };
            let before = store.profiles.len();
            store.profiles.retain(|p| p.id != pid);
            if store.profiles.len() == before {
                return http_status_error(404, "Profile not found.");
            }
            if store.active_profile_id.as_deref() == Some(&pid) {
                store.active_profile_id = store.profiles.first().map(|p| p.id.clone());
            }

            if let Err(e) = write_profiles_store_raw(&state.data_dir, &store) {
                return http_status_error(500, e);
            }

            let sanitized: Vec<Value> = store
                .profiles
                .iter()
                .map(|p| sanitize_profile(&state.data_dir, p))
                .collect();

            json!({
                "success": true,
                "profiles": sanitized,
                "activeProfileId": store.active_profile_id,
            })
        }

        _ => http_status_error(400, format!("Unsupported profile action: {action}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrypt_password_roundtrip() {
        let hashed = hash_password("hunter2-secret");
        assert!(hashed.starts_with("scrypt$"));
        assert!(verify_password("hunter2-secret", &hashed));
        assert!(!verify_password("wrong", &hashed));
    }

    #[test]
    fn aes_gcm_secret_roundtrip() {
        let tmp = env::temp_dir().join("omnisync_profiles_crypto_test");
        let _ = fs::create_dir_all(&tmp);
        let enc = encrypt_secret(&tmp, "ghp_example_token_12345");
        assert_eq!(enc.split(':').count(), 3);
        let dec = decrypt_secret(&tmp, &enc);
        assert_eq!(dec, "ghp_example_token_12345");
        let _ = fs::remove_dir_all(&tmp);
    }
}
