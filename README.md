# Arquivoteca

Nuvem privada de arquivos e documentos para um Homelab. O Hub armazena arquivos por SHA-256, mantém versões e lixeira e indexa texto com SQLite FTS5. A PWA e o app Expo acessam o servidor sob demanda e guardam cópias offline por escolha do usuário. Licença [GNU AGPL-3.0-or-later](LICENSE).

## Rodar o Hub

Use Node.js 22.13 ou posterior, npm e, para OCR e visualização de PDF, Poppler e Tesseract com `por` e `eng`.

```sh
npm ci
npm run build
node --env-file-if-exists=.env server/dist/index.js
```

Abra `http://127.0.0.1:4520` no próprio Homelab. O painel **Administrar pareamento no Homelab** gera convites e permite comparar o código de seis dígitos antes de aprovar o aparelho. A partir de outra máquina, use o navegador no Homelab ou um túnel SSH local para o painel. Os convidados recebem apenas a permissão das pastas e arquivos compartilhados. O Hub responde em `/healthz` e `/.well-known/suite-service.json`.

Como alternativa em Linux, `docker compose up -d --build` usa a rede do host e mantém o bind em `127.0.0.1:4520`. O volume `arquivoteca-data` guarda banco, blobs e tokens em hash. Para rodar diretamente com systemd, crie o usuário de serviço `arquivoteca`, instale o build em `/opt/arquivoteca` e use a [unit de exemplo](deploy/arquivoteca.service). A configuração opcional segue [.env.example](.env.example).

## Modo Easy (Tailscale)

1. Conecte o Homelab e os aparelhos à tailnet. Habilite MagicDNS e HTTPS para o nó.
2. No Homelab, execute `./deploy/tailscale-serve.sh up`. O script encaminha a porta HTTPS `8520` para `127.0.0.1:4520`. Use `status` para descobrir o endereço configurado.
3. Copie a origem HTTPS para `ARQUIVOTECA_PUBLIC_URLS` e reinicie o Hub. Em uma instalação nativa com a CLI Tailscale acessível ao Hub, ele também pode obter o nome a partir de `tailscale status --json`. Compartilhe com amigos via Sharing e restrinja os Grants à porta `8520`.

## Modo Full Self-Hosted (Headscale + Caddy)

1. Conecte os clientes oficiais do Tailscale ao seu Headscale e configure MagicDNS ou DNS dividido para resolver o hostname do Arquivoteca ao IP do Homelab na mesh.
2. Use [Caddyfile.headscale.example](deploy/Caddyfile.headscale.example) com `ARQUIVOTECA_FQDN` e `HEADSCALE_MESH_IP`. O exemplo usa o módulo `caddy-dns/cloudflare` e `CLOUDFLARE_API_TOKEN` no ambiente. Escolha o módulo DNS do seu provedor se usar outra zona. O desafio DNS-01 permite emitir um certificado confiável sem entrada pública nas portas HTTP/HTTPS. Defina `ARQUIVOTECA_HTTPS_PORT=443` se usar um subdomínio dedicado.
3. Defina `ARQUIVOTECA_PUBLIC_URLS` para a origem HTTPS atendida pelo Caddy e configure as ACLs/Grants do Headscale para a porta escolhida. As portas `8521–8522` são reservadas aos workers.

Os dois modos aceitam qualquer hostname HTTPS com certificado confiável no sistema. Para uma origem LAN, mDNS ou IP privado/CGNAT, configure `ARQUIVOTECA_LAN_TLS_FP` com o SHA-256 do DER do certificado folha. O app nativo valida essa impressão digital. No navegador, use uma origem HTTPS com nome de domínio e confiança do sistema, pois a PWA não tem acesso ao certificado apresentado.

## Clientes, OCR e redundância

- A PWA é servida pelo Hub e pode ser instalada pelo navegador. Use **Manter offline** para guardar um documento e **Offline** para acessá-lo sem conexão.
- O app iOS/Android usa o bundle `dev.barreto.arquivoteca`. Instale com `npm ci --prefix mobile` e gere uma build de desenvolvimento Expo com o módulo TLS local. Use o QR Code, um link de convite ou **Avançado**. A câmera captura uma página por envio. PDFs abrem página a página via Poppler. O modo de demonstração pode ser iniciado na tela de pareamento ou com `EXPO_PUBLIC_DEMO_MODE=1`.
- O OCR assíncrono extrai texto de PDFs e usa Tesseract nas imagens. Quando a ferramenta não está disponível, o Hub mantém o arquivo e indexa os metadados. A busca usa FTS5.
- A redundância está desligada por padrão. Habilite o adaptador `dry_run` para inspecionar a fila. Para cópias externas, configure um remoto `crypt` no rclone, disponibilize a configuração ao usuário de serviço e selecione o adaptador `rclone`. O worker copia blobs. Banco SQLite, configurações e dispositivos exigem backup próprio para restaurar uma instalação completa.
- Se habilitar `ARQUIVOTECA_DEMO_MODE=1` no Hub, use um diretório de dados separado para a demonstração, pois esse perfil permite sessões sem convite.

## Verificação local

```sh
npm ci --prefix mobile
npm run lint:hygiene
npm run typecheck
npm run build
npm run build:mobile
npm test
npm run verify:vector
```

O [workflow mobile](.github/workflows/release-mobile.yml) gera builds assinadas sob acionamento manual, após configurar o projeto EAS e as credenciais de build. Consulte [Privacidade](PRIVACY_POLICY.md), [Contribuição](CONTRIBUTING.md) e [Licenças de terceiros](THIRD-PARTY-NOTICES.md).
