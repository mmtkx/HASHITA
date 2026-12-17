use std::path::PathBuf;
use std::sync::Arc;

use library_core::model::ItemKind;
use library_core::paths;
use library_core::settings::{keys, SettingsStore};
use serde::{Deserialize, Serialize};

use crate::error::{ApiResult, AppError};
use crate::player_settings::{normalize_player_settings, PlayerSettings};

/// ADR-009 中的 `<AppName>`。
pub const APP_NAME: &str = "HASHITA";

/// 播放器参数模板默认值：只传文件，不断点续播。
pub const DEFAULT_PLAYER_ARGS: &str = "\"{file}\"";

/// PotPlayer 的正确写法：`/new` 必须在文件前面，否则 `/seek` 会被忽略（实测）。
pub const POTPLAYER_ARGS: &str = "/new \"{file}\" /seek={seconds}";

/// 早期版本给出的错误顺序，读取配置时自动纠正，避免用户还要手动重选预设。
const LEGACY_POTPLAYER_ARGS: &str = "\"{file}\" /seek={seconds} /new";

/// 元数据缓存默认目录：`%LOCALAPPDATA%\HASHITA\metadata`（ADR-009）。
pub fn default_metadata_dir() -> PathBuf {
    match std::env::var_os("LOCALAPPDATA") {
        Some(base) => PathBuf::from(base).join(APP_NAME).join("metadata"),
        // 非 Windows 或变量缺失时的兜底，保证路径始终可解析。
        None => std::env::temp_dir().join(APP_NAME).join("metadata"),
    }
}

/// 默认 OAuth 回调地址：固定本地端口，需与 Bangumi 应用后台填写值一致。
pub const DEFAULT_BANGUMI_REDIRECT_URI: &str = "http://127.0.0.1:27432/callback";

/// 一个资源根目录：扫描从它开始，拖入导入也落到它下面。
///
/// 路径本身就是标识（同一路径只能出现一次，规范化后比较），所以没有额外 id。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceRoot {
    pub path: PathBuf,
    #[serde(default = "default_root_kind")]
    pub kind: ItemKind,
}

fn default_root_kind() -> ItemKind {
    ItemKind::Anime
}

/// 最近一次成功拉取的 Bangumi 账号资料，断网时用于侧栏 / 账号页兜底。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedAccount {
    pub id: i64,
    pub username: String,
    pub nickname: String,
    pub avatar_url: Option<String>,
}

/// 播放方式。内部播放器用 `Embedded`；`External` 仍按 `player_path` 区分外部程序或系统默认。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaybackMode {
    External,
    Embedded,
}

impl PlaybackMode {
    /// 默认保持现有行为（外部/系统默认播放器），内嵌模式需显式启用。
    pub const DEFAULT: Self = Self::External;

    pub fn parse(raw: &str) -> ApiResult<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "embedded" => Ok(Self::Embedded),
            "external" => Ok(Self::External),
            other => Err(AppError::Validation(format!(
                "播放方式只能是 embedded 或 external：{other}"
            ))),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::External => "external",
            Self::Embedded => "embedded",
        }
    }
}

/// 设置页提交的输入。空字符串/null 表示「清除该配置」。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsInput {
    pub anime_root: Option<String>,
    pub game_root: Option<String>,
    /// 多根目录列表。为 None 时沿用 `animeRoot` / `gameRoot` 两个单根字段。
    #[serde(default)]
    pub resource_roots: Option<Vec<ResourceRoot>>,
    pub metadata_cache_dir: Option<String>,
    pub player_path: Option<String>,
    pub player_args: Option<String>,
    /// 播放方式：`embedded` / `external`；缺省/None 表示保留已保存值。
    #[serde(default)]
    pub playback_mode: Option<String>,
    pub plugins_dir: Option<String>,
    /// 关闭窗口时留驻托盘；缺省为 true（老前端不带该字段时保持默认行为）。
    #[serde(default = "default_close_to_tray")]
    pub close_to_tray: bool,
    /// 是否隐藏成人内容条目；缺省为 true。
    #[serde(default = "default_close_to_tray")]
    pub hide_nsfw: bool,
}

fn default_close_to_tray() -> bool {
    true
}

/// 手写 Default：派生会给 `close_to_tray` 填 false，与产品默认（留驻托盘）相反，
/// 而且 serde 的 `default` 与 `Default::default()` 会给出两套不同的值。
impl Default for SettingsInput {
    fn default() -> Self {
        Self {
            anime_root: None,
            game_root: None,
            resource_roots: None,
            metadata_cache_dir: None,
            player_path: None,
            player_args: None,
            playback_mode: None,
            plugins_dir: None,
            close_to_tray: default_close_to_tray(),
            hide_nsfw: default_close_to_tray(),
        }
    }
}

/// Bangumi OAuth 凭据输入。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BangumiConfigInput {
    pub client_id: String,
    pub client_secret: String,
    pub redirect_uri: String,
    #[serde(default)]
    pub proxy: String,
}

#[derive(Debug, Clone)]
pub struct AppSettings {
    /// 动画根目录（多根配置里第一个动画目录，保留给老调用方）。
    pub anime_root: Option<PathBuf>,
    /// 游戏根目录（多根配置里第一个游戏目录，保留给老调用方）。
    pub game_root: Option<PathBuf>,
    /// 全部资源根目录（扫描与导入的真实来源）。
    pub resource_roots: Vec<ResourceRoot>,
    pub metadata_cache_dir: PathBuf,
    pub metadata_cache_dir_is_default: bool,
    pub player_path: Option<PathBuf>,
    pub player_args: Option<String>,
    /// 播放方式；默认外部（兼容旧配置），设置里可切换为内嵌 libmpv。
    pub playback_mode: PlaybackMode,
    pub bangumi_client_id: Option<String>,
    pub bangumi_client_secret: Option<String>,
    pub bangumi_redirect_uri: Option<String>,
    pub bangumi_proxy: Option<String>,
    /// 自定义插件根目录；None 表示使用默认位置。
    pub plugins_dir: Option<PathBuf>,
    /// 关闭主窗口时是否留驻托盘。
    pub close_to_tray: bool,
    /// 是否隐藏成人内容条目。
    pub hide_nsfw: bool,
}

/// 完整的 Bangumi OAuth 配置（三项齐全才可用）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BangumiConfig {
    pub client_id: String,
    pub client_secret: String,
    pub redirect_uri: String,
    /// 显式代理；为空表示自动探测系统代理。
    pub proxy: Option<String>,
}

/// 设置服务：校验 + 持久化。
///
/// 校验统一放在这一层，扫描与启动路径都复用同一组规则，避免两处判断不一致。
#[derive(Clone)]
pub struct SettingsService {
    store: Arc<dyn SettingsStore>,
    /// 设置里没自定义缓存目录时使用的默认值（随数据布局变化）。
    default_metadata_dir: PathBuf,
}

impl SettingsService {
    /// `default_metadata_dir` 由调用方注入：便携模式下是 `<exe>\data\metadata`，
    /// 回退模式下是 `%LOCALAPPDATA%\HASHITA\metadata`。设置里自定义过的路径优先。
    pub fn new(store: Arc<dyn SettingsStore>, default_metadata_dir: PathBuf) -> Self {
        Self {
            store,
            default_metadata_dir,
        }
    }

    /// 读取/写入任意设置键（条目详情文件清单的表头偏好等 JSON 配置复用同一存储）。
    pub fn get_raw_value(&self, key: &str) -> ApiResult<Option<String>> {
        Ok(self.store.get(key)?)
    }

    pub fn set_raw_value(&self, key: &str, value: &str) -> ApiResult<()> {
        Ok(self.store.set(key, value)?)
    }

    /// 读取多根列表：优先 JSON；缺失或损坏时回退到旧的两个单根键。
    fn load_resource_roots(&self) -> ApiResult<Vec<ResourceRoot>> {
        if let Some(raw) = self.store.get(keys::RESOURCE_ROOTS)? {
            if !raw.trim().is_empty() {
                match serde_json::from_str::<Vec<ResourceRoot>>(&raw) {
                    Ok(list) if !list.is_empty() => return Ok(list),
                    Ok(_) => {}
                    Err(err) => {
                        tracing::warn!(error = %err, "资源根目录配置无法解析，回退到单根设置")
                    }
                }
            }
        }
        let mut list = Vec::new();
        if let Some(path) = non_empty(self.store.get(keys::ANIME_ROOT)?) {
            list.push(ResourceRoot {
                path: PathBuf::from(path),
                kind: ItemKind::Anime,
            });
        }
        if let Some(path) = non_empty(self.store.get(keys::GAME_ROOT)?) {
            list.push(ResourceRoot {
                path: PathBuf::from(path),
                kind: ItemKind::Game,
            });
        }
        Ok(list)
    }

    /// 移除磁盘上已不存在的资源目录（只改配置，不碰任何文件）。
    ///
    /// 盘符 / 网络位置本身不可用时视为「暂时离线」（外接盘没插），**保留配置**；
    /// 只有所在卷还在、但目录已被删掉时才移除，避免掉盘时把用户的配置清空。
    pub fn prune_missing_roots(&self) -> ApiResult<Vec<String>> {
        let roots = self.load_resource_roots()?;
        if roots.is_empty() {
            return Ok(Vec::new());
        }
        let (keep, removed): (Vec<_>, Vec<_>) =
            roots.into_iter().partition(|root| !is_vanished(&root.path));
        if removed.is_empty() {
            return Ok(Vec::new());
        }

        let roots_json = serde_json::to_string(&keep)
            .map_err(|err| AppError::Internal(format!("序列化资源根目录失败：{err}")))?;
        self.store.set(keys::RESOURCE_ROOTS, &roots_json)?;
        let first_anime = keep
            .iter()
            .find(|root| root.kind == ItemKind::Anime)
            .map(|root| root.path.clone());
        let first_game = keep
            .iter()
            .find(|root| root.kind == ItemKind::Game)
            .map(|root| root.path.clone());
        write_optional(&*self.store, keys::ANIME_ROOT, first_anime.as_deref())?;
        write_optional(&*self.store, keys::GAME_ROOT, first_game.as_deref())?;

        Ok(removed
            .iter()
            .map(|root| root.path.to_string_lossy().to_string())
            .collect())
    }

    /// 读取上次成功拉取的账号资料（断网兜底）；没有或解析失败时返回 None。
    pub fn load_cached_account(&self) -> ApiResult<Option<CachedAccount>> {
        let Some(raw) = non_empty(self.store.get(keys::BANGUMI_ACCOUNT_CACHE)?) else {
            return Ok(None);
        };
        match serde_json::from_str::<CachedAccount>(&raw) {
            Ok(account) => Ok(Some(account)),
            Err(err) => {
                tracing::warn!(error = %err, "账号缓存解析失败，忽略");
                Ok(None)
            }
        }
    }

    /// 缓存最近一次成功拉取的账号资料，供断网时展示。
    pub fn save_cached_account(&self, account: &CachedAccount) -> ApiResult<()> {
        let json = serde_json::to_string(account)
            .map_err(|err| AppError::Internal(format!("序列化账号缓存失败：{err}")))?;
        self.store.set(keys::BANGUMI_ACCOUNT_CACHE, &json)?;
        Ok(())
    }

    pub fn load(&self) -> ApiResult<AppSettings> {
        let resource_roots = self.load_resource_roots()?;
        // 单根字段保留给老调用方（文件夹一览、状态展示），取列表里同类型的第一条。
        let anime_root = resource_roots
            .iter()
            .find(|root| root.kind == ItemKind::Anime)
            .map(|root| root.path.clone());
        let game_root = resource_roots
            .iter()
            .find(|root| root.kind == ItemKind::Game)
            .map(|root| root.path.clone());
        let stored_cache = non_empty(self.store.get(keys::METADATA_CACHE_DIR)?);

        let is_default = stored_cache.is_none();
        let metadata_cache_dir = stored_cache
            .map(PathBuf::from)
            .unwrap_or_else(|| self.default_metadata_dir.clone());

        let player_path = non_empty(self.store.get(keys::PLAYER_PATH)?).map(PathBuf::from);
        let player_args = normalize_player_args(
            non_empty(self.store.get(keys::PLAYER_ARGS)?),
            player_path.as_deref(),
        );
        let playback_mode = match non_empty(self.store.get(keys::PLAYBACK_MODE)?) {
            Some(raw) => match PlaybackMode::parse(&raw) {
                Ok(mode) => mode,
                Err(err) => {
                    tracing::warn!(error = %err, value = %raw, "播放方式配置无效，回退为 external");
                    PlaybackMode::DEFAULT
                }
            },
            None => PlaybackMode::DEFAULT,
        };

        Ok(AppSettings {
            anime_root,
            game_root,
            resource_roots,
            metadata_cache_dir,
            metadata_cache_dir_is_default: is_default,
            player_path,
            player_args,
            playback_mode,
            bangumi_client_id: non_empty(self.store.get(keys::BANGUMI_CLIENT_ID)?),
            bangumi_client_secret: non_empty(self.store.get(keys::BANGUMI_CLIENT_SECRET)?),
            bangumi_redirect_uri: non_empty(self.store.get(keys::BANGUMI_REDIRECT_URI)?),
            bangumi_proxy: non_empty(self.store.get(keys::BANGUMI_PROXY)?),
            plugins_dir: non_empty(self.store.get(keys::PLUGINS_DIR)?).map(PathBuf::from),
            // 默认留驻：后台还在跑播放器/游戏轮询与连播驱动，直接退出会静默丢掉这些状态。
            close_to_tray: match self.store.get(keys::CLOSE_TO_TRAY)? {
                Some(raw) => raw.trim() != "0",
                None => true,
            },
            hide_nsfw: match self.store.get(keys::HIDE_NSFW)? {
                Some(raw) => raw.trim() != "0",
                None => true,
            },
        })
    }

    /// 读取独立播放器设置；未保存或存储内容损坏时回退默认值。
    pub fn load_player_settings(&self) -> ApiResult<PlayerSettings> {
        let Some(raw) = self.store.get(keys::PLAYER_SETTINGS)? else {
            return Ok(PlayerSettings::default());
        };
        if raw.trim().is_empty() {
            return Ok(PlayerSettings::default());
        }
        let parsed: PlayerSettings = match serde_json::from_str(&raw) {
            Ok(parsed) => parsed,
            Err(err) => {
                tracing::warn!(error = %err, "解析播放器设置失败，回退默认值");
                return Ok(PlayerSettings::default());
            }
        };
        match normalize_player_settings(parsed) {
            Ok(settings) => Ok(settings),
            Err(err) => {
                tracing::warn!(error = %err, "播放器设置内容无效，回退默认值");
                Ok(PlayerSettings::default())
            }
        }
    }

    /// 持久化已校验的播放器设置（整份 JSON 覆盖写入）。
    pub fn store_player_settings(&self, settings: &PlayerSettings) -> ApiResult<()> {
        let json = serde_json::to_string(settings)
            .map_err(|err| AppError::Internal(format!("序列化播放器设置失败：{err}")))?;
        self.store.set(keys::PLAYER_SETTINGS, &json)?;
        Ok(())
    }

    /// 清除播放器设置（恢复默认时调用，下次读取得到默认值）。
    pub fn clear_player_settings(&self) -> ApiResult<()> {
        self.store.remove(keys::PLAYER_SETTINGS)?;
        Ok(())
    }

    /// 快速切换「隐藏成人内容」。设置页整表单保存那条路径仍然照旧。
    pub fn set_hide_nsfw(&self, hide: bool) -> ApiResult<()> {
        self.store
            .set(keys::HIDE_NSFW, if hide { "1" } else { "0" })?;
        Ok(())
    }

    /// 当前构建是否内置了 Bangumi 应用。
    ///
    /// 内置后凭据由软件固定，界面上不出现 App ID / Secret / 回调地址，
    /// 后端也拒绝任何覆盖写入——用户只能授权或退出登录。
    pub fn builtin_bangumi_embedded(&self) -> bool {
        crate::builtin::bangumi_app().is_some()
    }

    /// 读取可用的 OAuth 配置。
    ///
    /// 内置应用存在时**始终使用内置凭据**（用户无法覆盖）；
    /// 只有未内置的构建才读取用户自己保存的三项配置。
    pub fn bangumi_config(&self) -> ApiResult<Option<BangumiConfig>> {
        let proxy = non_empty(self.store.get(keys::BANGUMI_PROXY)?);
        if let Some((client_id, client_secret)) = crate::builtin::bangumi_app() {
            return Ok(Some(BangumiConfig {
                client_id: client_id.to_owned(),
                client_secret: client_secret.to_owned(),
                redirect_uri: crate::builtin::REDIRECT_URI.to_owned(),
                proxy,
            }));
        }

        let client_id = non_empty(self.store.get(keys::BANGUMI_CLIENT_ID)?);
        let client_secret = non_empty(self.store.get(keys::BANGUMI_CLIENT_SECRET)?);
        let redirect_uri = non_empty(self.store.get(keys::BANGUMI_REDIRECT_URI)?);
        Ok(match (client_id, client_secret, redirect_uri) {
            (Some(client_id), Some(client_secret), Some(redirect_uri)) => Some(BangumiConfig {
                client_id,
                client_secret,
                redirect_uri,
                proxy,
            }),
            _ => None,
        })
    }

    /// 保存 Bangumi 凭据。三项全空表示清除；否则必须齐全且回调地址合法。
    pub fn save_bangumi(
        &self,
        client_id: &str,
        client_secret: &str,
        redirect_uri: &str,
        proxy: &str,
    ) -> ApiResult<()> {
        let client_id = client_id.trim();
        let client_secret = client_secret.trim();
        let redirect_uri = redirect_uri.trim();
        let proxy = proxy.trim();

        // 内置应用：凭据由软件固定，只允许改代理（网络环境因人而异）。
        if self.builtin_bangumi_embedded() {
            if !client_id.is_empty() || !client_secret.is_empty() || !redirect_uri.is_empty() {
                // 顺手清掉历史版本可能残留的用户凭据，避免留下误导性的记录。
                self.store.remove(keys::BANGUMI_CLIENT_ID)?;
                self.store.remove(keys::BANGUMI_CLIENT_SECRET)?;
                self.store.remove(keys::BANGUMI_REDIRECT_URI)?;
                return Err(AppError::Validation(
                    "本软件已内置 Bangumi 应用，App ID / Secret / 回调地址不可修改".to_owned(),
                ));
            }
            return self.save_bangumi_proxy(proxy);
        }

        if client_id.is_empty() && client_secret.is_empty() && redirect_uri.is_empty() {
            self.store.remove(keys::BANGUMI_CLIENT_ID)?;
            self.store.remove(keys::BANGUMI_CLIENT_SECRET)?;
            self.store.remove(keys::BANGUMI_REDIRECT_URI)?;
            self.store.remove(keys::BANGUMI_PROXY)?;
            return Ok(());
        }
        // 密码留空表示沿用已保存的 secret（方便只改 ID 或回调地址）。
        let effective_secret = if client_secret.is_empty() {
            non_empty(self.store.get(keys::BANGUMI_CLIENT_SECRET)?)
        } else {
            Some(client_secret.to_owned())
        };
        if client_id.is_empty() || effective_secret.is_none() {
            return Err(AppError::Validation(
                "Bangumi App ID 与 App Secret 不能为空".to_owned(),
            ));
        }
        let parsed = url::Url::parse(redirect_uri).map_err(|err| {
            AppError::Validation(format!("回调地址不合法：{redirect_uri}（{err}）"))
        })?;
        if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
            return Err(AppError::Validation(
                "回调地址必须是 http(s)://host:port/path 形式".to_owned(),
            ));
        }
        if parsed.port().is_none() {
            return Err(AppError::Validation(
                "回调地址必须显式指定端口（如 27432）".to_owned(),
            ));
        }
        validate_proxy(proxy)?;

        self.store.set(keys::BANGUMI_CLIENT_ID, client_id)?;
        self.store.set(
            keys::BANGUMI_CLIENT_SECRET,
            &effective_secret.expect("已校验"),
        )?;
        self.store.set(keys::BANGUMI_REDIRECT_URI, redirect_uri)?;
        self.save_bangumi_proxy(proxy)
    }

    /// 只保存代理设置（内置应用构建下唯一允许改动的 Bangumi 配置）。
    pub fn save_bangumi_proxy(&self, proxy: &str) -> ApiResult<()> {
        let proxy = proxy.trim();
        validate_proxy(proxy)?;
        match non_empty(Some(proxy.to_owned())) {
            Some(value) => self.store.set(keys::BANGUMI_PROXY, &value)?,
            None => self.store.remove(keys::BANGUMI_PROXY)?,
        }
        Ok(())
    }

    /// 老库的成人内容补判是否已经做过。
    pub fn nsfw_backfill_done(&self) -> bool {
        self.store
            .get(keys::NSFW_BACKFILL_DONE)
            .ok()
            .flatten()
            .map(|value| value.trim() == "1")
            .unwrap_or(false)
    }

    /// 是否已经提示过「关窗会隐藏到托盘」。
    pub fn tray_hint_shown(&self) -> bool {
        self.store
            .get(keys::TRAY_HINT_SHOWN)
            .ok()
            .flatten()
            .map(|value| value.trim() == "1")
            .unwrap_or(false)
    }

    /// 记录已经提示过（只提示一次）。
    pub fn mark_tray_hint_shown(&self) -> ApiResult<()> {
        self.store.set(keys::TRAY_HINT_SHOWN, "1")?;
        Ok(())
    }

    /// 记录补判已完成。写失败不致命，最多下次启动再跑一遍。
    pub fn mark_nsfw_backfill_done(&self) -> ApiResult<()> {
        self.store.set(keys::NSFW_BACKFILL_DONE, "1")?;
        Ok(())
    }

    /// 内置应用构建下清理历史遗留的用户凭据。
    ///
    /// 旧版本允许用户填自己的 App；内置后这些值已无意义，
    /// 留着只会在将来「去掉内置」时突然生效，制造难以排查的行为差异。
    pub fn purge_saved_bangumi_credentials(&self) -> ApiResult<bool> {
        if !self.builtin_bangumi_embedded() {
            return Ok(false);
        }
        let has_any = non_empty(self.store.get(keys::BANGUMI_CLIENT_ID)?).is_some()
            || non_empty(self.store.get(keys::BANGUMI_CLIENT_SECRET)?).is_some()
            || non_empty(self.store.get(keys::BANGUMI_REDIRECT_URI)?).is_some();
        if !has_any {
            return Ok(false);
        }
        self.store.remove(keys::BANGUMI_CLIENT_ID)?;
        self.store.remove(keys::BANGUMI_CLIENT_SECRET)?;
        self.store.remove(keys::BANGUMI_REDIRECT_URI)?;
        Ok(true)
    }

    /// 保存设置。全部校验通过后才落库，避免出现「一半新一半旧」的配置。
    pub fn save(&self, input: &SettingsInput) -> ApiResult<AppSettings> {
        // ---- 第一阶段：只做校验，不写库也不建目录（自动保存时可能收到暂时无效的输入） ----
        let playback_mode = match input.playback_mode.as_deref() {
            Some(raw) => Some(PlaybackMode::parse(raw)?),
            None => None,
        };
        // 多根列表优先；老前端只传单根时按单根转换成列表（并允许两根本身嵌套）。
        let resource_roots = match &input.resource_roots {
            Some(list) => validate_roots(list)?,
            None => {
                let mut list = Vec::new();
                if let Some(path) = non_empty(input.anime_root.clone()) {
                    list.push(ResourceRoot {
                        path: PathBuf::from(path),
                        kind: ItemKind::Anime,
                    });
                }
                if let Some(path) = non_empty(input.game_root.clone()) {
                    list.push(ResourceRoot {
                        path: PathBuf::from(path),
                        kind: ItemKind::Game,
                    });
                }
                validate_roots(&list)?
            }
        };

        let cache_dir = non_empty(input.metadata_cache_dir.clone()).map(PathBuf::from);
        let plugins_dir = non_empty(input.plugins_dir.clone()).map(PathBuf::from);

        let player_path = match non_empty(input.player_path.clone()) {
            Some(raw) => {
                let path = PathBuf::from(raw);
                let is_exe = path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .map(|ext| ext.eq_ignore_ascii_case("exe"))
                    .unwrap_or(false);
                if !is_exe || !path.is_file() {
                    return Err(AppError::Validation(format!(
                        "播放器必须是已存在的 .exe 文件：{}",
                        path.display()
                    )));
                }
                Some(path)
            }
            None => None,
        };

        // 自定义目录在写入前创建；创建失败同样不落库。
        for dir in [cache_dir.as_ref(), plugins_dir.as_ref()]
            .into_iter()
            .flatten()
        {
            if let Err(err) = std::fs::create_dir_all(dir) {
                return Err(AppError::Core(library_core::CoreError::PathUnavailable {
                    path: dir.clone(),
                    reason: err.to_string(),
                }));
            }
        }

        // ---- 第二阶段：校验全部通过后再落库 ----
        let roots_json = serde_json::to_string(&resource_roots)
            .map_err(|err| AppError::Internal(format!("序列化资源根目录失败：{err}")))?;
        self.store.set(keys::RESOURCE_ROOTS, &roots_json)?;
        let first_anime = resource_roots
            .iter()
            .find(|root| root.kind == ItemKind::Anime)
            .map(|root| root.path.clone());
        let first_game = resource_roots
            .iter()
            .find(|root| root.kind == ItemKind::Game)
            .map(|root| root.path.clone());
        write_optional(&*self.store, keys::ANIME_ROOT, first_anime.as_deref())?;
        write_optional(&*self.store, keys::GAME_ROOT, first_game.as_deref())?;
        write_optional(&*self.store, keys::METADATA_CACHE_DIR, cache_dir.as_deref())?;
        write_optional(&*self.store, keys::PLUGINS_DIR, plugins_dir.as_deref())?;
        write_optional(&*self.store, keys::PLAYER_PATH, player_path.as_deref())?;

        // 参数模板：trim 后为空表示「恢复默认」，此时不下发占位符替换，由上层用默认模板。
        let player_args = non_empty(input.player_args.clone());
        match &player_args {
            Some(args) => self.store.set(keys::PLAYER_ARGS, args)?,
            None => self.store.remove(keys::PLAYER_ARGS)?,
        }

        if let Some(mode) = playback_mode {
            self.store.set(keys::PLAYBACK_MODE, mode.as_str())?;
        }

        self.store.set(
            keys::CLOSE_TO_TRAY,
            if input.close_to_tray { "1" } else { "0" },
        )?;
        self.store
            .set(keys::HIDE_NSFW, if input.hide_nsfw { "1" } else { "0" })?;

        self.load()
    }
}

/// 目录应该被清理吗：目录不存在、但所在卷仍然存在。
///
/// 卷本身不在（外接盘拔了、网络共享断开）时返回 false，保留配置等它回来。
fn is_vanished(path: &std::path::Path) -> bool {
    if path.is_dir() {
        return false;
    }
    match path.ancestors().last() {
        Some(volume) => volume.exists(),
        None => false,
    }
}

fn non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|raw| raw.trim().to_string())
        .filter(|raw| !raw.is_empty())
}

/// 校验根目录列表：每个路径必须是现存目录，同一物理路径只能出现一次。
///
/// 不再限制两个根之间互为父子或重叠（所有者要求放开），扫描时
/// 条目按「目录 + 过滤器」唯一，重复扫到只会更新不会重复建。
fn validate_roots(list: &[ResourceRoot]) -> ApiResult<Vec<ResourceRoot>> {
    let mut checked = Vec::with_capacity(list.len());
    let mut seen: Vec<PathBuf> = Vec::with_capacity(list.len());
    for root in list {
        paths::ensure_directory(&root.path)?;
        let normalized = paths::normalized(&root.path)?;
        if seen.contains(&normalized) {
            return Err(AppError::Validation(format!(
                "目录重复添加：{}",
                root.path.display()
            )));
        }
        seen.push(normalized);
        checked.push(root.clone());
    }
    Ok(checked)
}

/// 校验出站代理：空串表示自动探测系统代理；非空必须是带 scheme 的地址。
fn validate_proxy(proxy: &str) -> ApiResult<()> {
    if proxy.is_empty() {
        return Ok(());
    }
    let parsed = url::Url::parse(proxy)
        .map_err(|err| AppError::Validation(format!("代理地址不合法：{proxy}（{err}）")))?;
    if !matches!(parsed.scheme(), "http" | "https" | "socks5" | "socks5h") {
        return Err(AppError::Validation(
            "代理地址需以 http://、https:// 或 socks5:// 开头".to_owned(),
        ));
    }
    Ok(())
}

/// 旧版 PotPlayer 模板顺序有误（`/new` 放在最后会让 `/seek` 失效），读取时自动纠正。
fn normalize_player_args(
    args: Option<String>,
    player_path: Option<&std::path::Path>,
) -> Option<String> {
    let value = args?;
    let is_potplayer = player_path
        .map(|path| path.to_string_lossy().to_lowercase().contains("potplayer"))
        .unwrap_or(false);
    if is_potplayer && value == LEGACY_POTPLAYER_ARGS {
        tracing::info!("检测到旧版 PotPlayer 参数模板，已修正 /new 的位置");
        return Some(POTPLAYER_ARGS.to_owned());
    }
    Some(value)
}

fn write_optional(
    store: &dyn SettingsStore,
    key: &str,
    value: Option<&std::path::Path>,
) -> ApiResult<()> {
    match value {
        Some(path) => store.set(key, &path.to_string_lossy())?,
        None => store.remove(key)?,
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use library_core::db::Db;
    use library_core::settings::SqliteSettingsStore;
    use std::fs;

    fn service() -> (SettingsService, std::path::PathBuf) {
        let db = Db::open_in_memory().expect("db");
        db.migrate().expect("migrate");
        let store = Arc::new(SqliteSettingsStore::new(Arc::new(db)));
        let base = std::env::temp_dir().join(format!("hashita-settings-{}", uuid_like()));
        fs::create_dir_all(&base).expect("base");
        let service = SettingsService::new(store, base.join("metadata"));
        (service, base)
    }

    fn uuid_like() -> String {
        format!(
            "{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        )
    }

    #[test]
    fn defaults_to_the_injected_cache_dir() {
        let (service, base) = service();
        let settings = service.load().expect("load");
        assert!(settings.metadata_cache_dir_is_default);
        // 默认缓存目录由调用方注入（便携模式在 data\metadata，回退模式在 %LOCALAPPDATA%\HASHITA\metadata）。
        assert_eq!(settings.metadata_cache_dir, base.join("metadata"));
        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn allows_nested_roots() {
        let (service, base) = service();
        let game = base.join("game");
        fs::create_dir_all(base.join("anime").join("inner")).expect("dirs");
        fs::create_dir_all(&game).expect("game");

        // 所有者要求放开限制：两个根互为父子也允许，扫描时按条目身份去重。
        let saved = service
            .save(&SettingsInput {
                anime_root: Some(base.to_string_lossy().into()),
                game_root: Some(game.to_string_lossy().into()),
                resource_roots: None,
                ..Default::default()
            })
            .expect("嵌套目录应当被接受");
        assert_eq!(saved.resource_roots.len(), 2);

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn saves_multiple_roots_and_rejects_duplicates() {
        let (service, base) = service();
        let first = base.join("anime-a");
        let second = base.join("anime-b");
        fs::create_dir_all(&first).expect("first");
        fs::create_dir_all(&second).expect("second");

        let saved = service
            .save(&SettingsInput {
                resource_roots: Some(vec![
                    ResourceRoot {
                        path: first.clone(),
                        kind: ItemKind::Anime,
                    },
                    ResourceRoot {
                        path: second.clone(),
                        kind: ItemKind::Anime,
                    },
                ]),
                ..Default::default()
            })
            .expect("多根保存");
        assert_eq!(saved.resource_roots.len(), 2);
        // 兼容字段取同类型第一条。
        assert_eq!(saved.anime_root.as_deref(), Some(first.as_path()));
        assert!(saved.game_root.is_none());

        let err = service
            .save(&SettingsInput {
                resource_roots: Some(vec![
                    ResourceRoot {
                        path: first.clone(),
                        kind: ItemKind::Anime,
                    },
                    ResourceRoot {
                        path: first.clone(),
                        kind: ItemKind::Game,
                    },
                ]),
                ..Default::default()
            })
            .expect_err("同一路径重复添加应被拒绝");
        assert_eq!(err.code(), "validation_error");

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn prune_drops_vanished_roots_but_keeps_offline_volumes() {
        let (service, base) = service();
        let alive = base.join("alive");
        let gone = base.join("gone");
        fs::create_dir_all(&alive).expect("alive");
        fs::create_dir_all(&gone).expect("gone");
        service
            .save(&SettingsInput {
                resource_roots: Some(vec![
                    ResourceRoot {
                        path: alive.clone(),
                        kind: ItemKind::Anime,
                    },
                    ResourceRoot {
                        path: gone.clone(),
                        kind: ItemKind::Anime,
                    },
                ]),
                ..Default::default()
            })
            .expect("save");

        fs::remove_dir_all(&gone).expect("remove gone");
        let removed = service.prune_missing_roots().expect("prune");
        assert_eq!(removed.len(), 1);
        assert!(removed[0].ends_with("gone"));

        let reloaded = service.load().expect("load");
        assert_eq!(reloaded.resource_roots.len(), 1);
        assert_eq!(reloaded.resource_roots[0].path, alive);

        // 盘符本身不存在 → 视为离线，不能清。
        assert!(!is_vanished(std::path::Path::new("Q:\\not-there")));
        assert!(!is_vanished(&alive));

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn cached_account_round_trips() {
        let (service, base) = service();
        let cached = CachedAccount {
            id: 42,
            username: "tester".to_owned(),
            nickname: "测试号".to_owned(),
            avatar_url: Some("https://example.test/a.png".to_owned()),
        };
        service.save_cached_account(&cached).expect("save");
        assert_eq!(
            service.load_cached_account().expect("load"),
            Some(cached.clone())
        );

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn single_root_input_becomes_a_one_item_list() {
        let (service, base) = service();
        let anime = base.join("anime");
        fs::create_dir_all(&anime).expect("anime");

        let saved = service
            .save(&SettingsInput {
                anime_root: Some(anime.to_string_lossy().into()),
                ..Default::default()
            })
            .expect("save");
        assert_eq!(saved.resource_roots.len(), 1);
        assert_eq!(saved.resource_roots[0].kind, ItemKind::Anime);
        assert_eq!(saved.resource_roots[0].path, anime);

        // 再读一次：列表已落库，结果一致。
        let reloaded = service.load().expect("load");
        assert_eq!(reloaded.resource_roots, saved.resource_roots);

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn saves_roots_and_clears_with_empty_string() {
        let (service, base) = service();
        let anime = base.join("anime");
        let game = base.join("game");
        fs::create_dir_all(&anime).expect("anime");
        fs::create_dir_all(&game).expect("game");

        let saved = service
            .save(&SettingsInput {
                anime_root: Some(anime.to_string_lossy().into()),
                game_root: Some(game.to_string_lossy().into()),
                resource_roots: None,
                metadata_cache_dir: None,
                player_path: None,
                ..Default::default()
            })
            .expect("save");
        assert_eq!(saved.anime_root.as_deref(), Some(anime.as_path()));
        assert_eq!(saved.game_root.as_deref(), Some(game.as_path()));

        let cleared = service
            .save(&SettingsInput {
                anime_root: Some("   ".into()),
                game_root: None,
                resource_roots: None,
                metadata_cache_dir: Some("".into()),
                player_path: None,
                ..Default::default()
            })
            .expect("clear");
        assert!(cleared.anime_root.is_none());
        assert!(cleared.game_root.is_none());

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn missing_directory_is_rejected() {
        let (service, base) = service();
        let missing = base.join("not-exists");
        let err = service
            .save(&SettingsInput {
                anime_root: Some(missing.to_string_lossy().into()),
                game_root: None,
                resource_roots: None,
                metadata_cache_dir: None,
                player_path: None,
                ..Default::default()
            })
            .expect_err("不存在的目录应当被拒绝");
        assert_eq!(err.code(), "fs_error");
        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn legacy_potplayer_args_are_corrected() {
        let legacy = Some(LEGACY_POTPLAYER_ARGS.to_owned());
        assert_eq!(
            normalize_player_args(
                legacy.clone(),
                Some(std::path::Path::new("D:/PotPlayer/PotPlayerMini64.exe"))
            ),
            Some(POTPLAYER_ARGS.to_owned())
        );
        // 非 PotPlayer 不动用户配置。
        assert_eq!(
            normalize_player_args(legacy, Some(std::path::Path::new("D:/mpv/mpv.exe"))),
            Some(LEGACY_POTPLAYER_ARGS.to_owned())
        );
    }

    #[test]
    fn player_path_must_be_existing_exe() {
        let (service, base) = service();

        let err = service
            .save(&SettingsInput {
                anime_root: None,
                game_root: None,
                resource_roots: None,
                metadata_cache_dir: None,
                player_path: Some("D:/nope/player.exe".into()),
                ..Default::default()
            })
            .expect_err("不存在的播放器应当被拒绝");
        assert_eq!(err.code(), "validation_error");

        let not_exe = base.join("player.txt");
        fs::write(&not_exe, b"x").expect("txt");
        let err = service
            .save(&SettingsInput {
                anime_root: None,
                game_root: None,
                resource_roots: None,
                metadata_cache_dir: None,
                player_path: Some(not_exe.to_string_lossy().into()),
                ..Default::default()
            })
            .expect_err("非 exe 应当被拒绝");
        assert_eq!(err.code(), "validation_error");

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn player_path_is_optional_and_clears() {
        let (service, base) = service();
        let saved = service
            .save(&SettingsInput {
                anime_root: None,
                game_root: None,
                resource_roots: None,
                metadata_cache_dir: None,
                player_path: Some("C:\\Windows\\System32\\where.exe".into()),
                ..Default::default()
            })
            .expect("save player");
        assert!(saved.player_path.is_some());

        let cleared = service
            .save(&SettingsInput {
                anime_root: None,
                game_root: None,
                resource_roots: None,
                metadata_cache_dir: None,
                player_path: Some("".into()),
                ..Default::default()
            })
            .expect("clear player");
        assert!(cleared.player_path.is_none());
        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn plugins_dir_is_saved_and_cleared() {
        let (service, base) = service();
        let dir = base.join("custom-plugins");
        service
            .save(&SettingsInput {
                plugins_dir: Some(dir.to_string_lossy().into()),
                ..Default::default()
            })
            .expect("save");
        let loaded = service.load().expect("load");
        assert_eq!(loaded.plugins_dir.as_deref(), Some(dir.as_path()));
        assert!(dir.is_dir());

        service
            .save(&SettingsInput {
                plugins_dir: Some("   ".into()),
                ..Default::default()
            })
            .expect("clear");
        assert!(service.load().expect("load").plugins_dir.is_none());

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn close_to_tray_defaults_to_true_and_persists_choice() {
        let (service, base) = service();
        // 没存过就是留驻：后台轮询还在跑，直接退出会静默丢掉播放状态。
        assert!(service.load().expect("load").close_to_tray);

        let saved = service
            .save(&SettingsInput {
                close_to_tray: false,
                ..Default::default()
            })
            .expect("save");
        assert!(!saved.close_to_tray);
        assert!(!service.load().expect("load").close_to_tray);

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn bangumi_config_prefers_builtin_and_rejects_override() {
        let (service, base) = service();

        if let Some((builtin_id, builtin_secret)) = crate::builtin::bangumi_app() {
            // 内置应用：零配置可用，且用户改不了。
            let config = service.bangumi_config().expect("config").expect("内置可用");
            assert_eq!(config.client_id, builtin_id);
            assert_eq!(config.client_secret, builtin_secret);
            assert_eq!(config.redirect_uri, crate::builtin::REDIRECT_URI);

            let err = service
                .save_bangumi("bgm123", "secret", DEFAULT_BANGUMI_REDIRECT_URI, "")
                .expect_err("内置应用不允许覆盖凭据");
            assert_eq!(err.code(), "validation_error");
            // 拒绝后配置未被写坏。
            assert_eq!(
                service
                    .bangumi_config()
                    .expect("config")
                    .expect("some")
                    .client_id,
                builtin_id
            );

            // 只改代理是允许的（网络环境因人而异）。
            service
                .save_bangumi("", "", "", "http://127.0.0.1:7890")
                .expect("仅改代理");
            let config = service.bangumi_config().expect("config").expect("some");
            assert_eq!(config.proxy.as_deref(), Some("http://127.0.0.1:7890"));
            assert_eq!(config.client_id, builtin_id);
        } else {
            // 未内置的构建：退回用户自填，并支持清除。
            assert!(service.bangumi_config().expect("config").is_none());
            service
                .save_bangumi("bgm123", "secret", DEFAULT_BANGUMI_REDIRECT_URI, "")
                .expect("save");
            let config = service.bangumi_config().expect("config").expect("some");
            assert_eq!(config.client_id, "bgm123");
            assert_eq!(config.client_secret, "secret");
            assert!(config.proxy.is_none());
            service.save_bangumi("", "", "", "").expect("clear");
            assert!(service.bangumi_config().expect("config").is_none());
        }

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn bangumi_saves_proxy_override() {
        let (service, base) = service();
        if service.builtin_bangumi_embedded() {
            service
                .save_bangumi("", "", "", "http://127.0.0.1:7890")
                .expect("save");
        } else {
            service
                .save_bangumi(
                    "bgm",
                    "s",
                    DEFAULT_BANGUMI_REDIRECT_URI,
                    "http://127.0.0.1:7890",
                )
                .expect("save");
        }
        assert_eq!(
            service
                .bangumi_config()
                .expect("config")
                .expect("some")
                .proxy
                .as_deref(),
            Some("http://127.0.0.1:7890")
        );

        let err = service
            .save_bangumi("", "", "", "not-a-url")
            .expect_err("代理地址非法应拒绝");
        assert_eq!(err.code(), "validation_error");

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn bangumi_rejects_invalid_redirect_and_missing_parts() {
        let (service, base) = service();

        let err = service
            .save_bangumi("bgm", "secret", "ftp://127.0.0.1:1/cb", "")
            .expect_err("非 http 应拒绝");
        assert_eq!(err.code(), "validation_error");

        let err = service
            .save_bangumi("bgm", "secret", "http://localhost/cb", "")
            .expect_err("缺少端口应拒绝");
        assert_eq!(err.code(), "validation_error");

        let err = service
            .save_bangumi("bgm", "", DEFAULT_BANGUMI_REDIRECT_URI, "")
            .expect_err("缺 secret 应拒绝");
        assert_eq!(err.code(), "validation_error");

        fs::remove_dir_all(base).ok();
    }
}
