;Inspired by:
; https://gist.github.com/bogdibota/062919938e1ed388b3db5ea31f52955c
; https://stackoverflow.com/questions/34177547/detect-if-visual-c-redistributable-for-visual-studio-2013-is-installed
; https://stackoverflow.com/a/54391388
; https://github.com/GitCommons/cpp-redist-nsis/blob/main/installer.nsh

;Find latests downloads here:
; https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist

!include LogicLib.nsh
!include x64.nsh
!include FileFunc.nsh

; https://github.com/electron-userland/electron-builder/issues/1122
!ifndef BUILD_UNINSTALLER
  ; Check VC++ Redistributable based on architecture stored in $1
  Function checkVCRedist
    ${If} $1 == "arm64"
      ReadRegDWORD $0 HKLM "SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\ARM64" "Installed"
    ${Else}
      ReadRegDWORD $0 HKLM "SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64" "Installed"
    ${EndIf}
  FunctionEnd

  Function checkArchitectureCompatibility
    ; Initialize variables
    StrCpy $0 "0"  ; Default to incompatible
    StrCpy $1 ""   ; System architecture
    StrCpy $3 ""   ; App architecture

    ; Check system architecture using built-in NSIS functions
    ${If} ${RunningX64}
      ; Check if it's ARM64 by looking at processor architecture
      ReadEnvStr $2 "PROCESSOR_ARCHITECTURE"
      ReadEnvStr $4 "PROCESSOR_ARCHITEW6432"

      ${If} $2 == "ARM64"
      ${OrIf} $4 == "ARM64"
        StrCpy $1 "arm64"
      ${Else}
        StrCpy $1 "x64"
      ${EndIf}
    ${Else}
      StrCpy $1 "x86"
    ${EndIf}

    ; Determine app architecture based on build variables
    !ifdef APP_ARM64_NAME
      !ifndef APP_64_NAME
        StrCpy $3 "arm64"  ; App is ARM64 only
      !endif
    !endif
    !ifdef APP_64_NAME
      !ifndef APP_ARM64_NAME
        StrCpy $3 "x64"    ; App is x64 only
      !endif
    !endif
    !ifdef APP_64_NAME
      !ifdef APP_ARM64_NAME
        StrCpy $3 "universal"  ; Both architectures available
      !endif
    !endif

    ; If no architecture variables are defined, assume x64
    ${If} $3 == ""
      StrCpy $3 "x64"
    ${EndIf}

    ; Compare system and app architectures
    ${If} $3 == "universal"
      ; Universal build, compatible with all architectures
      StrCpy $0 "1"
    ${ElseIf} $1 == $3
      ; Architectures match
      StrCpy $0 "1"
    ${Else}
      ; Architectures don't match
      StrCpy $0 "0"
    ${EndIf}
  FunctionEnd
!endif

!macro customInit
  ; If a per-machine (all users) installation exists, ensure we have admin privileges.
  ; Without elevation, the installer cannot close the running app or manage the
  ; per-machine installation, causing "cannot close app" errors during both
  ; silent updates and manual reinstalls.
  ReadRegStr $R0 HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${UNINSTALL_APP_KEY}" "QuietUninstallString"
  ${If} $R0 != ""
    UserInfo::GetAccountType
    Pop $R1
    ${If} $R1 != "admin"
      ${GetParameters} $R2
      ExecShell "runas" "$EXEPATH" "$R2"
      ${If} ${Errors}
        SetErrorLevel 1
      ${Else}
        SetErrorLevel 0
      ${EndIf}
      Quit
    ${EndIf}
  ${EndIf}

  Push $0
  Push $1
  Push $2
  Push $3
  Push $4

  ; Check architecture compatibility first
  Call checkArchitectureCompatibility
  ${If} $0 != "1"
    StrCpy $4 "https://cherryai.com/"
    ${If} $LANGUAGE == ${LANG_SIMPCHINESE}
    ${OrIf} $LANGUAGE == ${LANG_TRADCHINESE}
      StrCpy $4 "https://cherryai.com.cn/"
    ${EndIf}
    MessageBox MB_ICONEXCLAMATION "\
      Architecture Mismatch$\r$\n$\r$\n\
      This installer is not compatible with your system architecture.$\r$\n\
      Your system: $1$\r$\n\
      App architecture: $3$\r$\n$\r$\n\
      Please download the correct version from:$\r$\n\
      $4"
    ExecShell "open" "$4"
    Abort
  ${EndIf}

  Call checkVCRedist
  ${If} $0 != "1"
    ; VC++ is required - install automatically since declining would abort anyway
    ; Select download URL based on system architecture (stored in $1)
    ${If} $1 == "arm64"
      StrCpy $2 "https://aka.ms/vs/17/release/vc_redist.arm64.exe"
      StrCpy $3 "$TEMP\vc_redist.arm64.exe"
    ${Else}
      StrCpy $2 "https://aka.ms/vs/17/release/vc_redist.x64.exe"
      StrCpy $3 "$TEMP\vc_redist.x64.exe"
    ${EndIf}

    inetc::get /CAPTION " " /BANNER "Downloading Microsoft Visual C++ Redistributable..." \
      $2 $3 /END
    Pop $0  ; Get download status from inetc::get
    ${If} $0 != "OK"
      MessageBox MB_ICONSTOP|MB_YESNO "\
        Failed to download Microsoft Visual C++ Redistributable.$\r$\n$\r$\n\
        Error: $0$\r$\n$\r$\n\
        Would you like to open the download page in your browser?$\r$\n\
        $2" IDYES openDownloadUrl IDNO skipDownloadUrl
      openDownloadUrl:
        ExecShell "open" $2
      skipDownloadUrl:
      Abort
    ${EndIf}

    ExecWait "$3 /install /quiet /norestart"
    ; Note: vc_redist exit code is unreliable, verify via registry check instead

    Call checkVCRedist
    ${If} $0 != "1"
      MessageBox MB_ICONSTOP|MB_YESNO "\
        Microsoft Visual C++ Redistributable installation failed.$\r$\n$\r$\n\
        Would you like to open the download page in your browser?$\r$\n\
        $2$\r$\n$\r$\n\
        The installation of ${PRODUCT_NAME} cannot continue." IDYES openInstallUrl IDNO skipInstallUrl
      openInstallUrl:
        ExecShell "open" $2
      skipInstallUrl:
      Abort
    ${EndIf}
  ${EndIf}
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
!macroend

!define CHERRY_UPDATE_EXIT_GRACE_MS 22000

; PROCESSENTRY32W below uses 32-bit layout (556 bytes) matching electron-builder's 32-bit NSIS compiler.
!if ${NSIS_PTR_SIZE} != 4
  !error "nsis-installer.nsh assumes 32-bit NSIS (PROCESSENTRY32W is 556 bytes)"
!endif

Var /GLOBAL cherryProcessPrefix

; Replaces electron-builder's PowerShell running-app check (misses single instances under PS 5.1, #10454).
; Runs in both installer and uninstaller passes and only stops processes whose image path lives under $INSTDIR\.
!macro customCheckAppRunning
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  Push $R7
  Push $R8
  Push $R9

  StrCpy $R5 "$INSTDIR" 1 -1
  ${If} $R5 == "\"
    StrCpy $cherryProcessPrefix "$INSTDIR"
  ${Else}
    StrCpy $cherryProcessPrefix "$INSTDIR\"
  ${EndIf}

  System::Call "kernel32::GetCurrentProcessId() i .R9"
  System::Call "kernel32::GetTickCount() i .R8"
  IntOp $R8 $R8 + ${CHERRY_UPDATE_EXIT_GRACE_MS}
  StrCpy $0 ""
  StrCpy $2 ""

  ${Do}
    System::Call "kernel32::GetTickCount() i .r3"
    IntOp $1 $3 - $R8
    StrCpy $R7 0
    System::Call "kernel32::CreateToolhelp32Snapshot(i 2, i 0) p .R0"
    System::Alloc 556
    Pop $R1
    ${If} $R1 = 0
      ${If} $R0 <> -1
        System::Call "kernel32::CloseHandle(p R0)"
      ${EndIf}
      StrCpy $R0 -1
    ${EndIf}
    ${If} $R0 <> -1
      System::Call "*$R1(i 556)"
      System::Call "kernel32::Process32FirstW(p R0, p R1) i .R2"
      ${DoWhile} $R2 != 0
        System::Call "*$R1(i, i, i .R3)"
        ${If} $R3 != $R9
          ; PROCESS_QUERY_LIMITED_INFORMATION (0x1000)
          System::Call "kernel32::OpenProcess(i 0x1000, i 0, i R3) p .R4"
          ${If} $R4 != 0
            System::Call "kernel32::QueryFullProcessImageNameW(p R4, i 0, w .R5, *i ${NSIS_MAX_STRLEN}) i .R6"
            System::Call "kernel32::CloseHandle(p R4)"
            ${If} $R6 != 0
              StrLen $R6 "$cherryProcessPrefix"
              StrCpy $R5 $R5 $R6
              ${If} $R5 == "$cherryProcessPrefix"
                IntOp $R7 $R7 + 1
                ${If} $1 >= 0
                ${AndIf} $0 != ""
                  ${If} $2 == ""
                    StrCpy $2 $3
                  ${EndIf}
                  ; PROCESS_TERMINATE (0x0001)
                  System::Call "kernel32::OpenProcess(i 1, i 0, i R3) p .R4"
                  ${If} $R4 != 0
                    System::Call "kernel32::TerminateProcess(p R4, i 1)"
                    System::Call "kernel32::CloseHandle(p R4)"
                  ${EndIf}
                ${EndIf}
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
        System::Call "kernel32::Process32NextW(p R0, p R1) i .R2"
      ${Loop}
      System::Call "kernel32::CloseHandle(p R0)"
    ${EndIf}
    ${If} $R1 <> 0
      System::Free $R1
    ${EndIf}

    ${If} $R7 == 0
    ${AndIf} $R0 <> -1
      ${ExitDo}
    ${EndIf}

    ${If} $0 == ""
      StrCpy $0 "running"
      ${IfNot} ${isUpdated}
        ${If} ${Cmd} `MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDCANCEL`
          Quit
        ${EndIf}
        System::Call "kernel32::GetTickCount() i .R8"
      ${EndIf}
      DetailPrint "$(appClosing)"
    ${ElseIf} $2 != ""
      IntOp $4 $3 - $2
      ${If} $4 >= 2000
        ${If} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDCANCEL`
          Quit
        ${EndIf}
        System::Call "kernel32::GetTickCount() i .R8"
        StrCpy $2 ""
      ${EndIf}
    ${ElseIf} $R0 = -1
    ${AndIf} $1 >= 2000
      ${If} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDCANCEL`
        Quit
      ${EndIf}
      System::Call "kernel32::GetTickCount() i .R8"
    ${EndIf}

    Sleep 100
  ${Loop}

  Pop $R9
  Pop $R8
  Pop $R7
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

!ifndef BUILD_UNINSTALLER
  ; Skip the interactive install-mode prompt during visible in-app updates while keeping prior scope.
  !macro customInstallMode
    ${If} ${isUpdated}
      Push $0
      Push $1
      ${If} $hasPerMachineInstallation == "1"
      ${AndIf} $hasPerUserInstallation == "0"
        StrCpy $isForceMachineInstall "1"
      ${ElseIf} $hasPerMachineInstallation == "1"
      ${AndIf} $hasPerUserInstallation == "1"
        !insertmacro GetDParameter $0
        ${If} $0 != ""
          Push $0
          Call normalizeInstallPath
          Pop $0
          Push $perMachineInstallationFolder
          Call normalizeInstallPath
          Pop $1
          ${If} $0 == $1
            StrCpy $isForceMachineInstall "1"
          ${Else}
            StrCpy $isForceCurrentInstall "1"
          ${EndIf}
        ${Else}
          StrCpy $isForceCurrentInstall "1"
        ${EndIf}
      ${Else}
        StrCpy $isForceCurrentInstall "1"
      ${EndIf}
      Pop $1
      Pop $0
    ${EndIf}
  !macroend

  ; Visible in-app updates auto-launch and exit unattended once installation finishes.
  !macro customFinishPage
    !ifndef HIDE_RUN_AFTER_FINISH
      Function StartApp
        ${If} ${isUpdated}
          StrCpy $1 "--updated"
        ${Else}
          StrCpy $1 ""
        ${EndIf}
        ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
      FunctionEnd

      Function cherryFinishPagePre
        ${If} ${isUpdated}
        ${AndIf} ${isForceRun}
        ${AndIfNot} ${Silent}
          HideWindow
          Call StartApp
          SetErrorLevel 0
          Quit
        ${EndIf}
      FunctionEnd

      !define MUI_PAGE_CUSTOMFUNCTION_PRE cherryFinishPagePre
      !define MUI_FINISHPAGE_RUN
      !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
    !endif
    !insertmacro MUI_PAGE_FINISH
  !macroend

  !define CHERRY_CLSID_SHELL_LINK "{00021401-0000-0000-C000-000000000046}"
  !define CHERRY_IID_SHELL_LINK_W "{000214F9-0000-0000-C000-000000000046}"
  !define CHERRY_IID_PERSIST_FILE "{0000010b-0000-0000-C000-000000000046}"

  ; Reads a .lnk target without resolving it so Distributed Link Tracking cannot redirect to %TEMP%.
  !macro CHERRY_READ_SHORTCUT_TARGET LINK OUT
    StrCpy ${OUT} ""
    System::Call 'ole32::CoCreateInstance(g "${CHERRY_CLSID_SHELL_LINK}", p 0, i 1, g "${CHERRY_IID_SHELL_LINK_W}", *p .R1) i .R0'
    ${If} $R0 == 0
      System::Call '$R1->0(g "${CHERRY_IID_PERSIST_FILE}", *p .R2) i .R0'
      ${If} $R0 == 0
        System::Call '$R2->5(w "${LINK}", i 0) i .R0'
        ${If} $R0 == 0
          System::Call '$R1->3(w .R3, i ${NSIS_MAX_STRLEN}, p 0, i 0) i .R0'
          ${If} $R0 == 0
            StrCpy ${OUT} $R3
          ${EndIf}
        ${EndIf}
        System::Call '$R2->2()'
      ${EndIf}
      System::Call '$R1->2()'
    ${EndIf}
  !macroend

  ; Rewrites only shortcuts whose stored target points into the old uninstaller's $PLUGINSDIR\old-install copy.
  !macro CHERRY_REPAIR_MOVED_SHORTCUT LINK
    Push $R0
    Push $R1
    Push $R2
    Push $R3
    Push $R4
    Push $R5
    StrCpy $R5 "${LINK}"
    ${If} ${FileExists} $R5
      !insertmacro CHERRY_READ_SHORTCUT_TARGET $R5 $R4
      StrCpy $R1 "\old-install\${APP_EXECUTABLE_FILENAME}"
      StrLen $R2 $R1
      IntOp $R2 0 - $R2
      StrCpy $R0 $R4 "" $R2
      ${If} $R0 == $R1
        CreateShortCut "$R5" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
        ClearErrors
        WinShell::SetLnkAUMI "$R5" "${APP_ID}"
      ${EndIf}
    ${EndIf}
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
  !macroend

  ; Canonicalize path syntax (., .., repeated/trailing backslashes) without requiring the directory to exist.
  Function normalizeInstallPath
    Exch $R0
    Push $R1
    Push $R2
    ${If} $R0 != ""
      StrCpy $R1 ""
      System::Call 'kernel32::GetFullPathName(t R0, i ${NSIS_MAX_STRLEN}, t .R1, p 0) i.R2'
      ${If} $R2 > 0
      ${AndIf} $R2 < ${NSIS_MAX_STRLEN}
      ${AndIf} $R1 != ""
        StrCpy $R0 "$R1"
      ${EndIf}
      ${Do}
        StrLen $R1 "$R0"
        ${If} $R1 <= 3
          ${Break}
        ${EndIf}
        StrCpy $R2 "$R0" 1 -1
        ${If} $R2 != "\"
          ${Break}
        ${EndIf}
        StrCpy $R0 "$R0" -1
      ${Loop}
    ${EndIf}
    Pop $R2
    Pop $R1
    Exch $R0
  FunctionEnd

  !macro customInstall
    ; NSIS records $OUTDIR as the shortcut working directory.
    SetOutPath "$INSTDIR"
    ${If} ${isUpdated}
      SetAutoClose true
    ${EndIf}

    !insertmacro CHERRY_REPAIR_MOVED_SHORTCUT "$newStartMenuLink"
    !insertmacro CHERRY_REPAIR_MOVED_SHORTCUT "$newDesktopLink"
    !insertmacro CHERRY_REPAIR_MOVED_SHORTCUT "$QUICKLAUNCH\User Pinned\TaskBar\${SHORTCUT_NAME}.lnk"

    Push $R0
    Push $R1
    ; Use the selected scope's pre-uninstall folder; HKCU cleanup can clobber $installationDir.
    ${If} $installMode == "all"
      StrCpy $R0 "$perMachineInstallationFolder"
    ${Else}
      StrCpy $R0 "$perUserInstallationFolder"
    ${EndIf}
    ${If} $R0 != ""
      Push $R0
      Call normalizeInstallPath
      Pop $R0
      Push "$INSTDIR"
      Call normalizeInstallPath
      Pop $R1
      ${If} $R0 != $R1
        StrCpy $R0 "true"
      ${Else}
        StrCpy $R0 "false"
      ${EndIf}
    ${Else}
      StrCpy $R0 "false"
    ${EndIf}
    Pop $R1

    !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
      ${IfNot} ${FileExists} "$newStartMenuLink"
      ${OrIf} $R0 == "true"
        !insertmacro createMenuDirectory
        ClearErrors
        CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
        ; Fall back to $appExe on creation or relocation-refresh failure so doStartApp never targets a missing or stale link.
        ${IfNot} ${Errors}
        ${AndIf} ${FileExists} "$newStartMenuLink"
          WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
          StrCpy $launchLink "$newStartMenuLink"
        ${Else}
          ClearErrors
          StrCpy $launchLink "$appExe"
        ${EndIf}
      ${EndIf}
    !endif

    !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
      ${IfNot} ${isNoDesktopShortcut}
        ${IfNot} ${FileExists} "$newDesktopLink"
        ${OrIf} $R0 == "true"
          CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
          ClearErrors
          WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
          System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
        ${EndIf}
      ${EndIf}
    !endif

    Pop $R0
  !macroend
!endif
