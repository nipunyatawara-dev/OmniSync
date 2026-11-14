use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use git2::{
    BranchType, DiffFormat, DiffOptions, Oid, Repository, RepositoryState, Sort, Status,
    StatusOptions,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::profiles::{read_profiles_store_raw, resolve_effective_token};
use crate::safety::resolve_workspace_path;
use crate::settings::read_global_settings;
use crate::shell_env;
use crate::state::{
    format_unix_iso8601, http_status_error, http_status_error_with_code, AppState,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    #[serde(rename = "type")]
    pub kind: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_number: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_line_number: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_line_number: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictBlock {
    pub id: String,
    pub start_line: usize,
    pub end_line: usize,
    pub ours_label: String,
    pub theirs_label: String,
    pub ours: String,
    pub theirs: String,
    pub original: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingFileEntry {
    pub path: String,
    pub status: String,
    pub staged: bool,
}

fn resolve_repo_path(data_dir: &Path, profile_id: Option<&str>) -> Result<PathBuf, (u16, String)> {
    let store = read_profiles_store_raw(data_dir);
    let target_id = profile_id
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string())
        .or(store.active_profile_id);

    let Some(pid) = target_id else {
        return Err((400, "No active profile selected.".to_string()));
    };
    let Some(profile) = store.profiles.into_iter().find(|p| p.id == pid) else {
        return Err((404, "Active profile not found.".to_string()));
    };
    let Some(ws) = profile.workspace_path else {
        return Err((400, "Active profile does not have a workspace folder.".to_string()));
    };
    let path = PathBuf::from(ws);
    if !path.is_dir() {
        return Err((404, "Workspace directory no longer exists on disk.".to_string()));
    }
    Ok(path)
}

fn map_merge_state(state: RepositoryState) -> &'static str {
    match state {
        RepositoryState::Merge => "merge",
        RepositoryState::Rebase
        | RepositoryState::RebaseInteractive
        | RepositoryState::RebaseMerge => "rebase",
        _ => "none",
    }
}

fn current_branch_name(repo: &Repository) -> String {
    match repo.head() {
        Ok(head) => head.shorthand().unwrap_or("HEAD").to_string(),
        Err(_) => {
            // Handle unborn HEAD by inspecting .git/HEAD symref target
            if let Ok(head_ref) = repo.find_reference("HEAD") {
                if let Some(target) = head_ref.symbolic_target() {
                    if let Some(short) = target.strip_prefix("refs/heads/") {
                        return short.to_string();
                    }
                }
            }
            "main".to_string()
        }
    }
}

fn compute_working_files(repo: &Repository) -> Result<Vec<WorkingFileEntry>, String> {
    let mut opts = StatusOptions::new();
    opts.include_untracked(true)
        .recurse_untracked_dirs(true)
        .renames_head_to_index(true)
        .renames_index_to_workdir(true);

    let statuses = repo.statuses(Some(&mut opts)).map_err(|e| e.message().to_string())?;
    let mut files = Vec::new();

    for entry in statuses.iter() {
        let Some(path) = entry.path().map(|s| s.to_string()) else {
            continue;
        };
        let st = entry.status();

        if st.contains(Status::CONFLICTED) {
            files.push(WorkingFileEntry {
                path,
                status: "conflicted".to_string(),
                staged: false,
            });
            continue;
        }

        if st.intersects(
            Status::INDEX_NEW
                | Status::INDEX_MODIFIED
                | Status::INDEX_DELETED
                | Status::INDEX_RENAMED
                | Status::INDEX_TYPECHANGE,
        ) {
            let status_str = if st.contains(Status::INDEX_NEW) {
                "added"
            } else if st.contains(Status::INDEX_DELETED) {
                "deleted"
            } else if st.contains(Status::INDEX_RENAMED) {
                "renamed"
            } else {
                "modified"
            };
            files.push(WorkingFileEntry {
                path: path.clone(),
                status: status_str.to_string(),
                staged: true,
            });
        }

        if st.intersects(
            Status::WT_NEW
                | Status::WT_MODIFIED
                | Status::WT_DELETED
                | Status::WT_RENAMED
                | Status::WT_TYPECHANGE,
        ) {
            let status_str = if st.contains(Status::WT_NEW) {
                "untracked"
            } else if st.contains(Status::WT_DELETED) {
                "deleted"
            } else if st.contains(Status::WT_RENAMED) {
                "renamed"
            } else {
                "modified"
            };
            files.push(WorkingFileEntry {
                path,
                status: status_str.to_string(),
                staged: false,
            });
        }
    }

    Ok(files)
}

fn collect_diff_lines(diff: &git2::Diff<'_>) -> Result<Vec<DiffLine>, String> {
    let mut lines = Vec::new();
    let mut saw_binary = false;

    diff.print(DiffFormat::Patch, |_delta, hunk_opt, line| {
        let origin = line.origin();
        let text = String::from_utf8_lossy(line.content())
            .trim_end_matches(&['\r', '\n'][..])
            .to_string();

        match origin {
            'H' => {
                lines.push(DiffLine {
                    kind: "hunk".to_string(),
                    content: text,
                    line_number: hunk_opt.as_ref().map(|h| h.new_start()),
                    old_line_number: hunk_opt.as_ref().map(|h| h.old_start()),
                    new_line_number: hunk_opt.as_ref().map(|h| h.new_start()),
                });
            }
            '+' => {
                let new_no = line.new_lineno();
                lines.push(DiffLine {
                    kind: "added".to_string(),
                    content: text,
                    line_number: new_no,
                    old_line_number: None,
                    new_line_number: new_no,
                });
            }
            '-' => {
                let old_no = line.old_lineno();
                lines.push(DiffLine {
                    kind: "removed".to_string(),
                    content: text,
                    line_number: old_no,
                    old_line_number: old_no,
                    new_line_number: None,
                });
            }
            ' ' => {
                let old_no = line.old_lineno();
                let new_no = line.new_lineno();
                lines.push(DiffLine {
                    kind: "normal".to_string(),
                    content: text,
                    line_number: new_no.or(old_no),
                    old_line_number: old_no,
                    new_line_number: new_no,
                });
            }
            'B' if !saw_binary => {
                saw_binary = true;
                lines.push(DiffLine {
                    kind: "normal".to_string(),
                    content: "[Binary file differs]".to_string(),
                    line_number: None,
                    old_line_number: None,
                    new_line_number: None,
                });
            }
            _ => {}
        }
        true
    })
    .map_err(|e| e.message().to_string())?;

    Ok(lines)
}

fn head_tree_opt<'repo>(repo: &'repo Repository) -> Option<git2::Tree<'repo>> {
    repo.head()
        .ok()
        .and_then(|h| h.peel_to_commit().ok())
        .and_then(|c| c.tree().ok())
}

pub fn get_working_diff_lines(
    repo: &Repository,
    file: Option<&str>,
    scope: &str,
) -> Result<Vec<DiffLine>, String> {
    let mut opts = DiffOptions::new();
    opts.context_lines(3)
        .include_untracked(true)
        .recurse_untracked_dirs(true)
        .show_untracked_content(true);

    if let Some(f) = file.filter(|s| !s.trim().is_empty()) {
        opts.pathspec(f);
    }

    let head_tree = head_tree_opt(repo);
    let diff = match scope {
        "staged" => repo
            .diff_tree_to_index(head_tree.as_ref(), None, Some(&mut opts))
            .map_err(|e| e.message().to_string())?,
        "unstaged" => repo
            .diff_index_to_workdir(None, Some(&mut opts))
            .map_err(|e| e.message().to_string())?,
        _ => repo
            .diff_tree_to_workdir_with_index(head_tree.as_ref(), Some(&mut opts))
            .map_err(|e| e.message().to_string())?,
    };

    collect_diff_lines(&diff)
}

pub fn get_commit_diff_lines(
    repo: &Repository,
    commit_hash: &str,
    file: Option<&str>,
) -> Result<Vec<DiffLine>, String> {
    let oid = Oid::from_str(commit_hash.trim())
        .or_else(|_| repo.revparse_single(commit_hash.trim()).map(|o| o.id()))
        .map_err(|e| e.message().to_string())?;
    let commit = repo.find_commit(oid).map_err(|e| e.message().to_string())?;
    let tree = commit.tree().map_err(|e| e.message().to_string())?;
    let parent_tree = commit.parent(0).ok().and_then(|p| p.tree().ok());

    let mut opts = DiffOptions::new();
    opts.context_lines(3);
    if let Some(f) = file.filter(|s| !s.trim().is_empty()) {
        opts.pathspec(f);
    }

    let diff = repo
        .diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), Some(&mut opts))
        .map_err(|e| e.message().to_string())?;
    collect_diff_lines(&diff)
}

pub fn get_commit_changed_files(repo: &Repository, commit_hash: &str) -> Result<Vec<Value>, String> {
    let oid = Oid::from_str(commit_hash.trim())
        .or_else(|_| repo.revparse_single(commit_hash.trim()).map(|o| o.id()))
        .map_err(|e| e.message().to_string())?;
    let commit = repo.find_commit(oid).map_err(|e| e.message().to_string())?;
    let tree = commit.tree().map_err(|e| e.message().to_string())?;
    let parent_tree = commit.parent(0).ok().and_then(|p| p.tree().ok());

    let diff = repo
        .diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), None)
        .map_err(|e| e.message().to_string())?;

    let mut files = Vec::new();
    for delta in diff.deltas() {
        let path = delta
            .new_file()
            .path()
            .or_else(|| delta.old_file().path())
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        if path.is_empty() {
            continue;
        }
        let status = match delta.status() {
            git2::Delta::Added => "A",
            git2::Delta::Deleted => "D",
            git2::Delta::Renamed => "R",
            git2::Delta::Copied => "C",
            _ => "M",
        };
        files.push(json!({ "path": path, "status": status }));
    }
    Ok(files)
}

pub fn parse_conflict_file_content(content: &str) -> (bool, Vec<ConflictBlock>, Vec<String>) {
    let source_lines: Vec<&str> = content.split('\n').collect();
    let mut blocks = Vec::new();
    let mut raw_lines = Vec::new();

    let mut idx = 0usize;
    let mut conflict_num = 0usize;
    while idx < source_lines.len() {
        let line = source_lines[idx];
        if line.starts_with("<<<<<<<") {
            let start_idx = idx;
            let ours_label = line.trim_start_matches('<').trim().to_string();
            let mut ours_lines = Vec::new();
            let mut theirs_lines = Vec::new();
            let mut orig_lines = vec![line.to_string()];

            idx += 1;
            let mut in_theirs = false;
            let mut in_base = false;
            let mut theirs_label = String::new();
            let mut closed = false;

            while idx < source_lines.len() {
                let inner = source_lines[idx];
                orig_lines.push(inner.to_string());
                if inner.starts_with("|||||||") {
                    in_base = true;
                } else if inner.starts_with("=======") {
                    in_base = false;
                    in_theirs = true;
                } else if inner.starts_with(">>>>>>>") {
                    theirs_label = inner.trim_start_matches('>').trim().to_string();
                    closed = true;
                    idx += 1;
                    break;
                } else if in_theirs {
                    theirs_lines.push(inner.to_string());
                } else if !in_base {
                    ours_lines.push(inner.to_string());
                }
                idx += 1;
            }

            if closed {
                let id = format!("conflict-{conflict_num}");
                conflict_num += 1;
                raw_lines.push(format!("##CONFLICT_BLOCK:{id}##"));
                blocks.push(ConflictBlock {
                    id,
                    start_line: start_idx + 1,
                    end_line: idx,
                    ours_label: if ours_label.is_empty() {
                        "Current (Ours)".to_string()
                    } else {
                        ours_label
                    },
                    theirs_label: if theirs_label.is_empty() {
                        "Incoming (Theirs)".to_string()
                    } else {
                        theirs_label
                    },
                    ours: ours_lines.join("\n"),
                    theirs: theirs_lines.join("\n"),
                    original: orig_lines.join("\n"),
                });
            } else {
                for unclosed in orig_lines {
                    raw_lines.push(unclosed);
                }
            }
        } else {
            raw_lines.push(line.to_string());
            idx += 1;
        }
    }

    (!blocks.is_empty(), blocks, raw_lines)
}

fn list_repo_branches(repo: &Repository) -> (Vec<String>, String) {
    let current = current_branch_name(repo);
    let mut local_branches = Vec::new();
    let mut remote_branches = Vec::new();

    if let Ok(branches) = repo.branches(Some(BranchType::Local)) {
        for b in branches.flatten() {
            if let Ok(Some(name)) = b.0.name() {
                local_branches.push(name.to_string());
            }
        }
    }
    if let Ok(branches) = repo.branches(Some(BranchType::Remote)) {
        for b in branches.flatten() {
            if let Ok(Some(name)) = b.0.name() {
                if !name.ends_with("/HEAD") {
                    remote_branches.push(name.to_string());
                }
            }
        }
    }

    local_branches.sort();
    remote_branches.sort();

    let mut ordered = Vec::new();
    if !current.is_empty() && current != "HEAD" {
        ordered.push(current.clone());
    }
    for b in local_branches {
        if !ordered.contains(&b) {
            ordered.push(b);
        }
    }
    for rb in remote_branches {
        if !ordered.contains(&rb) {
            let short_candidate = rb.strip_prefix("origin/").unwrap_or(&rb);
            if !ordered.iter().any(|existing| existing == short_candidate) {
                ordered.push(rb);
            }
        }
    }

    (ordered, current)
}

fn noreply_avatar_url(email: &str) -> Option<String> {
    let lower = email.trim().to_lowercase();
    if let Some(local) = lower.strip_suffix("@users.noreply.github.com") {
        let user = local.split('+').next_back().unwrap_or(local).trim();
        if !user.is_empty() {
            return Some(format!("https://github.com/{user}.png?size=64"));
        }
    }
    None
}

fn query_all_commits(repo: &Repository, filter_branches: Option<&str>) -> Value {
    let requested: Vec<String> = filter_branches
        .map(|s| {
            s.split(',')
                .map(|part| part.trim().to_string())
                .filter(|p| !p.is_empty())
                .collect()
        })
        .unwrap_or_default();

    let mut branch_tips: Vec<(String, Oid)> = Vec::new();
    let mut ref_labels_on_oid: HashMap<Oid, Vec<String>> = HashMap::new();

    if let Ok(branches) = repo.branches(None) {
        for (branch, btype) in branches.flatten() {
            let Ok(Some(name)) = branch.name() else {
                continue;
            };
            if name.ends_with("/HEAD") {
                continue;
            }
            if !requested.is_empty() && !requested.iter().any(|r| r == name) {
                continue;
            }
            if let Some(oid) = branch.get().target() {
                ref_labels_on_oid
                    .entry(oid)
                    .or_default()
                    .push(name.to_string());
                if btype == BranchType::Local || !requested.is_empty() || !name.contains('/') {
                    branch_tips.push((name.to_string(), oid));
                }
            }
        }
    }

    let head_oid = repo.head().ok().and_then(|h| h.target());
    if let Some(h_oid) = head_oid {
        if branch_tips.is_empty() {
            branch_tips.push(("HEAD".to_string(), h_oid));
        }
    }

    // Build fast in-memory ancestor reachability per branch (capped at 400 commits per branch)
    let mut commit_branches: HashMap<Oid, Vec<String>> = HashMap::new();
    for (bname, tip_oid) in &branch_tips {
        if let Ok(mut bwalk) = repo.revwalk() {
            let _ = bwalk.push(*tip_oid);
            let _ = bwalk.set_sorting(Sort::TIME);
            for oid in bwalk.flatten().take(350) {
                let list = commit_branches.entry(oid).or_default();
                if !list.contains(bname) {
                    list.push(bname.clone());
                }
            }
        }
    }

    let mut walk = match repo.revwalk() {
        Ok(w) => w,
        Err(_) => return json!({ "commits": [], "avatars": {} }),
    };
    let _ = walk.set_sorting(Sort::TIME | Sort::TOPOLOGICAL);

    if requested.is_empty() {
        let _ = walk.push_head();
    }
    for (_, tip) in &branch_tips {
        let _ = walk.push(*tip);
    }

    let mut commits = Vec::new();
    let mut avatars: HashMap<String, String> = HashMap::new();
    let mut seen = HashSet::new();

    for oid in walk.flatten().take(180) {
        if !seen.insert(oid) {
            continue;
        }
        let Ok(commit) = repo.find_commit(oid) else {
            continue;
        };
        let hash = oid.to_string();
        let short_hash: String = hash.chars().take(7).collect();
        let author = commit.author().name().unwrap_or("Unknown").to_string();
        let email = commit.author().email().unwrap_or("").to_string();
        let secs = commit.time().seconds().max(0) as u64;
        let iso_date = format_unix_iso8601(secs);
        let date_day: String = iso_date.chars().take(10).collect();
        let subject = commit.summary().unwrap_or("").to_string();
        let parents: Vec<String> = commit.parent_ids().map(|p| p.to_string()).collect();

        if let Some(av) = noreply_avatar_url(&email) {
            let email_key = email.trim().to_lowercase();
            if !email_key.is_empty() {
                avatars.entry(email_key).or_insert_with(|| av.clone());
            }
            let name_key = format!("name:{}", author.trim().to_lowercase());
            avatars.entry(name_key).or_insert(av);
        }

        let mut branches = commit_branches.remove(&oid).unwrap_or_default();
        branches.sort();
        let refs = ref_labels_on_oid.get(&oid).cloned().unwrap_or_default();

        commits.push(json!({
            "hash": hash,
            "shortHash": short_hash,
            "parents": parents,
            "isMerge": parents.len() > 1,
            "author": author,
            "email": email,
            "authorEmail": email,
            "date": date_day,
            "authoredAt": iso_date,
            "isoDate": iso_date,
            "subject": subject,
            "refs": refs,
            "branches": branches,
            "isHead": head_oid == Some(oid),
        }));
    }

    json!({ "commits": commits, "avatars": avatars })
}

fn query_file_commits(repo: &Repository, target_file: &str) -> Vec<Value> {
    let Ok(mut walk) = repo.revwalk() else {
        return Vec::new();
    };
    let _ = walk.push_head();
    let _ = walk.set_sorting(Sort::TIME);

    let mut result = Vec::new();
    for oid in walk.flatten().take(300) {
        let Ok(commit) = repo.find_commit(oid) else {
            continue;
        };
        let Ok(tree) = commit.tree() else {
            continue;
        };

        let touched = if target_file.trim().is_empty() {
            true
        } else {
            let parent_tree = commit.parent(0).ok().and_then(|p| p.tree().ok());
            let mut opts = DiffOptions::new();
            opts.pathspec(target_file.trim());
            repo.diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), Some(&mut opts))
                .map(|d| d.deltas().next().is_some())
                .unwrap_or(false)
        };

        if touched {
            let secs = commit.time().seconds().max(0) as u64;
            let iso = format_unix_iso8601(secs);
            result.push(json!({
                "hash": oid.to_string(),
                "author": commit.author().name().unwrap_or("Unknown"),
                "date": &iso[..10],
                "isoDate": iso,
                "subject": commit.summary().unwrap_or(""),
            }));
            if result.len() >= 50 {
                break;
            }
        }
    }
    result
}

fn compute_repo_status_payload(repo: &Repository, data_dir: &Path) -> Value {
    let settings = read_global_settings(data_dir);
    let current = current_branch_name(repo);

    let mut ahead = 0usize;
    let mut behind = 0usize;
    let mut upstream_name: Option<String> = None;

    if let Ok(branch) = repo.find_branch(&current, BranchType::Local) {
        if let Ok(upstream) = branch.upstream() {
            upstream_name = upstream.name().ok().flatten().map(|s| s.to_string());
            if let (Some(local_oid), Some(up_oid)) = (branch.get().target(), upstream.get().target()) {
                if let Ok((a, b)) = repo.graph_ahead_behind(local_oid, up_oid) {
                    ahead = a;
                    behind = b;
                }
            }
        }
    }

    let protected_list: Vec<String> = settings
        .get("protectedBranches")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_else(|| vec!["main".into(), "master".into(), "production".into()]);

    let branch_protected = protected_list.iter().any(|b| b == &current);
    let auto_fetch_enabled = settings
        .get("autoFetchEnabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let auto_fetch_interval = settings
        .get("autoFetchIntervalMinutes")
        .and_then(|v| v.as_u64())
        .unwrap_or(5);

    json!({
        "currentBranch": current,
        "sync": {
            "ahead": ahead,
            "behind": behind,
            "upstream": upstream_name,
        },
        "branchProtected": branch_protected,
        "autoFetchEnabled": auto_fetch_enabled,
        "autoFetchIntervalMinutes": auto_fetch_interval,
        "mergeState": map_merge_state(repo.state()),
    })
}

#[tauri::command]
pub fn git_query(
    state: tauri::State<'_, AppState>,
    action: String,
    profile_id: Option<String>,
    branches: Option<String>,
    file: Option<String>,
    commit: Option<String>,
    scope: Option<String>,
) -> Value {
    let repo_path = match resolve_repo_path(&state.data_dir, profile_id.as_deref()) {
        Ok(p) => p,
        Err((status, msg)) => return http_status_error(status, msg),
    };

    let Ok(repo) = Repository::open(&repo_path) else {
        return http_status_error(400, "Selected workspace is not a valid Git repository.");
    };

    match action.as_str() {
        "all-commits" => query_all_commits(&repo, branches.as_deref()),
        "branches" => {
            let (list, current) = list_repo_branches(&repo);
            json!({ "branches": list, "current": current })
        }
        "status" => compute_repo_status_payload(&repo, &state.data_dir),
        "working-status" => match compute_working_files(&repo) {
            Ok(files) => json!({
                "files": files,
                "mergeState": map_merge_state(repo.state()),
            }),
            Err(e) => http_status_error(500, e),
        },
        "commits" => {
            let commits = query_file_commits(&repo, file.as_deref().unwrap_or(""));
            json!({ "commits": commits })
        }
        "commit-files" => {
            let Some(commit_hash) = commit.as_deref().filter(|s| !s.trim().is_empty()) else {
                return http_status_error(400, "Commit hash is required.");
            };
            match get_commit_changed_files(&repo, commit_hash) {
                Ok(files) => json!({ "files": files }),
                Err(e) => http_status_error(500, e),
            }
        }
        "diff" => {
            let Some(commit_hash) = commit.as_deref().filter(|s| !s.trim().is_empty()) else {
                return http_status_error(400, "Commit hash is required.");
            };
            match get_commit_diff_lines(&repo, commit_hash, file.as_deref()) {
                Ok(diff) => json!({ "diff": diff }),
                Err(e) => http_status_error(500, e),
            }
        }
        "working-diff" => {
            let scope_val = scope.as_deref().unwrap_or("all");
            match get_working_diff_lines(&repo, file.as_deref(), scope_val) {
                Ok(diff) => json!({ "diff": diff }),
                Err(e) => http_status_error(500, e),
            }
        }
        "conflicts" => match compute_working_files(&repo) {
            Ok(files) => {
                let conflicts: Vec<String> = files
                    .into_iter()
                    .filter(|f| f.status == "conflicted")
                    .map(|f| f.path)
                    .collect();
                json!({ "conflicts": conflicts })
            }
            Err(e) => http_status_error(500, e),
        },
        "conflict-details" => {
            let Some(rel_file) = file.as_deref().filter(|s| !s.trim().is_empty()) else {
                return http_status_error(400, "File path is required for conflict details.");
            };
            let resolved = match resolve_workspace_path(&repo_path, rel_file) {
                Ok(p) => p,
                Err((status, msg)) => return http_status_error(status, msg),
            };
            match fs::read_to_string(&resolved) {
                Ok(content) => {
                    let (has_conflicts, blocks, raw_lines) = parse_conflict_file_content(&content);
                    json!({
                        "hasConflicts": has_conflicts,
                        "blocks": blocks,
                        "rawLines": raw_lines,
                    })
                }
                Err(e) => http_status_error(404, format!("Unable to read conflicted file: {e}")),
            }
        }
        _ => http_status_error(400, format!("Unsupported git query action: {action}")),
    }
}

fn scrub_token(text: &str, token: Option<&str>) -> String {
    let mut cleaned = text.to_string();
    if let Some(tok) = token.filter(|t| !t.is_empty()) {
        cleaned = cleaned.replace(tok, "***");
    }
    cleaned
}

fn run_git_cli(
    repo_path: &Path,
    args: &[&str],
    token: Option<&str>,
    extra_env: &[(&str, &str)],
) -> Result<String, String> {
    let mut cmd = shell_env::command_no_window("git");
    cmd.current_dir(repo_path);
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    for (k, v) in extra_env {
        cmd.env(k, v);
    }

    if let Some(tok) = token.filter(|t| !t.trim().is_empty()) {
        let auth_target = format!("https://x-access-token:{}@github.com/", tok.trim());
        let instead_of = format!("url.{auth_target}.insteadOf=https://github.com/");
        cmd.arg("-c").arg(instead_of);
    }

    cmd.args(args);

    let output = cmd.output().map_err(|e| format!("Failed to invoke git: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();

    if output.status.success() {
        Ok(stdout.trim().to_string())
    } else {
        let combined = if stderr.trim().is_empty() {
            stdout
        } else {
            stderr
        };
        Err(scrub_token(combined.trim(), token))
    }
}

fn is_auth_failure(err: &str) -> bool {
    let lower = err.to_lowercase();
    lower.contains("authentication failed")
        || lower.contains("could not read username")
        || lower.contains("invalid username or password")
        || lower.contains("bad credentials")
        || lower.contains("terminal prompts disabled")
        || lower.contains("repository not found")
        || lower.contains("403")
        || lower.contains("401")
}

fn map_remote_error(err: String, token_present: bool) -> Value {
    if is_auth_failure(&err) {
        if token_present {
            return http_status_error_with_code(
                401,
                "GITHUB_AUTH_FAILED",
                format!("GitHub authentication failed: {err}"),
                None,
            );
        }
        return http_status_error_with_code(
            401,
            "GITHUB_AUTH_REQUIRED",
            "GitHub authentication is required for this remote action. Sign in with GitHub first.",
            None,
        );
    }
    http_status_error(500, err)
}

#[tauri::command]
pub fn git_mutate(state: tauri::State<'_, AppState>, payload: Value) -> Value {
    let Some(obj) = payload.as_object() else {
        return http_status_error(400, "Invalid git mutation payload.");
    };
    let action = obj.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let profile_id = obj.get("profileId").and_then(|v| v.as_str());

    let repo_path = match resolve_repo_path(&state.data_dir, profile_id) {
        Ok(p) => p,
        Err((status, msg)) => return http_status_error(status, msg),
    };

    let token = resolve_effective_token(&state.data_dir, profile_id);
    let token_ref = token.as_deref();

    match action {
        "set-identity" => {
            let name = obj.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
            let email = obj.get("email").and_then(|v| v.as_str()).unwrap_or("").trim();
            if name.is_empty() || email.is_empty() {
                return http_status_error(400, "Git author name and email are required.");
            }
            if let Err(e) = run_git_cli(&repo_path, &["config", "user.name", name], None, &[]) {
                return http_status_error(500, e);
            }
            if let Err(e) = run_git_cli(&repo_path, &["config", "user.email", email], None, &[]) {
                return http_status_error(500, e);
            }
            json!({ "success": true, "name": name, "email": email })
        }

        "fetch" => match run_git_cli(&repo_path, &["fetch", "--all", "--prune"], token_ref, &[]) {
            Ok(_) => {
                if let Ok(repo) = Repository::open(&repo_path) {
                    return compute_repo_status_payload(&repo, &state.data_dir);
                }
                json!({ "success": true })
            }
            Err(e) => map_remote_error(e, token_ref.is_some()),
        },

        "pull" => {
            let branch = Repository::open(&repo_path)
                .map(|r| current_branch_name(&r))
                .unwrap_or_else(|_| "main".to_string());
            match run_git_cli(
                &repo_path,
                &["pull", "--ff-only", "origin", &branch],
                token_ref,
                &[],
            ) {
                Ok(out) => json!({ "success": true, "output": out }),
                Err(e) => {
                    let lower = e.to_lowercase();
                    if lower.contains("not possible to fast-forward")
                        || lower.contains("diverging branches")
                        || lower.contains("non-fast-forward")
                    {
                        return http_status_error_with_code(
                            409,
                            "PULL_NOT_FAST_FORWARD",
                            e,
                            None,
                        );
                    }
                    map_remote_error(e, token_ref.is_some())
                }
            }
        }

        "pull-merge" => {
            let branch = Repository::open(&repo_path)
                .map(|r| current_branch_name(&r))
                .unwrap_or_else(|_| "main".to_string());
            match run_git_cli(
                &repo_path,
                &["pull", "--no-rebase", "origin", &branch],
                token_ref,
                &[],
            ) {
                Ok(out) => json!({ "success": true, "output": out }),
                Err(e) => map_remote_error(e, token_ref.is_some()),
            }
        }

        "pull-rebase" => {
            let branch = Repository::open(&repo_path)
                .map(|r| current_branch_name(&r))
                .unwrap_or_else(|_| "main".to_string());
            match run_git_cli(
                &repo_path,
                &["pull", "--rebase", "origin", &branch],
                token_ref,
                &[],
            ) {
                Ok(out) => json!({ "success": true, "output": out }),
                Err(e) => map_remote_error(e, token_ref.is_some()),
            }
        }

        "push" => {
            let Ok(repo) = Repository::open(&repo_path) else {
                return http_status_error(400, "Invalid Git repository.");
            };
            let current = current_branch_name(&repo);
            let settings = read_global_settings(&state.data_dir);
            let protected: Vec<String> = settings
                .get("protectedBranches")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_else(|| vec!["main".into(), "master".into(), "production".into()]);

            if protected.iter().any(|b| b == &current) {
                return http_status_error(
                    403,
                    format!("Direct push to protected branch '{current}' is blocked by workspace settings."),
                );
            }

            match run_git_cli(&repo_path, &["push", "-u", "origin", &current], token_ref, &[]) {
                Ok(out) => json!({ "success": true, "output": out }),
                Err(e) => map_remote_error(e, token_ref.is_some()),
            }
        }

        "stage" | "unstage" => {
            let paths: Vec<String> = obj
                .get("files")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_else(|| {
                    obj.get("file")
                        .and_then(|v| v.as_str())
                        .map(|s| vec![s.to_string()])
                        .unwrap_or_default()
                });

            let res = if paths.is_empty() {
                if action == "stage" {
                    run_git_cli(&repo_path, &["add", "-A"], None, &[])
                } else {
                    run_git_cli(&repo_path, &["reset", "HEAD", "--"], None, &[])
                }
            } else {
                let mut args: Vec<&str> = if action == "stage" {
                    vec!["add", "--"]
                } else {
                    vec!["reset", "HEAD", "--"]
                };
                for p in &paths {
                    args.push(p.as_str());
                }
                run_git_cli(&repo_path, &args, None, &[])
            };

            match res {
                Ok(_) => {
                    if let Ok(repo) = Repository::open(&repo_path) {
                        let files = compute_working_files(&repo).unwrap_or_default();
                        return json!({ "success": true, "files": files });
                    }
                    json!({ "success": true, "files": [] })
                }
                Err(e) => http_status_error(500, e),
            }
        }

        "stage-file" => {
            let Some(file) = obj.get("file").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) else {
                return http_status_error(400, "File path is required.");
            };
            match run_git_cli(&repo_path, &["add", "--", file], None, &[]) {
                Ok(_) => json!({ "success": true }),
                Err(e) => http_status_error(500, e),
            }
        }

        "discard-file" => {
            let Some(file) = obj.get("file").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) else {
                return http_status_error(400, "File path is required.");
            };
            let is_untracked = obj
                .get("untracked")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            let res = if is_untracked {
                run_git_cli(&repo_path, &["clean", "-f", "--", file], None, &[])
            } else {
                // Ensure both index & worktree revert cleanly if tracked; fallback clean if newly created
                let r = run_git_cli(&repo_path, &["checkout", "--", file], None, &[]);
                if r.is_err() {
                    run_git_cli(&repo_path, &["clean", "-f", "--", file], None, &[])
                } else {
                    r
                }
            };

            match res {
                Ok(_) => {
                    if let Ok(repo) = Repository::open(&repo_path) {
                        let files = compute_working_files(&repo).unwrap_or_default();
                        return json!({ "success": true, "files": files });
                    }
                    json!({ "success": true, "files": [] })
                }
                Err(e) => http_status_error(500, e),
            }
        }

        "apply-patch" => {
            let Some(patch) = obj.get("patch").and_then(|v| v.as_str()) else {
                return http_status_error(400, "Unified patch text is required.");
            };
            let mode = obj.get("mode").and_then(|v| v.as_str()).unwrap_or("stage-hunk");

            let mut args = vec!["apply", "--unidiff-zero"];
            match mode {
                "unstage-hunk" => {
                    args.push("--cached");
                    args.push("--reverse");
                }
                "discard-hunk" => {
                    args.push("--reverse");
                }
                _ => {
                    args.push("--cached");
                }
            }
            args.push("-");

            let mut cmd = shell_env::command_no_window("git");
            cmd.current_dir(&repo_path)
                .args(&args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());

            let Ok(mut child) = cmd.spawn() else {
                return http_status_error(500, "Failed to run git apply.");
            };
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(patch.as_bytes());
                if !patch.ends_with('\n') {
                    let _ = stdin.write_all(b"\n");
                }
            }
            match child.wait_with_output() {
                Ok(out) if out.status.success() => {
                    let files = Repository::open(&repo_path)
                        .ok()
                        .and_then(|r| compute_working_files(&r).ok())
                        .unwrap_or_default();
                    json!({ "success": true, "files": files })
                }
                Ok(out) => {
                    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    http_status_error(500, if err.is_empty() { "git apply failed.".into() } else { err })
                }
                Err(e) => http_status_error(500, e.to_string()),
            }
        }

        "commit" => {
            let Ok(repo) = Repository::open(&repo_path) else {
                return http_status_error(400, "Invalid Git repository.");
            };
            let current = current_branch_name(&repo);
            let settings = read_global_settings(&state.data_dir);
            let protected: Vec<String> = settings
                .get("protectedBranches")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_else(|| vec!["main".into(), "master".into(), "production".into()]);

            if protected.iter().any(|b| b == &current) {
                return http_status_error(
                    403,
                    format!("Commits to protected branch '{current}' are disabled."),
                );
            }

            let message = obj
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if message.is_empty() {
                return http_status_error(400, "Commit message cannot be empty.");
            }
            let amend = obj.get("amend").and_then(|v| v.as_bool()).unwrap_or(false);

            let res = if amend {
                run_git_cli(&repo_path, &["commit", "--amend", "-m", message], None, &[])
            } else {
                run_git_cli(&repo_path, &["commit", "-m", message], None, &[])
            };

            match res {
                Ok(out) => json!({ "success": true, "output": out }),
                Err(e) => http_status_error(500, e),
            }
        }

        "merge-continue" => {
            let Ok(repo) = Repository::open(&repo_path) else {
                return http_status_error(400, "Invalid Git repository.");
            };
            let state_kind = map_merge_state(repo.state());
            let args: &[&str] = match state_kind {
                "rebase" => &["rebase", "--continue"],
                "merge" => &["merge", "--continue"],
                _ => return http_status_error(400, "No active merge or rebase in progress."),
            };

            match run_git_cli(&repo_path, args, None, &[("GIT_EDITOR", "true")]) {
                Ok(out) => json!({ "success": true, "output": out }),
                Err(e) => http_status_error(500, e),
            }
        }

        "switch-branch" => {
            let Some(branch) = obj.get("branch").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) else {
                return http_status_error(400, "Branch name is required.");
            };
            // Check if switching to a remote branch like origin/foo
            if branch.starts_with("origin/") {
                let local_name = branch.trim_start_matches("origin/");
                match run_git_cli(&repo_path, &["checkout", "-B", local_name, branch], None, &[]) {
                    Ok(_) => return json!({ "success": true, "current": local_name, "branch": local_name }),
                    Err(e) => return http_status_error(500, e),
                }
            }
            match run_git_cli(&repo_path, &["checkout", branch], None, &[]) {
                Ok(_) => json!({ "success": true, "current": branch, "branch": branch }),
                Err(e) => http_status_error(500, e),
            }
        }

        "create-branch" => {
            let Some(name) = obj
                .get("name")
                .or_else(|| obj.get("branch"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return http_status_error(400, "New branch name is required.");
            };
            let base = obj
                .get("base")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());

            let res = if let Some(b) = base {
                run_git_cli(&repo_path, &["checkout", "-b", name, b], None, &[])
            } else {
                run_git_cli(&repo_path, &["checkout", "-b", name], None, &[])
            };

            match res {
                Ok(_) => json!({ "success": true, "current": name, "branch": name }),
                Err(e) => http_status_error(500, e),
            }
        }

        "merge-preview" => {
            let source = obj.get("source").and_then(|v| v.as_str()).unwrap_or("").trim();
            let target = obj.get("target").and_then(|v| v.as_str()).unwrap_or("").trim();
            if source.is_empty() || target.is_empty() {
                return json!({ "clean": false, "conflicts": [], "message": "Source and target branches are required." });
            }
            if source == target {
                return json!({ "clean": false, "conflicts": [], "message": "Choose two different branches." });
            }

            let mut cmd = shell_env::command_no_window("git");
            cmd.current_dir(&repo_path)
                .args(["merge-tree", "--write-tree", "--name-only", target, source]);

            match cmd.output() {
                Ok(out) => {
                    let stdout = String::from_utf8_lossy(&out.stdout);
                    if out.status.success() {
                        json!({
                            "clean": true,
                            "conflicts": [],
                            "message": format!("Merging {source} into {target} has no conflicts.")
                        })
                    } else {
                        let mut conflicts = Vec::new();
                        for line in stdout.lines().skip(1) {
                            let l = line.trim();
                            if l.is_empty() {
                                break;
                            }
                            conflicts.push(l.to_string());
                        }
                        let msg = if conflicts.is_empty() {
                            String::from_utf8_lossy(&out.stderr).trim().to_string()
                        } else {
                            format!("{} conflict(s) detected.", conflicts.len())
                        };
                        json!({
                            "clean": false,
                            "conflicts": conflicts,
                            "message": msg,
                        })
                    }
                }
                Err(e) => http_status_error(500, format!("git merge-tree failed: {e}")),
            }
        }

        "merge-branches" => {
            let source = obj.get("source").and_then(|v| v.as_str()).unwrap_or("").trim();
            let target = obj.get("target").and_then(|v| v.as_str()).unwrap_or("").trim();
            let delete_source = obj
                .get("deleteSource")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            if source.is_empty() || target.is_empty() {
                return http_status_error(400, "Source and target branches are required.");
            }
            if source == target {
                return http_status_error(400, "Source and target branches must differ.");
            }

            if let Ok(repo) = Repository::open(&repo_path) {
                if let Ok(files) = compute_working_files(&repo) {
                    if !files.is_empty() {
                        return http_status_error(
                            409,
                            "Working tree has uncommitted changes. Commit or stash before merging.",
                        );
                    }
                }
            }

            if let Err(e) = run_git_cli(&repo_path, &["checkout", target], None, &[]) {
                return http_status_error(500, e);
            }

            match run_git_cli(
                &repo_path,
                &["merge", "--no-ff", source],
                None,
                &[("GIT_EDITOR", "true")],
            ) {
                Ok(out) => {
                    if delete_source && !source.contains('/') {
                        let _ = run_git_cli(&repo_path, &["branch", "-d", source], None, &[]);
                    }
                    json!({
                        "success": true,
                        "merged": true,
                        "output": out,
                        "target": target,
                    })
                }
                Err(e) => {
                    let files = Repository::open(&repo_path)
                        .ok()
                        .and_then(|r| compute_working_files(&r).ok())
                        .unwrap_or_default();
                    let conflicts: Vec<String> = files
                        .into_iter()
                        .filter(|f| f.status == "conflicted")
                        .map(|f| f.path)
                        .collect();
                    if !conflicts.is_empty() {
                        return http_status_error_with_code(
                            409,
                            "MERGE_CONFLICTS",
                            format!("Merge resulted in {} conflict(s).", conflicts.len()),
                            Some(json!({ "conflicts": conflicts })),
                        );
                    }
                    http_status_error(500, e)
                }
            }
        }

        _ => http_status_error(400, format!("Unsupported git mutation action: {action}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use git2::Signature;
    use std::env;

    #[test]
    fn parses_conflict_blocks_with_placeholders() {
        let content = "line1\n<<<<<<< HEAD\nours line\n=======\ntheirs line\n>>>>>>> feature\nline2";
        let (has_conflicts, blocks, raw_lines) = parse_conflict_file_content(content);
        assert!(has_conflicts);
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].id, "conflict-0");
        assert_eq!(blocks[0].ours, "ours line");
        assert_eq!(blocks[0].theirs, "theirs line");
        assert_eq!(blocks[0].ours_label, "HEAD");
        assert_eq!(blocks[0].theirs_label, "feature");
        assert_eq!(
            raw_lines,
            vec!["line1", "##CONFLICT_BLOCK:conflict-0##", "line2"]
        );
    }

    #[test]
    fn reads_status_diff_and_commits_via_git2() {
        let dir = env::temp_dir().join("omnisync_git2_test_repo");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let repo = Repository::init(&dir).unwrap();
        let file_path = dir.join("hello.txt");
        fs::write(&file_path, "first line\n").unwrap();

        let mut idx = repo.index().unwrap();
        idx.add_path(Path::new("hello.txt")).unwrap();
        idx.write().unwrap();
        let tree_oid = idx.write_tree().unwrap();
        let tree = repo.find_tree(tree_oid).unwrap();
        let sig = Signature::now("Test User", "test@users.noreply.github.com").unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "Initial commit", &tree, &[])
            .unwrap();

        fs::write(&file_path, "first line\nsecond line\n").unwrap();

        let files = compute_working_files(&repo).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "hello.txt");
        assert_eq!(files[0].status, "modified");
        assert!(!files[0].staged);

        let diff = get_working_diff_lines(&repo, Some("hello.txt"), "unstaged").unwrap();
        assert!(diff.iter().any(|l| l.kind == "hunk"));
        assert!(diff.iter().any(|l| l.kind == "added" && l.content == "second line"));

        let all = query_all_commits(&repo, None);
        let commit_arr = all.get("commits").unwrap().as_array().unwrap();
        assert_eq!(commit_arr.len(), 1);
        assert_eq!(commit_arr[0].get("subject").unwrap(), "Initial commit");

        let _ = fs::remove_dir_all(&dir);
    }
}
