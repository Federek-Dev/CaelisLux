; Additions to the setup file, see electron-builder.yml, and "Updates" in app/lib/updates.mjs.

!ifndef nsProcess::FindProcess
  !include "nsProcess.nsh"
!endif
!include "getProcessInfo.nsh"
!include "WordFunc.nsh"
!insertmacro VersionCompare
Var pid

!ifndef BUILD_UNINSTALLER
  Var showsUpdate ; "1" if CaelisLux has started this setup file to update itself
  Var heldApp ; keeps the old CaelisLux.exe from starting, see holdApp

  ; CaelisLux starts it with /S, so it would work without any window. For half a minute, that looks as if CaelisLux had only
  ; closed, and people open it again. So an update shows its progress, but asks nothing. With an installation for all users,
  ; it stays as it was, because Windows has to ask for permission there.
  !macro customInit
    ${if} ${isUpdated}
    ${andIf} ${Silent}
    ${andIf} $hasPerMachineInstallation != "1"
      SetSilent normal
      StrCpy $showsUpdate "1"
    ${endIf}
  !macroend
  !macro customInstallMode
    ${if} $showsUpdate == "1"
      StrCpy $isForceCurrentInstall "1"
    ${endIf}
  !macroend
  ; This stands right before the page with the progress.
  !macro customPageAfterChangeDir
    Function showUpdate
      ${if} $showsUpdate == "1"
        ${if} ${isForceRun}
          !insertmacro MUI_HEADER_TEXT "Updating ${PRODUCT_NAME}" "This can take a minute. ${PRODUCT_NAME} opens again by itself."
          BringToFront
        ${else}
          !insertmacro MUI_HEADER_TEXT "Updating ${PRODUCT_NAME}" "This can take a minute. The window closes by itself."
        ${endIf}
      ${endIf}
    FunctionEnd
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW showUpdate
  !macroend

  ; Nobody can open the old CaelisLux while it's being replaced: it would be closed again, or keep its files from being
  ; removed. Moving and deleting it stays possible. Only on the drive where Windows keeps temporary files, because the old
  ; uninstaller moves everything there, and to another drive it would have to read the file.
  !macro holdApp
    StrCpy $R8 $INSTDIR 2
    StrCpy $R9 $TEMP 2
    ${if} $R8 == $R9
      StrCpy $R8 0
      ${do}
        System::Call 'kernel32::CreateFile(t "$INSTDIR\${APP_EXECUTABLE_FILENAME}", i 0x80000000, i 4, p 0, i 3, i 0, p 0) p.R9' ; to read, others may only delete
        ${if} $R9 != -1
          StrCpy $heldApp $R9
          ${exitDo}
        ${endIf}
        ; A virus scanner may still be looking at it, because it has just run.
        IntOp $R8 $R8 + 1
        Sleep 200
      ${loopUntil} $R8 > 24
    ${endIf}
  !macroend

  ; Comes after the old uninstaller. $R0 is its exit code. If it couldn't start at all, the new files just replace the old ones.
  !macro customUnInstallCheck
    ${if} ${Errors}
      StrCpy $R0 0
    ${endIf}
    ${if} $heldApp != ""
      System::Call 'kernel32::CloseHandle(p $heldApp)'
      StrCpy $heldApp ""
    ${endIf}
    ${if} $R0 != 0
      ; It has put everything back, so the old CaelisLux still works.
      MessageBox MB_OK|MB_ICONEXCLAMATION "${PRODUCT_NAME} couldn't be updated, because another program is using one of its files.$\n$\nYou still have the version from before. Restart your PC, then try it again."
      ${if} $showsUpdate == "1"
      ${andIf} ${isForceRun}
      ${andIf} ${FileExists} "$appExe"
        HideWindow
        ${StdUtils.ExecShellAsUser} $0 "$appExe" "open" ""
      ${endIf}
      SetErrorLevel 2
      Quit
    ${endIf}
  !macroend
!endif

!macro customInstall
  ; electron-builder keeps a copy of the setup file (about 130 MB) for its own kind of updates. CaelisLux doesn't use that.
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  RMDir "$LOCALAPPDATA\caelislux-updater"
  ; This is the last step. An update has no page at the end, it opens CaelisLux by itself.
  ${if} $showsUpdate == "1"
    HideWindow
    ${if} ${isForceRun}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"
    ${endIf}
    SetErrorLevel 0
    Quit
  ${endIf}
!macroend

; CaelisLux may be running without a window. The usual check would end it by force, so it's asked to end first, and gets
; time to save. Versions before 0.6.0 don't know --quit and always have a window.
!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    ${if} $showsUpdate == "1"
    ${andIfNot} ${isForceRun}
      ShowWindow $HWNDPARENT 7 ; Someone has quit CaelisLux and does something else now, so it's only in the taskbar.
    ${endIf}
  !endif
  !insertmacro IS_POWERSHELL_AVAILABLE
  ReadRegStr $R7 HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
  ${if} $R7 != ""
  ${andIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${VersionCompare} "$R7" "0.6.0" $R8
    ${if} $R8 != 2
      nsExec::Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --quit'
      Pop $R8
      !ifndef BUILD_UNINSTALLER
        !insertmacro holdApp ; at once, so nobody can open it again after it has ended
      !endif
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
