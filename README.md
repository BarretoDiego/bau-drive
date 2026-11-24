# Arquivoteca — Nuvem Privada de Arquivos e Documentos com OCR

Alternativa privada, gratuita e open source (GNU AGPL-3.0-or-later) ao Google Drive + Paperless-ngx, integrada à **Tailscale** e ao **Homelab**.

- **Armazenamento Central no Homelab**: arquivos e documentos organizados, versionados e deduplicados por SHA-256 no homelab, acessados sob demanda nos aparelhos sem lotar o disco local.
- **OCR e Indexação Full-Text**: digitalização de notas fiscais, contratos, recibos e PDFs com OCR automático (Tesseract/PDF text), extração de datas/tags/entidades e busca instantânea.
- **Compartilhamento e Redundância**: links temporários/com senha, pastas compartilhadas com amigos via Tailscale e worker de redundância para nuvem externa (Google Drive/S3 via rclone).

> Regras compartilhadas da suite: [../../AGENTS.md](../../AGENTS.md) · Portas Tailnet: `8520–8522` (local `127.0.0.1:4520`).
