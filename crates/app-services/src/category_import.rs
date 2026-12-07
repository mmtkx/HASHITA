//! 目录 → 分类导入：探测资源根下的「分类候选目录」，并按层级建分类、归类已有条目。
//!
//! 判定规则（与产品约定一致）：
//! - **资源根目录本身也作为一级分类**（如「Animation」「Game」），其下条目默认归到它；
//! - 子目录若**还有子目录**、且**自己不直接放媒体**、且**不是已入库条目所在的目录** → 分类候选；
//! - 直接装着媒体的目录、或已被扫描成条目的目录 → 视为条目，不再下钻；
//! - 层级受 `MAX_CATEGORY_DEPTH` 限制（根为 1），到顶后标记 `truncated`，由前端提醒用户调整目录结构。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use library_core::category::{item_key, CategoryRepository, MAX_CATEGORY_DEPTH};
use library_core::model::LibraryItem;

use crate::dto::{
    CategoryDirNodeDto, CategoryDirRootDto, CategoryImportItemDto, CategoryImportResultDto,
};
use crate::error::ApiResult;
use crate::settings::ResourceRoot;

const MEDIA_EXTS: &[&str] = &[
    "mkv", "mp4", "avi", "rmvb", "rm", "ts", "m2ts", "flv", "wmv", "mov", "webm", "m4v", "mpg",
    "mpeg", "exe",
];

/// 探测所有资源根下的分类候选树；根目录本身是 `depth = 1` 的节点。
pub fn detect(roots: &[ResourceRoot], library: &[LibraryItem]) -> Vec<CategoryDirRootDto> {
    let folders: Vec<String> = library
        .iter()
        .map(|item| normalize(&item.folder_path))
        .collect();
    let known: HashSet<String> = folders.iter().cloned().collect();

    let mut result = Vec::new();
    for root in roots {
        let label = root
            .path
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_else(|| root.path.to_string_lossy().to_string());
        let children = walk(&root.path, 2, &folders, &known);
        let item_count = count_items(&root.path, &folders);
        // 既没有条目也没有子分类的根没有导入价值，跳过。
        if item_count == 0 && children.is_empty() {
            continue;
        }
        result.push(CategoryDirRootDto {
            root_path: root.path.to_string_lossy().to_string(),
            root_label: label.clone(),
            kind: root.kind.as_str().to_owned(),
            node: CategoryDirNodeDto {
                name: label,
                path: root.path.to_string_lossy().to_string(),
                depth: 1,
                suggested: false,
                truncated: false,
                item_count,
                children,
            },
        });
    }
    result
}

/// 递归收集子目录里的候选分类；`depth` 是该目录被建成分类时的层级。
fn walk(
    dir: &Path,
    depth: i64,
    items: &[String],
    known: &HashSet<String>,
) -> Vec<CategoryDirNodeDto> {
    let mut nodes = Vec::new();
    for child in subdirs(dir) {
        let normalized = normalize(&child.to_string_lossy());
        // 已入库条目所在的目录（如 [VCB-Studio] K-ON!）不是分类，哪怕它还有子目录。
        if known.contains(&normalized) {
            continue;
        }
        // 直接放媒体的是条目目录，不是分类。
        if has_direct_media(&child) {
            continue;
        }
        let child_dirs = subdirs(&child);
        if child_dirs.is_empty() {
            continue;
        }

        let name = child
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_default();
        let at_limit = depth >= MAX_CATEGORY_DEPTH;
        // 到上限时，只有下一层还存在「既不是条目、也不直接放媒体」的目录才算被截断。
        let truncated = at_limit
            && child_dirs.iter().any(|sub| {
                let key = normalize(&sub.to_string_lossy());
                !known.contains(&key) && !has_direct_media(sub)
            });
        let children = if at_limit {
            Vec::new()
        } else {
            walk(&child, depth + 1, items, known)
        };

        nodes.push(CategoryDirNodeDto {
            name: name.clone(),
            path: child.to_string_lossy().to_string(),
            depth,
            suggested: looks_like_season(&name),
            truncated,
            item_count: count_items(&child, items),
            children,
        });
    }
    nodes
}

fn subdirs(dir: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .filter(|entry| entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false))
                .map(|entry| entry.path())
                .collect()
        })
        .unwrap_or_default();
    dirs.sort_by_key(|path| path.file_name().map(|name| name.to_ascii_lowercase()));
    dirs
}

fn has_direct_media(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        if entry.file_type().map(|kind| kind.is_dir()).unwrap_or(true) {
            return false;
        }
        entry
            .path()
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| MEDIA_EXTS.contains(&ext.to_ascii_lowercase().as_str()))
            .unwrap_or(false)
    })
}

/// 「10月新番」「1月恋爱番」「夏季番」这类季度命名，前端默认勾选。
fn looks_like_season(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.contains("新番") || trimmed.contains("番剧") {
        return true;
    }
    if [
        "春番", "夏番", "秋番", "冬番", "春季", "夏季", "秋季", "冬季",
    ]
    .iter()
    .any(|keyword| trimmed.contains(keyword))
    {
        return true;
    }
    match trimmed.find('月') {
        Some(index) => {
            let head = &trimmed[..index];
            !head.is_empty() && head.chars().all(|ch| ch.is_ascii_digit())
        }
        None => false,
    }
}

/// 目录下（含子目录）已入库条目数：按目录前缀统计。
fn count_items(dir: &Path, items: &[String]) -> usize {
    let prefix = normalize(&dir.to_string_lossy());
    items
        .iter()
        .filter(|folder| folder.starts_with(&prefix))
        .count()
}

fn normalize(raw: &str) -> String {
    raw.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

/// 按提交的层级建分类，并把目录下已入库条目挂进去（最深命中优先，避免一条挂多层）。
pub fn import(
    repo: &dyn CategoryRepository,
    items: &[CategoryImportItemDto],
    library: &[LibraryItem],
) -> ApiResult<CategoryImportResultDto> {
    let mut result = CategoryImportResultDto::default();
    if items.is_empty() {
        return Ok(result);
    }

    // 父目录一定比子目录浅：按路径分隔符数量排序即可保证先建父级。
    let mut ordered: Vec<&CategoryImportItemDto> = items.iter().collect();
    ordered.sort_by_key(|item| item.path.matches(['\\', '/']).count());

    let mut created: HashMap<String, String> = HashMap::new();
    for item in ordered {
        let parent_id = item
            .parent_path
            .as_ref()
            .and_then(|parent| created.get(parent))
            .cloned();
        match repo.create_category(&item.name, parent_id.as_deref()) {
            Ok(category) => {
                created.insert(item.path.clone(), category.id);
                result.categories += 1;
            }
            Err(err) => result
                .messages
                .push(format!("{} 创建分类失败：{err}", item.name)),
        }
    }

    // 条目归类：从最深的已选目录往上找第一个命中，保证一个条目只进最具体的分类。
    let mut selected: Vec<(&String, &String)> = created.iter().collect();
    selected.sort_by_key(|entry| std::cmp::Reverse(entry.0.len()));

    let mut links: HashMap<String, Vec<String>> = HashMap::new();
    for item in library {
        let folder = normalize(&item.folder_path);
        let Some((_, category_id)) = selected
            .iter()
            .find(|(path, _)| folder.starts_with(&normalize(path)))
        else {
            continue;
        };
        links
            .entry((*category_id).clone())
            .or_default()
            .push(item_key(&item.folder_path, item.file_filter.as_deref()));
    }

    for (category_id, keys) in links {
        match repo.assign_items(&category_id, &keys) {
            Ok(count) => result.linked += count,
            Err(err) => result
                .messages
                .push(format!("归类条目失败（{category_id}）：{err}")),
        }
    }

    Ok(result)
}
