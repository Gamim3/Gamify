; Gamify Windows NSIS Installer & Uninstaller Add-on / Cleanup Tool
; - Optional GCI - Toolset checkbox (unchecked by default; unchecking on reinstall removes GCI)
; - Optional "Remove existing user data & cache" checkbox for clean reinstalls
; - Uninstaller prompt to completely wipe all Gamify AppData / cache / GCI data so nothing is left behind

!include "nsDialogs.nsh"
!include "LogicLib.nsh"

!ifndef BUILD_UNINSTALLER

Var GciDialog
Var GciCheckbox
Var GciInstallSelected
Var CleanDataCheckbox
Var CleanDataSelected

!macro customInit
  StrCpy $GciInstallSelected "0"
  StrCpy $CleanDataSelected "0"
!macroend

!macro customPageAfterChangeDir
  Page custom GciAddonPageCreate GciAddonPageLeave
!macroend

Function GciAddonPageCreate
  nsDialogs::Create 1018
  Pop $GciDialog
  ${If} $GciDialog == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 18u "Optional Add-ons & Data Management"
  Pop $0
  CreateFont $1 "$(^Font)" 10 700
  SendMessage $0 ${WM_SETFONT} $1 0

  ${NSD_CreateCheckbox} 0 22u 100% 14u "Install Gamify Connect Integrated toolset (GCI - Toolset) [Optional]"
  Pop $GciCheckbox
  ${If} $GciInstallSelected == "1"
    ${NSD_Check} $GciCheckbox
  ${Else}
    ${NSD_Uncheck} $GciCheckbox
  ${EndIf}

  ${NSD_CreateLabel} 12u 38u 94% 58u "Not installed by default. Unlocks server-exclusive features locally on your PC:$\r$\n  • Casting (Chromecast, DLNA / UPnP & AirPlay)$\r$\n  • Local Library Upload (upload your own audio files to your server)$\r$\n  • On-Disk Library Tools (Tag Studio, BPM Analysis, Multi-Album Merge)$\r$\n  • Richer Scrobbling & Metadata (ListenBrainz / Last.fm sync, Smart Playlists)$\r$\nUncheck during a reinstall to remove Link Toolset."
  Pop $0

  ${NSD_CreateCheckbox} 0 102u 100% 14u "Remove existing Gamify user data & offline cache (clean install)"
  Pop $CleanDataCheckbox
  ${If} $CleanDataSelected == "1"
    ${NSD_Check} $CleanDataCheckbox
  ${Else}
    ${NSD_Uncheck} $CleanDataCheckbox
  ${EndIf}

  ${NSD_CreateLabel} 12u 118u 94% 24u "Deletes saved settings, login session, Local Library cache, and GCI database in AppData so Gamify starts completely fresh."
  Pop $0

  nsDialogs::Show
FunctionEnd

Function GciAddonPageLeave
  ${NSD_GetState} $GciCheckbox $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $GciInstallSelected "1"
  ${Else}
    StrCpy $GciInstallSelected "0"
  ${EndIf}

  ${NSD_GetState} $CleanDataCheckbox $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $CleanDataSelected "1"
  ${Else}
    StrCpy $CleanDataSelected "0"
  ${EndIf}
FunctionEnd

!macro customInstall
  ; Optional clean data wipe if user checked the maintenance box
  ${If} $CleanDataSelected == "1"
    DetailPrint "Removing existing Gamify user data and offline cache..."
    RMDir /r "$APPDATA\@emify\desktop-electron"
    RMDir "$APPDATA\@emify"
    RMDir /r "$APPDATA\Gamify"
    RMDir /r "$LOCALAPPDATA\dev.emify.client"
    RMDir /r "$APPDATA\dev.emify.client"
    RMDir /r "$LOCALAPPDATA\gamify-updater"
    RMDir /r "$LOCALAPPDATA\emify-updater"
  ${EndIf}

  ; Install or remove optional GCI - Toolset
  ${If} $GciInstallSelected == "1"
    ${If} ${FileExists} "$INSTDIR\resources\gci-staging\emify-companion.exe"
      CreateDirectory "$INSTDIR\resources\bin"
      CopyFiles /SILENT "$INSTDIR\resources\gci-staging\emify-companion.exe" "$INSTDIR\resources\bin\emify-companion.exe"
      DetailPrint "Installed optional Gamify Connect Integrated (GCI - Toolset)."
    ${EndIf}
  ${Else}
    Delete "$INSTDIR\resources\bin\emify-companion.exe"
    Delete "$APPDATA\Gamify\gci-toolset\emify-companion.exe"
    RMDir "$APPDATA\Gamify\gci-toolset"
  ${EndIf}

  ; Always remove staging folder so GCI is never left installed unless opted in
  RMDir /r "$INSTDIR\resources\gci-staging"
!macroend

!endif

!macro customUnInstall
  ; Always remove installed GCI binary
  Delete "$INSTDIR\resources\bin\emify-companion.exe"
  Delete "$APPDATA\Gamify\gci-toolset\emify-companion.exe"
  RMDir "$APPDATA\Gamify\gci-toolset"

  ; Ask user whether to also remove all Gamify AppData / cache / Local Library data
  ${IfNot} ${Silent}
    MessageBox MB_YESNO|MB_ICONQUESTION "Do you also want to remove all Gamify user data, settings, offline cache, Local Library database, and GCI data?$\r$\n$\r$\nClick Yes for a complete clean removal, or No to keep your data for a future reinstall." IDNO skip_data_wipe
      DetailPrint "Removing all Gamify user data and cache..."
      RMDir /r "$APPDATA\@emify\desktop-electron"
      RMDir "$APPDATA\@emify"
      RMDir /r "$APPDATA\Gamify"
      RMDir /r "$LOCALAPPDATA\dev.emify.client"
      RMDir /r "$APPDATA\dev.emify.client"
      RMDir /r "$LOCALAPPDATA\gamify-updater"
      RMDir /r "$LOCALAPPDATA\emify-updater"
    skip_data_wipe:
  ${EndIf}
!macroend
