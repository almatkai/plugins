#!/bin/sh
set -eu
native="/proc/registry/HKEY_LOCAL_MACHINE/SYSTEM/CurrentControlSet/Control/Session Manager/Environment/PROCESSOR_ARCHITECTURE"
if [ -r "$native" ]; then
  arch=$(tr -d '\0' <"$native")
else
  arch=${PROCESSOR_ARCHITEW6432:-${PROCESSOR_ARCHITECTURE:-}}
fi
case $arch in
  ARM64) echo arm64 ;;
  *) echo x64 ;;
esac
