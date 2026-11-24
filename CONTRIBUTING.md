# Contribuindo com o Arquivoteca

Use Node.js 22.13 ou posterior, npm, Poppler e Tesseract com português e inglês. Trabalhe em uma branch e mantenha as mudanças restritas a este repositório.

```sh
npm ci
npm ci --prefix mobile
npm run lint:hygiene
npm run typecheck
npm test
npm run verify:vector
npm run build
npm run build:mobile
```

Inclua cenários de regressão quando alterar permissões, upload, OCR, cache ou pareamento. Use arquivos sintéticos e domínios de exemplo nas fixtures. As verificações da API usam um diretório temporário e não precisam de credenciais externas.

Ao enviar uma contribuição, você concorda em disponibilizá-la sob a GNU AGPL-3.0-or-later. Preserve atribuições e atualize [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) quando introduzir dependências distribuídas.
