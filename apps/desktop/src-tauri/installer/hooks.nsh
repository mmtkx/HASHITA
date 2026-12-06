; 安装完成后的收尾动作（由 tauri bundle.windows.nsis.installerHooks 引入）。
;
; 背景：tauri 生成的 NSIS 脚本在「覆盖安装」（UpdateMode=1）时**不会重建桌面快捷方式**
; （见 CreateOrUpdateDesktopShortcut 里的提前 Return）。而 Windows 按快捷方式缓存图标，
; 于是换了应用图标重新打包后，用户覆盖安装，桌面图标仍是旧的那一张。
;
; 两步处理：
; 1. 通知 shell 重建图标缓存（不需要重启资源管理器）；
; 2. 若桌面已存在同名快捷方式，删掉重建一次，让它重新绑定新 exe 的图标。
;    只处理产品名对应的那一个文件，不动用户改名后的副本。
!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "刷新图标缓存…"
  nsExec::Exec '"$SYSDIR\ie4uinit.exe" -show'
  Pop $0

  ${If} $NoShortcutMode != 1
    ${If} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
      CreateShortCut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    ${EndIf}
  ${EndIf}
!macroend

; 便携数据目录：数据在 <安装目录>\data 里，直接卸载会把条目 / 进度 / 分类 / 插件一起删掉。
;
; 卸载前问一句，选择保留就用 robocopy 搬到 %LOCALAPPDATA%\HASHITA\data-backup（合并写入，
; 不覆盖更早的备份文件）。元数据缓存可重新下载，用 /XD 跳过，避免搬几个 GB。
; 注意：robocopy 退出码 0–7 都是成功，这里不回传失败。
!macro NSIS_HOOK_PREUNINSTALL
  ${If} ${FileExists} "$INSTDIR\data\library.db"
    MessageBox MB_YESNO|MB_ICONQUESTION "是否保留数据（条目、进度、分类、插件）？$\r$\n选择「否」会随安装目录一起删除。" IDNO hashita_skip_data_backup
    DetailPrint "正在把数据备份到 $LOCALAPPDATA\HASHITA\data-backup …"
    nsExec::Exec 'robocopy "$INSTDIR\data" "$LOCALAPPDATA\HASHITA\data-backup" /E /XD "$INSTDIR\data\metadata" /NFL /NDL /NJH /NJS'
    Pop $0
    hashita_skip_data_backup:
  ${EndIf}
!macroend
