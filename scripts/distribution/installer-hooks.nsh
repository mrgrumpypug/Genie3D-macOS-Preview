; Never let silent installation/uninstallation kill a model job or unsaved document.
!macro GENIE_REQUIRE_CLOSED
  nsis_tauri_utils::FindProcessCurrentUser "genie3d-installer-test.exe"
  Pop $R0
  ${If} $R0 = 0
    SetErrorLevel 2
    Abort "Close Genie3D Installer Test after saving your project, then retry."
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro GENIE_REQUIRE_CLOSED
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro GENIE_REQUIRE_CLOSED
!macroend
