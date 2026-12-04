; Hosting (and taking over from a host) needs cloudflared, so install it along with Relay.
; A failure here never fails the Relay install: joining works without cloudflared.
!macro customInstall
  ${if} ${isUpdated}
    Goto cloudflared_done ; an in-app update asks for nothing
  ${endIf}
  IfFileExists "$PROGRAMFILES32\cloudflared\cloudflared.exe" cloudflared_done
  IfFileExists "$PROGRAMFILES64\cloudflared\cloudflared.exe" cloudflared_done
  DetailPrint "Installing cloudflared..."
  ClearErrors
  ExecWait 'winget install --id Cloudflare.cloudflared --exact --accept-source-agreements --accept-package-agreements' $0
  IfErrors cloudflared_failed
  IntCmp $0 0 cloudflared_done
  cloudflared_failed:
    MessageBox MB_OK|MB_ICONEXCLAMATION "Relay is installed, but cloudflared could not be installed. You can still join others. To host, run this in PowerShell:$\r$\n$\r$\nwinget install --id Cloudflare.cloudflared" /SD IDOK
  cloudflared_done:
!macroend
