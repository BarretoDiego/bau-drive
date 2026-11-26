# Candidato Rust do Baú Drive

O candidato usa o SQLite e o armazenamento por SHA-256 do Hub instalado.
Aceita dispositivos já pareados, respeita o escopo de leitura dos amigos e
oferece upload direto e retomável, deduplicação, pastas, busca
FTS5 e tags, metadados, histórico de versões, lixeira e restauração, download
por intervalo e autorização por ticket de streaming. Registra os
jobs de OCR e redundância no mesmo formato do Hub Node para processamento
futuro.

Os pontos de entrada de desenvolvimento e implantação continuam apontando
para o Hub Node. Pareamento completo, OCR e prévia, links
públicos, processamento de redundância e a PWA ainda precisam
de migração para o Rust.

Use uma cópia dos dados e uma porta livre para executar o candidato.

```sh
cargo build --manifest-path server/rust/Cargo.toml --release --locked
ARQUIVOTECA_DATA_DIR=/caminho/para/copia ARQUIVOTECA_PORT=14520 ./server/rust/target/release/baud
cargo test --manifest-path server/rust/Cargo.toml --locked
```

A comparação HTTP usa a base criada pelo servidor legado e confere que ele
consegue reler novas versões persistidas pelo Rust, inclusive uma sessão de
upload iniciada no Node e finalizada no Rust.

```sh
npm ci
./node_modules/.bin/tsx scripts/check-rust-storage.mjs
```
