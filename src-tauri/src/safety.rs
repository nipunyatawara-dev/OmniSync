use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};

pub type SafetyError = (u16, String);

fn home_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        env::var_os("USERPROFILE")
            .or_else(|| env::var_os("HOME"))
            .map(PathBuf::from)
    }
    #[cfg(not(target_os = "windows"))]
    {
        env::var_os("HOME").map(PathBuf::from)
    }
}

fn canonical_best_effort(path: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(path) {
        return canon;
    }
    let mut missing_tail = Vec::new();
    let mut cur = path.to_path_buf();
    while !cur.exists() {
        if let Some(name) = cur.file_name() {
            missing_tail.push(name.to_os_string());
            if let Some(parent) = cur.parent() {
                cur = parent.to_path_buf();
                continue;
            }
        }
        break;
    }
    let mut base = fs::canonicalize(&cur).unwrap_or(cur);
    for seg in missing_tail.into_iter().rev() {
        base.push(seg);
    }
    base
}

fn is_forbidden_system_root(path: &Path) -> bool {
    let normalized = path.to_string_lossy().replace('\\', "/");
    let lower = normalized.trim_end_matches('/').to_lowercase();

    if lower.is_empty() || lower == "/" {
        return true;
    }

    // Drive roots on Windows like "c:"
    if lower.len() == 2 && lower.ends_with(':') {
        return true;
    }

    let exact_forbidden = [
        "/system",
        "/library",
        "/usr",
        "/bin",
        "/sbin",
        "/etc",
        "/var",
        "/private/etc",
        "/private/var",
        "/dev",
        "/proc",
        "/sys",
        "/boot",
        "/root",
        "/applications",
        "c:/windows",
        "c:/program files",
        "c:/program files (x86)",
        "c:/programdata",
    ];

    if exact_forbidden.iter().any(|bad| lower == *bad) {
        return true;
    }

    // Reject direct children or subpaths inside core OS kernel/system trees
    let prefix_forbidden = [
        "/system/",
        "/usr/bin",
        "/usr/sbin",
        "/usr/lib",
        "/bin/",
        "/sbin/",
        "/etc/",
        "/private/etc/",
        "/dev/",
        "/proc/",
        "/sys/",
        "c:/windows/",
    ];

    prefix_forbidden.iter().any(|bad| lower.starts_with(bad))
}

/// Validates that a local clone destination is safe and empty/non-existent.
pub fn validate_clone_destination(raw_path: &str) -> Result<PathBuf, SafetyError> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err((400, "Local clone path cannot be empty.".to_string()));
    }
    if trimmed.contains('\0') {
        return Err((400, "Invalid null byte in clone path.".to_string()));
    }

    let p = PathBuf::from(trimmed);
    if !p.is_absolute() {
        return Err((400, "Clone destination must be an absolute path.".to_string()));
    }

    if p.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err((403, "Clone path cannot contain '..' segments.".to_string()));
    }

    let canon = canonical_best_effort(&p);
    if is_forbidden_system_root(&canon) {
        return Err((
            403,
            "Refusing to clone into a protected system directory.".to_string(),
        ));
    }

    if let Some(home) = home_dir() {
        let canon_home = canonical_best_effort(&home);
        if canon == canon_home {
            return Err((
                403,
                "Choose a project folder inside your home directory instead of the home root."
                    .to_string(),
            ));
        }
    }

    if canon.exists() {
        if !canon.is_dir() {
            return Err((
                400,
                "Clone destination already exists and is a file.".to_string(),
            ));
        }
        let mut entries = fs::read_dir(&canon).map_err(|e| (400, e.to_string()))?;
        if entries.next().is_some() {
            return Err((
                400,
                "Clone destination directory already exists and is not empty.".to_string(),
            ));
        }
    }

    Ok(canon)
}

/// Validates a workspace root path selected or stored for opening.
pub fn validate_workspace_root(raw_path: &str) -> Result<PathBuf, SafetyError> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err((400, "Workspace path is missing.".to_string()));
    }
    let p = PathBuf::from(trimmed);
    if !p.is_absolute() {
        return Err((400, "Workspace path must be absolute.".to_string()));
    }
    let canon = fs::canonicalize(&p)
        .map_err(|e| (404, format!("Workspace directory does not exist: {e}")))?;
    if !canon.is_dir() {
        return Err((400, "Workspace path is not a directory.".to_string()));
    }
    if is_forbidden_system_root(&canon) {
        return Err((
            403,
            "Cannot open a protected system directory as a workspace.".to_string(),
        ));
    }
    Ok(canon)
}

/// Resolves a relative file path safely inside `workspace_root`.
pub fn resolve_workspace_path(
    workspace_root: &Path,
    relative: &str,
) -> Result<PathBuf, SafetyError> {
    if relative.contains('\0') {
        return Err((400, "Invalid path character.".to_string()));
    }
    let rel_norm = relative.trim().replace('\\', "/");
    let rel_trimmed = rel_norm.trim_start_matches("./");
    if rel_trimmed.is_empty() {
        return Err((400, "Relative file path cannot be empty.".to_string()));
    }
    if rel_trimmed.starts_with('/') {
        return Err((403, "Absolute file paths are not allowed.".to_string()));
    }

    let rel_path = Path::new(rel_trimmed);
    for comp in rel_path.components() {
        match comp {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err((403, "Path traversal outside workspace is forbidden.".to_string()));
            }
        }
    }

    let canon_root = fs::canonicalize(workspace_root)
        .map_err(|e| (404, format!("Invalid workspace root: {e}")))?;
    let joined = canon_root.join(rel_path);
    let canon_target = canonical_best_effort(&joined);

    if !canon_target.starts_with(&canon_root) {
        return Err((
            403,
            "Resolved path escapes the active workspace boundary.".to_string(),
        ));
    }

    Ok(canon_target)
}

/// Resolves a relative directory path inside `workspace_root` (None or empty = root).
pub fn resolve_workspace_dir(
    workspace_root: &Path,
    relative: Option<&str>,
) -> Result<PathBuf, SafetyError> {
    let canon_root = fs::canonicalize(workspace_root)
        .map_err(|e| (404, format!("Invalid workspace root: {e}")))?;
    match relative.map(str::trim) {
        None | Some("") | Some(".") => Ok(canon_root),
        Some(rel) => resolve_workspace_path(&canon_root, rel),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal_in_workspace_file() {
        let tmp = env::temp_dir().join("omnisync_safety_test_ws");
        let _ = fs::create_dir_all(&tmp);
        assert!(resolve_workspace_path(&tmp, "../secret.txt").is_err());
        assert!(resolve_workspace_path(&tmp, "/etc/passwd").is_err());
        assert!(resolve_workspace_path(&tmp, "a/b/../../..").is_err());
        let ok = resolve_workspace_path(&tmp, "src/main.rs").unwrap();
        assert!(ok.ends_with("src/main.rs"));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn rejects_dangerous_clone_targets() {
        assert!(validate_clone_destination("").is_err());
        assert!(validate_clone_destination("relative/path").is_err());
        assert!(validate_clone_destination("/").is_err());
        assert!(validate_clone_destination("/etc/bad").is_err());
        assert!(validate_clone_destination("/tmp/../bad").is_err());
    }
}
