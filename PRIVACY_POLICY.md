# Política de privacidade do Arquivoteca

O Arquivoteca é um app gratuito e de código aberto operado no servidor escolhido por você. O projeto não recebe seus documentos, não inclui anúncios e não envia telemetria de uso.

## Dados tratados

- O servidor guarda arquivos, versões, texto extraído por OCR, nomes, pastas, tags, links compartilhados e metadados dos aparelhos autorizados.
- O OCR é executado no Homelab. O app pede acesso à câmera quando você abre o leitor de QR Code ou a digitalização. A foto enviada para digitalização entra na sua biblioteca e na fila OCR.
- O servidor guarda o hash SHA-256 do token de cada aparelho. No mobile, o token é guardado no Keychain do iOS ou no armazenamento seguro do Android. A PWA guarda sua sessão no armazenamento local do navegador.
- Arquivos marcados para uso offline permanecem no aparelho até você usar **Liberar espaço local** ou sair da sessão. O modo de demonstração dos clientes usa conteúdo de exemplo e pode funcionar sem servidor.

## Compartilhamento, rede e retenção

O operador do Homelab decide quem pode acessar os arquivos e por quanto tempo. Links temporários dão acesso a quem tem a URL e, quando configurada, a senha. Tailscale ou o Headscale do operador roteam a conexão, conforme o modo escolhido. Se o operador habilitar a redundância via rclone, o provedor externo configurado recebe cópias dos blobs, cifradas quando o destino usa um remoto `crypt`.

O operador pode revogar aparelhos e links, restaurar itens da lixeira ou excluir documentos. A exclusão de cópias no provedor externo depende da configuração e da política de retenção do operador.

Perguntas sobre uma instalação devem ser dirigidas ao operador do servidor. Para questões sobre o projeto, use os canais públicos do repositório sem incluir documentos, tokens ou URLs privadas.
