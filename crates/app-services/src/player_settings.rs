//! 独立播放器设置中心：数据模型、校验与 libmpv 选项映射。
//!
//! 设置整体以 JSON 存入 `app_settings` 的 `player_settings` 键；字段全部带默认值，
//! 校验失败返回明确的 `validation_error`，不会落地半份配置。映射出的 mpv 选项同时用于：
//! - 引擎首次初始化前（`MpvConfig.options` / `hwdec` / `ao` / 默认倍速）；
//! - 运行时通过 `mpv_set_property_string` 即时应用（`MpvEngine::set_property_string`）。

use std::collections::HashMap;

use player_adapter::MpvConfig;
use serde::{Deserialize, Serialize};

use crate::error::{ApiResult, AppError};

const MAX_EXTRA_ARG_LINES: usize = 40;
const MAX_EXTRA_ARG_LINE_CHARS: usize = 400;
const MAX_EXTRA_ARG_VALUE_CHARS: usize = 300;
const MAX_EXTRA_ARGS_TOTAL_CHARS: usize = 6000;

/// 播放器设置中心持久化的完整配置（前端与存储共用同一 camelCase JSON 结构）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PlayerSettings {
    // ---- 画质 ----
    /// 画质预设：`standard` / `high` / `performance` / `custom`（仅前端预设语义）。
    pub quality_preset: String,
    /// 视频缩放算法（mpv `scale`）。
    pub scale: String,
    /// 去色带（mpv `deband`）。
    pub deband: bool,
    /// 画面填充方式：
    /// - `contain`：保持视频原始比例完整显示，窗口比例不同时留黑边；
    /// - `cover`：保持视频原始比例放大铺满窗口，裁剪超出窗口的边缘（不变形、无黑边）；
    /// - `lock-aspect`：同 contain 的 mpv 映射（不裁剪），同时拖动缩放窗口时把窗口宽高比锁定为视频比例，
    ///   窗口模式下也保持铺满且不裁剪（全屏时比例不同的屏幕仍需留黑边）。
    pub fill_mode: String,
    /// 旧版布尔字段 `fillWindow` 的兼容读取：仅用于反序列化旧存档，写回时不再输出。
    #[serde(default, rename = "fillWindow", skip_serializing)]
    pub legacy_fill_window: Option<bool>,
    /// 色彩管理 / 输出范围：`auto` / `limited` / `full`（mpv `video-output-levels`）。
    pub color_management: String,
    /// HDR 直通提示：`auto` / `off`（mpv `target-colorspace-hint`）。
    pub hdr: String,
    /// HDR 色调映射算法（mpv `tone-mapping`）。
    pub tone_mapping: String,

    // ---- 解码 ----
    /// 硬件解码：`auto-safe` / `d3d11va` / `no`。
    pub hwdec: String,

    // ---- 字幕 ----
    pub subtitle_font: String,
    pub subtitle_font_size: u32,
    /// `#RRGGBB`（mpv 会按不透明颜色处理）。
    pub subtitle_color: String,
    /// 字幕位置：`bottom` / `center` / `top`。
    pub subtitle_position: String,

    // ---- 音频 ----
    /// 默认音轨语言偏好：`auto` / `jpn` / `chi` / `eng`。
    pub audio_language: String,
    pub default_volume: u32,
    /// 音频输出：`auto` / `wasapi`（需要重启应用）。
    pub audio_output: String,

    // ---- 播放 ----
    /// 默认倍速（0.25..=4.0），每次打开新文件时恢复。
    pub default_speed: f64,
    /// 断点续播；关闭后每次从 0 开始。
    pub resume_playback: bool,

    // ---- 性能 ----
    pub gpu_shader_cache: bool,
    pub gpu_dumb_mode: bool,
    /// 丢帧策略：`no` / `vo` / `decoder`。
    pub framedrop: String,
    pub demuxer_max_mb: u32,
    pub cache_secs: u32,
    /// 在播放画面显示性能监控浮层（前端读取）。
    pub show_perf_monitor: bool,

    // ---- 高级 ----
    /// 每行一条 `name=value`（允许 `--name=value` 与 `#` 注释）；校验后应用。
    pub extra_args: String,
}

impl Default for PlayerSettings {
    fn default() -> Self {
        Self {
            quality_preset: "standard".to_owned(),
            scale: "lanczos".to_owned(),
            deband: false,
            fill_mode: "cover".to_owned(),
            legacy_fill_window: None,
            color_management: "auto".to_owned(),
            hdr: "auto".to_owned(),
            tone_mapping: "auto".to_owned(),
            hwdec: "auto-safe".to_owned(),
            subtitle_font: "Microsoft YaHei".to_owned(),
            subtitle_font_size: 48,
            subtitle_color: "#FFFFFF".to_owned(),
            subtitle_position: "bottom".to_owned(),
            audio_language: "auto".to_owned(),
            default_volume: 100,
            audio_output: "auto".to_owned(),
            default_speed: 1.0,
            resume_playback: true,
            gpu_shader_cache: true,
            gpu_dumb_mode: false,
            framedrop: "vo".to_owned(),
            demuxer_max_mb: 256,
            cache_secs: 30,
            show_perf_monitor: false,
            extra_args: String::new(),
        }
    }
}

/// 保存 / 恢复默认后的返回：规范化后的设置 + 需要重新初始化才能完全生效的提示。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerSettingsUpdate {
    pub settings: PlayerSettings,
    pub hints: Vec<String>,
}

/// 扫描本机已安装字体家族名，供设置中心「字幕字体」下拉选择。
///
/// Windows 下读取 `...\CurrentVersion\Fonts`（HKLM 与 HKCU）：只保留 TrueType/OpenType 条目，
/// 按 `&` 拆出别名（如 `Microsoft YaHei & Microsoft YaHei UI`），剔除 Bold/Italic 等样式
/// 变体与图标字体；读取失败时返回空列表（前端回退为仅显示当前值）。
pub fn list_system_fonts() -> Vec<String> {
    #[cfg(windows)]
    {
        use std::collections::BTreeMap;
        use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
        use winreg::RegKey;

        const FONTS_KEY: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts";
        const SKIP_PARTS: &[&str] = &[
            "Wingdings",
            "Webdings",
            "Marlett",
            "Segoe MDL2",
            "Segoe Fluent",
            "Segoe UI Emoji",
            "Segoe UI Symbol",
            "Segoe UI Historic",
            "Bookshelf Symbol",
            "MT Extra",
            "MS Outlook",
            "MS Reference Specialty",
            "Symbol",
        ];
        const STYLE_SUFFIXES: &[&str] = &[
            " Bold",
            " Italic",
            " Oblique",
            " Semibold",
            " SemiBold",
            " Semilight",
            " SemiLight",
            " Light",
            " Medium",
            " Demibold",
            " Demi",
            " Black",
            " Heavy",
            " Ultra",
            " Regular",
            " Condensed",
        ];

        let mut fonts: BTreeMap<String, String> = BTreeMap::new();
        for root in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
            let Ok(key) = RegKey::predef(root).open_subkey(FONTS_KEY) else {
                continue;
            };
            for (name, _) in key.enum_values().flatten() {
                let name = name.trim();
                let base = match name
                    .strip_suffix(" (TrueType)")
                    .or_else(|| name.strip_suffix(" (OpenType)"))
                {
                    Some(base) => base.trim(),
                    None => continue,
                };
                for part in base.split(" & ") {
                    let part = part.trim();
                    if part.is_empty()
                        || part.starts_with('@')
                        || STYLE_SUFFIXES.iter().any(|suffix| part.ends_with(suffix))
                        || SKIP_PARTS.iter().any(|skip| part.contains(skip))
                    {
                        continue;
                    }
                    fonts
                        .entry(part.to_lowercase())
                        .or_insert_with(|| part.to_owned());
                }
            }
        }
        fonts.into_values().collect()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

/// 校验并规范化一份播放器设置（失败返回 `validation_error`）。
pub fn normalize_player_settings(input: PlayerSettings) -> ApiResult<PlayerSettings> {
    let quality_preset = one_of(
        "画质预设",
        &input.quality_preset,
        &["standard", "high", "performance", "custom"],
    )?;
    let scale = one_of(
        "视频缩放算法",
        &input.scale,
        &[
            "bilinear",
            "bicubic",
            "lanczos",
            "spline36",
            "mitchell",
            "catmull_rom",
            "ewa_lanczos",
            "ewa_lanczossharp",
        ],
    )?;
    let color_management = one_of(
        "色彩管理",
        &input.color_management,
        &["auto", "limited", "full"],
    )?;
    let hdr = one_of("HDR 模式", &input.hdr, &["auto", "off"])?;
    let tone_mapping = one_of(
        "色调映射",
        &input.tone_mapping,
        &["auto", "bt.2390", "hable", "mobius", "reinhard", "clip"],
    )?;
    let mut fill_mode = input.fill_mode.trim().to_ascii_lowercase();
    if fill_mode.is_empty() {
        fill_mode = "cover".to_owned();
    }
    // 兼容旧存档：只有旧字段 fillWindow=true 保持默认 cover，fillWindow=false 迁成 contain。
    if input.legacy_fill_window == Some(false) && fill_mode == "cover" {
        fill_mode = "contain".to_owned();
    }
    let fill_mode = one_of(
        "画面填充方式",
        &fill_mode,
        &["contain", "cover", "lock-aspect"],
    )?;

    let hwdec = one_of("硬件解码", &input.hwdec, &["auto-safe", "d3d11va", "no"])?;

    let subtitle_font = input.subtitle_font.trim().to_owned();
    if subtitle_font.is_empty() {
        return Err(AppError::Validation("字幕字体不能为空".to_owned()));
    }
    if subtitle_font.chars().count() > 64 || subtitle_font.chars().any(char::is_control) {
        return Err(AppError::Validation(
            "字幕字体名称过长或包含控制字符".to_owned(),
        ));
    }
    let subtitle_font_size = check_range("字幕字号", input.subtitle_font_size, 12, 160)?;
    let subtitle_color = normalize_hex_color(&input.subtitle_color)?;
    let subtitle_position = one_of(
        "字幕位置",
        &input.subtitle_position,
        &["bottom", "center", "top"],
    )?;

    let audio_language = one_of(
        "默认音轨",
        &input.audio_language,
        &["auto", "jpn", "chi", "eng"],
    )?;
    let default_volume = check_range("默认音量", input.default_volume, 0, 100)?;
    let audio_output = one_of("音频输出", &input.audio_output, &["auto", "wasapi"])?;

    let default_speed =
        if input.default_speed.is_finite() && (0.25..=4.0).contains(&input.default_speed) {
            (input.default_speed * 100.0).round() / 100.0
        } else {
            return Err(AppError::Validation(
                "默认倍速必须在 0.25 到 4.0 之间".to_owned(),
            ));
        };

    let framedrop = one_of("丢帧策略", &input.framedrop, &["no", "vo", "decoder"])?;
    let demuxer_max_mb = check_range("缓存上限", input.demuxer_max_mb, 16, 1024)?;
    let cache_secs = check_range("缓存时长", input.cache_secs, 5, 300)?;

    let extra_args = input.extra_args.trim().to_owned();
    parse_extra_args(&extra_args).map_err(AppError::Validation)?;

    Ok(PlayerSettings {
        quality_preset,
        scale,
        deband: input.deband,
        fill_mode,
        legacy_fill_window: None,
        color_management,
        hdr,
        tone_mapping,
        hwdec,
        subtitle_font,
        subtitle_font_size,
        subtitle_color,
        subtitle_position,
        audio_language,
        default_volume,
        audio_output,
        default_speed,
        resume_playback: input.resume_playback,
        gpu_shader_cache: input.gpu_shader_cache,
        gpu_dumb_mode: input.gpu_dumb_mode,
        framedrop,
        demuxer_max_mb,
        cache_secs,
        show_perf_monitor: input.show_perf_monitor,
        extra_args,
    })
}

fn one_of(field: &str, value: &str, allowed: &[&str]) -> ApiResult<String> {
    let normalized = value.trim().to_ascii_lowercase();
    if allowed.contains(&normalized.as_str()) {
        Ok(normalized)
    } else {
        Err(AppError::Validation(format!(
            "{field} 取值无效「{value}」，可选：{}",
            allowed.join(" / ")
        )))
    }
}

fn check_range(field: &str, value: u32, min: u32, max: u32) -> ApiResult<u32> {
    if (min..=max).contains(&value) {
        Ok(value)
    } else {
        Err(AppError::Validation(format!(
            "{field} 必须在 {min} 到 {max} 之间：{value}"
        )))
    }
}

fn normalize_hex_color(raw: &str) -> ApiResult<String> {
    let value = raw.trim();
    let hex = value.strip_prefix('#').unwrap_or(value);
    if hex.len() != 6 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(AppError::Validation(format!(
            "字幕颜色需为 #RRGGBB 格式：{raw}"
        )));
    }
    Ok(format!("#{}", hex.to_ascii_uppercase()))
}

/// 解析高级设置文本为 `(选项名, 取值)` 列表；做语法、保留项与长度校验。
pub fn parse_extra_args(raw: &str) -> Result<Vec<(String, String)>, String> {
    if raw.chars().count() > MAX_EXTRA_ARGS_TOTAL_CHARS {
        return Err("高级参数内容过长（上限 6000 字符）".to_owned());
    }
    let mut entries: Vec<(String, String)> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for (index, raw_line) in raw.lines().enumerate() {
        let line_no = index + 1;
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.chars().count() > MAX_EXTRA_ARG_LINE_CHARS {
            return Err(format!("高级参数第 {line_no} 行过长"));
        }
        if entries.len() >= MAX_EXTRA_ARG_LINES {
            return Err(format!("高级参数最多 {MAX_EXTRA_ARG_LINES} 条，请精简配置"));
        }
        let body = line.strip_prefix("--").unwrap_or(line);
        let Some((name, value)) = body.split_once('=') else {
            return Err(format!(
                "高级参数第 {line_no} 行缺少「=」，请写成 name=value：{line}"
            ));
        };
        let name = name.trim();
        let value = value.trim();
        if name.is_empty() || value.is_empty() {
            return Err(format!("高级参数第 {line_no} 行需同时提供参数名与取值"));
        }
        if !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
        {
            return Err(format!("高级参数第 {line_no} 行参数名不合法：{name}"));
        }
        if let Some(reason) = reserved_option_reason(name) {
            return Err(format!("高级参数第 {line_no} 行「{name}」：{reason}"));
        }
        if value.chars().count() > MAX_EXTRA_ARG_VALUE_CHARS {
            return Err(format!("高级参数第 {line_no} 行「{name}」取值过长"));
        }
        if seen.iter().any(|existing| existing == name) {
            return Err(format!("高级参数第 {line_no} 行重复定义「{name}」"));
        }
        seen.push(name.to_owned());
        entries.push((name.to_owned(), value.to_owned()));
    }
    Ok(entries)
}

/// 保留项：影响应用/输入配置、底层渲染架构或已由专用设置项管理的 mpv 参数。
fn reserved_option_reason(name: &str) -> Option<&'static str> {
    if name == "config"
        || name == "config-dir"
        || name == "include"
        || name == "load-scripts"
        || name == "load-osd-console"
        || name == "load-stats-overlay"
        || name.starts_with("input-")
        || name.starts_with("script")
    {
        return Some("该参数影响应用 / 输入 / 脚本配置，不允许在高级设置中修改");
    }
    if name.starts_with("d3d11-") || name.starts_with("dxgi-") {
        return Some("该参数影响底层渲染设备，不允许在高级设置中修改");
    }
    const MANAGED: &[&str] = &[
        "vo",
        "wid",
        "gpu-api",
        "gpu-context",
        "gpu-sw",
        "gpu-shader-cache",
        "gpu-dumb-mode",
        "hwdec",
        "hwdec-current",
        "vo-configured",
        "terminal",
        "msg-level",
        "idle",
        "keep-open",
        "pause",
        "osc",
        "osd-scale",
        "scale",
        "dscale",
        "cscale",
        "tscale",
        "deband",
        "video-output-levels",
        "target-colorspace-hint",
        "tone-mapping",
        "hdr-compute-peak",
        "panscan",
        "keepaspect",
        "keepaspect-window",
        "video-unscaled",
        "sub-auto",
        "sub-file-paths",
        "slang",
        "icc-profile-auto",
        "icc-profile",
        "sub-font",
        "sub-font-size",
        "sub-color",
        "sub-pos",
        "sub-align-x",
        "sub-align-y",
        "sub-ass-override",
        "alang",
        "volume",
        "mute",
        "ao",
        "audio-device",
        "speed",
        "framedrop",
        "demuxer-max-bytes",
        "demuxer-max-back-bytes",
        "cache-secs",
        "cache",
        "cache-on-disk",
        "swapchain-depth",
    ];
    if MANAGED.contains(&name) {
        return Some("该参数由播放器设置项管理，请使用对应设置项");
    }
    None
}

fn yes_no(value: bool) -> String {
    if value { "yes" } else { "no" }.to_owned()
}

fn subtitle_position_options(position: &str) -> (&'static str, &'static str) {
    match position {
        "top" => ("top", "8"),
        "center" => ("center", "50"),
        _ => ("bottom", "95"),
    }
}

/// 专用设置项映射出的 mpv 选项（不含 `hwdec` / `ao` / 默认倍速 / 高级参数）。
pub fn base_mpv_options(settings: &PlayerSettings) -> Vec<(String, String)> {
    let (align_y, pos) = subtitle_position_options(&settings.subtitle_position);
    let alang = if settings.audio_language == "auto" {
        String::new()
    } else {
        settings.audio_language.clone()
    };
    vec![
        ("scale".to_owned(), settings.scale.clone()),
        ("deband".to_owned(), yes_no(settings.deband)),
        ("keepaspect".to_owned(), "yes".to_owned()),
        (
            "panscan".to_owned(),
            if settings.fill_mode == "cover" {
                "1.0"
            } else {
                "0.0"
            }
            .to_owned(),
        ),
        (
            "video-output-levels".to_owned(),
            settings.color_management.clone(),
        ),
        (
            "target-colorspace-hint".to_owned(),
            if settings.hdr == "auto" {
                "auto".to_owned()
            } else {
                "no".to_owned()
            },
        ),
        ("tone-mapping".to_owned(), settings.tone_mapping.clone()),
        ("sub-font".to_owned(), settings.subtitle_font.clone()),
        (
            "sub-font-size".to_owned(),
            settings.subtitle_font_size.to_string(),
        ),
        ("sub-color".to_owned(), settings.subtitle_color.clone()),
        ("sub-pos".to_owned(), pos.to_owned()),
        ("sub-align-y".to_owned(), align_y.to_owned()),
        // ASS 多行字幕（如中/日双语分行事件）：mpv 的居中/顶部定位会让每个事件各自锚定到同一点而重叠，
        // 此时用 strip 让 libass 按普通字幕堆叠；底部位置保留原 ASS 样式与特效。
        (
            "sub-ass-override".to_owned(),
            if settings.subtitle_position == "bottom" {
                "scale"
            } else {
                "strip"
            }
            .to_owned(),
        ),
        ("alang".to_owned(), alang),
        ("volume".to_owned(), settings.default_volume.to_string()),
        (
            "gpu-shader-cache".to_owned(),
            yes_no(settings.gpu_shader_cache),
        ),
        ("gpu-dumb-mode".to_owned(), yes_no(settings.gpu_dumb_mode)),
        ("framedrop".to_owned(), settings.framedrop.clone()),
        (
            "demuxer-max-bytes".to_owned(),
            format!("{}MiB", settings.demuxer_max_mb),
        ),
        ("cache-secs".to_owned(), settings.cache_secs.to_string()),
    ]
}

/// 完整 mpv 选项列表：专用设置 + 经语法校验的高级参数（启动前选项与默认配置）。
pub fn mpv_options(settings: &PlayerSettings) -> Vec<(String, String)> {
    let mut options = base_mpv_options(settings);
    if let Ok(extra) = parse_extra_args(&settings.extra_args) {
        options.extend(extra);
    }
    options
}

/// 由播放器设置生成引擎启动配置（音频输出 / 硬解 / 默认倍速 + 其余选项）。
pub fn mpv_config(settings: &PlayerSettings) -> MpvConfig {
    MpvConfig {
        dll_path: None,
        audio_output: match settings.audio_output.as_str() {
            "wasapi" => Some("wasapi".to_owned()),
            _ => None,
        },
        hwdec: settings.hwdec.clone(),
        default_speed: settings.default_speed,
        options: mpv_options(settings),
    }
}

/// 比较前后两份设置的高级参数，返回（新增或变更、被移除）的键名。
pub fn diff_extra_args(
    previous: &PlayerSettings,
    next: &PlayerSettings,
) -> (Vec<(String, String)>, Vec<String>) {
    let prev_list = parse_extra_args(&previous.extra_args).unwrap_or_default();
    let next_list = parse_extra_args(&next.extra_args).unwrap_or_default();
    let prev_map: HashMap<&str, &str> = prev_list
        .iter()
        .map(|(name, value)| (name.as_str(), value.as_str()))
        .collect();
    let next_names: Vec<&str> = next_list.iter().map(|(name, _)| name.as_str()).collect();
    let changed = next_list
        .iter()
        .filter(|(name, value)| prev_map.get(name.as_str()).copied() != Some(value.as_str()))
        .cloned()
        .collect();
    let removed = prev_map
        .keys()
        .filter(|name| !next_names.contains(name))
        .map(|name| (*name).to_owned())
        .collect();
    (changed, removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_map_to_valid_options_and_extra_args_are_checked() {
        let defaults = normalize_player_settings(PlayerSettings::default()).expect("defaults");
        let options = mpv_options(&defaults);
        let map: HashMap<&str, &str> = options
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        assert_eq!(map.get("scale"), Some(&"lanczos"));
        assert_eq!(map.get("keepaspect"), Some(&"yes"));
        assert_eq!(map.get("panscan"), Some(&"1.0"));

        let mut contain = defaults.clone();
        contain.fill_mode = "contain".to_owned();
        let contain_options = base_mpv_options(&contain);
        let contain_map: HashMap<&str, &str> = contain_options
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        assert_eq!(contain_map.get("keepaspect"), Some(&"yes"));
        assert_eq!(contain_map.get("panscan"), Some(&"0.0"));

        for position in ["center", "top"] {
            let mut positioned = defaults.clone();
            positioned.subtitle_position = position.to_owned();
            let options = base_mpv_options(&positioned);
            let map: HashMap<&str, &str> = options
                .iter()
                .map(|(name, value)| (name.as_str(), value.as_str()))
                .collect();
            assert_eq!(
                map.get("sub-ass-override"),
                Some(&"strip"),
                "{position} 位置应剥离 ASS 定位避免多行重叠"
            );
        }

        let mut locked = defaults.clone();
        locked.fill_mode = "lock-aspect".to_owned();
        let locked_options = base_mpv_options(&locked);
        let locked_map: HashMap<&str, &str> = locked_options
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
            .collect();
        assert_eq!(locked_map.get("keepaspect"), Some(&"yes"));
        assert_eq!(locked_map.get("panscan"), Some(&"0.0"));
        // 旧存档 fillWindow=false 自动迁成 contain；新字段优先。
        let legacy: PlayerSettings = serde_json::from_str(r#"{"fillWindow":false}"#).unwrap();
        assert_eq!(
            normalize_player_settings(legacy).unwrap().fill_mode,
            "contain"
        );
        let legacy_on: PlayerSettings = serde_json::from_str(r#"{"fillWindow":true}"#).unwrap();
        assert_eq!(
            normalize_player_settings(legacy_on).unwrap().fill_mode,
            "cover"
        );
        let explicit: PlayerSettings =
            serde_json::from_str(r#"{"fillMode":"lock-aspect","fillWindow":false}"#).unwrap();
        assert_eq!(
            normalize_player_settings(explicit).unwrap().fill_mode,
            "lock-aspect"
        );
        assert_eq!(map.get("sub-pos"), Some(&"95"));
        assert_eq!(map.get("sub-align-y"), Some(&"bottom"));
        assert_eq!(map.get("sub-ass-override"), Some(&"scale"));
        assert_eq!(map.get("volume"), Some(&"100"));
        assert_eq!(map.get("demuxer-max-bytes"), Some(&"256MiB"));
        assert!(map.contains_key("alang"));

        let mut custom = defaults.clone();
        custom.extra_args = "# comment\n--gamma=1.2\nprescale-factor=1".to_owned();
        let normalized = normalize_player_settings(custom).expect("normalize");
        let parsed = parse_extra_args(&normalized.extra_args).expect("parse");
        assert_eq!(
            parsed,
            vec![
                ("gamma".to_owned(), "1.2".to_owned()),
                ("prescale-factor".to_owned(), "1".to_owned())
            ]
        );
        assert!(mpv_options(&normalized).contains(&("gamma".to_owned(), "1.2".to_owned())));

        let mut bad_scale = defaults.clone();
        bad_scale.scale = "bogus".to_owned();
        assert!(normalize_player_settings(bad_scale).is_err());
        let mut bad_color = defaults.clone();
        bad_color.subtitle_color = "white".to_owned();
        assert!(normalize_player_settings(bad_color).is_err());
        let mut bad_speed = defaults.clone();
        bad_speed.default_speed = 9.0;
        assert!(normalize_player_settings(bad_speed).is_err());

        for line in [
            "vo=libmpv",
            "hwdec=no",
            "sub-color=#FFFFFF",
            "input-conf=x",
            "d3d11-flip=yes",
            "scale",
            "panscan=0.0",
            "scale=lanczos\nscale=bicubic",
        ] {
            assert!(
                parse_extra_args(line).is_err(),
                "line should be rejected: {line}"
            );
        }
    }

    #[test]
    fn diff_extra_args_reports_changed_and_removed() {
        let previous = PlayerSettings {
            extra_args: "gamma=1.0\nbrightness=0".to_owned(),
            ..PlayerSettings::default()
        };
        let next = PlayerSettings {
            extra_args: "gamma=1.2\nhue=10".to_owned(),
            ..previous.clone()
        };
        let (changed, removed) = diff_extra_args(&previous, &next);
        assert_eq!(
            changed,
            vec![
                ("gamma".to_owned(), "1.2".to_owned()),
                ("hue".to_owned(), "10".to_owned())
            ]
        );
        assert_eq!(removed, vec!["brightness".to_owned()]);
    }

    #[test]
    fn system_fonts_exclude_style_variants() {
        let fonts = list_system_fonts();
        if cfg!(windows) {
            assert!(!fonts.is_empty(), "Windows 应至少扫描到一种字体");
            assert!(fonts.iter().all(|font| !font.ends_with(" Bold")
                && !font.ends_with(" Italic")
                && !font.is_empty()));
            let lowered: Vec<String> = fonts.iter().map(|font| font.to_lowercase()).collect();
            let mut unique = lowered.clone();
            unique.sort();
            unique.dedup();
            assert_eq!(unique.len(), lowered.len(), "字体列表不应重复");
        }
    }
}
