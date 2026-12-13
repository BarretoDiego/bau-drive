# Security Policy

## Reporting a Vulnerability

If you discover a security issue in any SelfStream Hub app or shared kit, please report it privately via GitHub Security Advisories on the repository rather than opening a public issue.

## Security Model

- All services bind to `127.0.0.1` by default and are exposed only over your private Tailscale or Headscale mesh network.
- Pairing uses QR codes + 6-digit HMAC-SHA256 verification codes with zero secrets embedded in QR payloads.
- Per-device tokens are stored exclusively as SHA-256 hashes and can be revoked individually at any time.
