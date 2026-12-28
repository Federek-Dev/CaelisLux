; Additions to the setup file, see electron-builder.yml.
; electron-builder keeps a copy of the setup file (about 130 MB) for its own kind of updates. CaelisLux doesn't use that,
; see app/lib/updates.mjs.
!macro customInstall
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  RMDir "$LOCALAPPDATA\caelislux-updater"
!macroend

; CaelisLux may be running without a window. The usual check would end it by force, so it's asked to end first, and gets
; time to save. Versions before 0.6.0 don't know --quit and always have a window.
!ifndef nsProcess::FindProcess
  !include "nsProcess.nsh"
!endif
!include "getProcessInfo.nsh"
!include "WordFunc.nsh"
!insertmacro VersionCompare
Var pid
!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  ReadRegStr $R7 HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
  ${if} $R7 != ""
  ${andIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${VersionCompare} "$R7" "0.6.0" $R8
    ${if} $R8 != 2
      nsExec::Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --quit'
      Pop $R8
      StrCpy $R9 0
      ${do}
        !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R8
        ${if} $R8 != 0
          ${exitDo}
        ${endIf}
        IntOp $R9 $R9 + 1
        Sleep 500
      ${loopUntil} $R9 > 7
      ${if} $R9 > 0
        Sleep 1000 ; the check can miss the last process
      ${endIf}
    ${endIf}
  ${endIf}
  !insertmacro _CHECK_APP_RUNNING
!macroend

; Starting with Windows ends when CaelisLux is really uninstalled, not when a new version replaces it.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "CaelisLux"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "CaelisLux"
  ${endIf}
!macroend
