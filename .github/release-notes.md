# Morph Browser 1.9.0

This release downloads Google Chrome versions on Windows, the same way it already does on Linux.

## Chrome versions on Windows

- The **Google Chrome** kernel on Windows now lists real versions (for example 159, 158 … 146) and
  downloads the one a profile picks, instead of always using the installed Chrome.
- Builds come from Google's own update server with version pinning, the source Chrome itself and
  enterprise policy use. Every installer is the official signed build from `dl.google.com` and is
  checked against the SHA-256 Google publishes.
- The browser is read out of the installer and unpacked with the system `tar`; nothing is installed
  system-wide, and every version lives in its own folder next to the others.
- Downloads use compressed transfer (about 250 MB instead of 500 MB), show the real progress, and
  resume after a dropped connection.
- The version list is fetched in the background at startup, so the profile dialog finds it ready.
  A major whose lookup fails is skipped instead of failing the whole list.

## Fixes

- On Windows the app no longer runs `chrome.exe --version` to detect a build's version; that opened
  a browser window. The version folder next to the binary is read instead.

## From 1.8.0

- MCP listen address for Tailscale/LAN, public address field and interface list.
- MCP tab, local server, token, client config, profile and browser tools.

## Limits

Google's update server only serves the most recent majors on Windows (roughly the last ten), so
older versions such as 145 are not offered there. Linux keeps its longer list; macOS still uses the
installed Chrome.

Browser-level fixes cannot hide TLS/JA3, HTTP/2 fingerprints, WebGL capability limits or behaviour.
Do not use this project to bypass identity, payment or KYC checks.

## Install

- Windows: `morph-browser-1.9.0-windows-setup.exe` or portable
- macOS: `morph-browser-1.9.0-macos-arm64.dmg` / `morph-browser-1.9.0-macos-x64.dmg`
- Linux: `morph-browser-1.9.0-linux-x86_64.AppImage` or `morph-browser-1.9.0-linux-amd64.deb`

Profile data is kept on update and uninstall.
