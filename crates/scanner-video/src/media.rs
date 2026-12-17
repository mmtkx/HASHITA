use std::cmp::Ordering;
use std::path::Path;

use library_core::{CoreError, Result};

const VIDEO_EXTENSIONS: &[&str] = &[
    "mkv", "mp4", "avi", "rmvb", "rm", "mov", "wmv", "flv", "ts", "m2ts", "webm", "m4v", "mpg",
    "mpeg", "ogv",
];

const SKIP_DIR_NAMES: &[&str] = &["$recycle.bin", "system volume information", "node_modules"];

pub struct CollectedVideo {
    pub relative: String,
    pub size_bytes: u64,
}

pub fn is_video_file(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| {
            VIDEO_EXTENSIONS
                .iter()
                .any(|candidate| ext.eq_ignore_ascii_case(candidate))
        })
        .unwrap_or(false)
}

pub fn should_skip_dir(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .map(|name| {
            let lower = name.to_ascii_lowercase();
            SKIP_DIR_NAMES.contains(&lower.as_str()) || lower.starts_with('.')
        })
        .unwrap_or(false)
}

/// 目录直属视频（不递归）。
pub fn direct_videos(dir: &Path) -> Result<Vec<CollectedVideo>> {
    let entries = std::fs::read_dir(dir).map_err(|err| CoreError::Io {
        path: dir.to_path_buf(),
        reason: err.to_string(),
    })?;
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() || !is_video_file(&path) {
            continue;
        }
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        out.push(CollectedVideo {
            relative: name.to_owned(),
            size_bytes: meta.len(),
        });
    }
    out.sort_by(|left, right| natural_cmp(&left.relative, &right.relative));
    Ok(out)
}

/// 递归收集视频（`/` 分隔相对路径）。
pub fn collect_videos(dir: &Path, max_depth: usize) -> Result<Vec<CollectedVideo>> {
    let mut out = Vec::new();
    collect_inner(dir, dir, 1, max_depth, &mut out);
    Ok(out)
}

fn collect_inner(
    root: &Path,
    dir: &Path,
    depth: usize,
    max_depth: usize,
    out: &mut Vec<CollectedVideo>,
) {
    if depth > max_depth {
        return;
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) => {
            tracing::warn!(path = %dir.display(), error = %err, "跳过无法访问的目录");
            return;
        }
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            if should_skip_dir(&path) {
                continue;
            }
            collect_inner(root, &path, depth + 1, max_depth, out);
            continue;
        }
        if !file_type.is_file() || !is_video_file(&path) {
            continue;
        }
        let Ok(relative) = path.strip_prefix(root) else {
            continue;
        };
        let relative = relative
            .components()
            .map(|part| part.as_os_str().to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join("/");
        let size_bytes = entry.metadata().map(|meta| meta.len()).unwrap_or(0);
        out.push(CollectedVideo {
            relative,
            size_bytes,
        });
    }
}

/// 自然排序：数字段按数值比较（第2课 < 第10课），其余按小写字典序。
pub fn natural_cmp(left: &str, right: &str) -> Ordering {
    let mut left_chars = left.chars().peekable();
    let mut right_chars = right.chars().peekable();
    loop {
        match (left_chars.peek(), right_chars.peek()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(a), Some(b)) => {
                if a.is_ascii_digit() && b.is_ascii_digit() {
                    let left_num = take_number(&mut left_chars);
                    let right_num = take_number(&mut right_chars);
                    match left_num.cmp(&right_num) {
                        Ordering::Equal => continue,
                        other => return other,
                    }
                }
                let left_lower = a.to_lowercase().next().unwrap_or(*a);
                let right_lower = b.to_lowercase().next().unwrap_or(*b);
                match left_lower.cmp(&right_lower) {
                    Ordering::Equal => {
                        left_chars.next();
                        right_chars.next();
                    }
                    other => return other,
                }
            }
        }
    }
}

fn take_number(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) -> u64 {
    let mut value = 0u64;
    while let Some(ch) = chars.peek() {
        if !ch.is_ascii_digit() {
            break;
        }
        value = value
            .saturating_mul(10)
            .saturating_add(u64::from(ch.to_digit(10).unwrap_or_default()));
        chars.next();
    }
    value
}
