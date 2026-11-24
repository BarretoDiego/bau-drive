#!/bin/sh
set -eu

case "${1:-}" in
  up)
    tailscale serve --bg --https=8520 http://127.0.0.1:4520
    ;;
  status)
    tailscale serve status
    ;;
  down)
    tailscale serve --https=8520 off
    ;;
  *)
    printf 'Uso: %s {up|status|down}\n' "$0" >&2
    exit 2
    ;;
esac
