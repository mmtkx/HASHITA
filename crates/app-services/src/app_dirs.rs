//! 应用自有目录解析。
//!
//! 目标：发布版把「数据」放在 exe 同级的 `data\`，整个安装目录拷走即可搬机；
//! 资源根目录（动画 / 游戏）是用户自己选的位置，**不在**这里。
//!
//! 两种根目录分开：
//! - `data_root`：数据库、插件、分类封面（必须跟着库走，备份时缺一不可）
//! - `cache_root`：日志、元数据缓存（可重建，单独放用户目录也不影响数据完整性）
//!
//! 回退规则（顺序执行，先命中先用）：
//! 1. 环境变量 `HASHITA_DATA_DIR`：两者都用它（绿色版 / 测试用）；
//! 2. `prefer_portable` 且 `<exe>\data` 可写：两者都用 `data\`；
//! 3. 以上都不满足（例如装到 Program Files、无写权限）：分别回退到历史目录
//!    `%APPDATA%\com.hashita.desktop`（数据）与 `%LOCALAPPDATA%\HASHITA`（缓存），
//!    保证老用户与受限安装仍能正常启动。

use std::path::{Path, PathBuf};

/// 便携模式下的数据目录名（exe 同级）。
pub const DATA_DIR_NAME: &str = "data";

/// 覆盖两个根目录的环境变量；给绿色版与自动化测试用。
pub const ENV_OVERRIDE: &str = "HASHITA_DATA_DIR";

/// 历史数据目录（Tauri `app_data_dir` 在 Windows 上就是 `%APPDATA%\<identifier>`）。
pub const LEGACY_DATA_DIR: &str = "com.hashita.desktop";

/// 历史缓存 / 日志目录（ADR-009）。
pub const LEGACY_CACHE_DIR: &str = "HASHITA";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppDirs {
    data_root: PathBuf,
    cache_root: PathBuf,
}

impl AppDirs {
    /// 生产环境使用：release 优先便携目录，debug（`tauri dev`）保持历史目录，
    /// 避免开发时把库写到 `target/debug/data` 里、看起来像"数据丢了"。
    pub fn resolve(exe_dir: &Path) -> Self {
        Self::resolve_for(exe_dir, !cfg!(debug_assertions))
    }

    /// 显式指定是否优先便携目录；测试与特殊启动方式用。
    pub fn resolve_for(exe_dir: &Path, prefer_portable: bool) -> Self {
        if let Some(raw) = std::env::var_os(ENV_OVERRIDE) {
            let root = PathBuf::from(raw);
            return Self {
                data_root: root.clone(),
                cache_root: root,
            };
        }
        if prefer_portable {
            let candidate = exe_dir.join(DATA_DIR_NAME);
            if ensure_writable(&candidate) {
                return Self {
                    data_root: candidate.clone(),
                    cache_root: candidate,
                };
            }
            tracing::warn!(
                dir = %candidate.display(),
                "安装目录不可写，数据回退到用户目录（数据库仍可用，但没有便携效果）"
            );
        }
        Self {
            data_root: legacy_data_root(),
            cache_root: legacy_cache_root(),
        }
    }

    /// 便携 / 自定义根目录；`None` 表示当前走的是历史目录。
    pub fn portable_root(&self) -> Option<&Path> {
        let name = std::ffi::OsStr::new(DATA_DIR_NAME);
        (self.data_root == self.cache_root && self.data_root.file_name() == Some(name))
            .then_some(self.data_root.as_path())
    }

    pub fn data_root(&self) -> &Path {
        &self.data_root
    }

    pub fn cache_root(&self) -> &Path {
        &self.cache_root
    }

    pub fn db(&self) -> PathBuf {
        self.data_root.join("library.db")
    }

    pub fn plugins(&self) -> PathBuf {
        self.data_root.join("plugins")
    }

    pub fn covers(&self) -> PathBuf {
        self.data_root.join("category-covers")
    }

    pub fn logs(&self) -> PathBuf {
        self.cache_root.join("logs")
    }

    pub fn metadata(&self) -> PathBuf {
        self.cache_root.join("metadata")
    }
}

/// 建目录并写一个探针文件，确认真的有写权限（只检查 `create_dir_all` 不够：
/// 目录可能是系统预建但只读的）。
fn ensure_writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(".write-probe");
    let ok = std::fs::write(&probe, b"1").is_ok();
    let _ = std::fs::remove_file(&probe);
    ok
}

/// 历史数据目录：`%APPDATA%\com.hashita.desktop`，非 Windows 用临时目录兜底。
pub fn legacy_data_root() -> PathBuf {
    match std::env::var_os("APPDATA") {
        Some(base) => PathBuf::from(base).join(LEGACY_DATA_DIR),
        None => std::env::temp_dir().join(LEGACY_CACHE_DIR),
    }
}

/// 历史缓存目录：`%LOCALAPPDATA%\HASHITA`。
pub fn legacy_cache_root() -> PathBuf {
    match std::env::var_os("LOCALAPPDATA") {
        Some(base) => PathBuf::from(base).join(LEGACY_CACHE_DIR),
        None => std::env::temp_dir().join(LEGACY_CACHE_DIR),
    }
}

/// 递归复制目录（用于升级前备份数据）；`skip_dirs` 里的**顶层**子目录不复制。
///
/// 返回复制的文件数。目标目录已存在时合并写入，不删除已有文件。
pub fn copy_tree(src: &Path, dst: &Path, skip_top_dirs: &[&str]) -> std::io::Result<usize> {
    if !src.is_dir() {
        return Ok(0);
    }
    std::fs::create_dir_all(dst)?;
    let mut copied = 0;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if entry.file_type()?.is_dir() && skip_top_dirs.iter().any(|skip| *skip == name_str) {
            continue;
        }
        let target = dst.join(&name);
        if entry.file_type()?.is_dir() {
            copied += copy_tree(&entry.path(), &target, &[])?;
        } else {
            std::fs::copy(entry.path(), &target)?;
            copied += 1;
        }
    }
    Ok(copied)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hashita-dirs-{name}-{}", std::process::id()));
        fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    #[test]
    fn writable_install_dir_prefers_portable_data() {
        let base = temp_dir("portable");
        let dirs = AppDirs::resolve_for(&base, true);
        assert_eq!(dirs.data_root(), base.join(DATA_DIR_NAME));
        assert_eq!(dirs.cache_root(), base.join(DATA_DIR_NAME));
        assert_eq!(dirs.db(), base.join(DATA_DIR_NAME).join("library.db"));
        assert_eq!(dirs.logs(), base.join(DATA_DIR_NAME).join("logs"));
        assert_eq!(
            dirs.portable_root(),
            Some(base.join(DATA_DIR_NAME).as_path())
        );
        fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn read_only_install_dir_falls_back_to_legacy_roots() {
        // 用一个文件当"exe 目录"：在其下建 data\ 必然失败，模拟不可写。
        let base = temp_dir("readonly");
        let blocked = base.join("blocked");
        fs::write(&blocked, b"x").expect("file");

        let dirs = AppDirs::resolve_for(&blocked, true);
        assert_eq!(dirs.data_root(), legacy_data_root());
        assert_eq!(dirs.cache_root(), legacy_cache_root());
        assert_eq!(dirs.portable_root(), None);

        fs::remove_dir_all(&base).ok();
    }
}
