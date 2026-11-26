# Capturas reais do Arquivoteca

As imagens correspondem à PWA Arquivoteca 0.1.0, compilada no commit `e6081111df7755ca668d8d5f866d36df98269bbc` e capturada pelo navegador T3 em uma aba anônima de 1440 × 920. O bundle web servido foi `index-BdEbFQHG.js`. Os PNGs foram salvos pelo navegador. O [manifesto](manifest.json) traz a plataforma, o texto alternativo e a legenda de cada captura para o Portal da Suite.

## Reproduzir

Use Node.js 22.13 ou posterior, npm, ImageMagick e Tesseract com o idioma `eng`. Execute os comandos a partir da raiz do repositório.

```sh
npm ci
npm run build
npm run build:legacy
node scripts/preview-screenshots.mjs
```

O script gera um recibo sintético e inicializa o Hub real com uma biblioteca temporária em loopback. Ele imprime o endereço local e o caminho do PNG para upload. Em macOS usa Arial, e em Linux busca DejaVu Sans. Para usar outra fonte, informe o caminho em `ARQUIVOTECA_FIXTURE_FONT`.

1. Abra o endereço em uma aba anônima do Preview T3, entre em **Modo Demonstração** e abra **Guia de inventário.md**.
2. Em **Recibos**, use **Enviar** com o PNG gerado. O servidor de teste acrescenta 2,5 segundos ao recebimento do chunk para que seja possível capturar a indicação de progresso. Os dados passam pela API real de upload e pelo worker OCR.
3. Após o processamento, procure por `hemerocallis`. O termo está no corpo do recibo, cuja prévia aparece em **Visualizar**. A aba **OCR & Tags** mostra o motor `tesseract(eng)` e o texto extraído.
4. Limpe a busca, volte a **Todos os arquivos**, abra **Contrato de manutenção.md**, marque **Manter offline** e abra **Versões**.
5. Na aba **Compartilhar** do contrato, crie um link temporário com uma senha de teste. Saia da aba e volte a ela para que a interface mostre o compartilhamento ativo sem exibir a URL. Revogue o compartilhamento ao concluir.
6. No **Painel do Homelab**, abra **Redundância Nuvem** para ver a fila com o adaptador `dry_run`. Finalize o servidor com Ctrl+C para limpar a biblioteca temporária.

## Telas pendentes

- Prévia inline de PDF e restauração de itens da lixeira têm testes do Hub, mas ficaram fora da galeria.
- Aprovação por QR, acesso de amigo por Tailscale ou Headscale e redundância em nuvem aguardam registro em uma infraestrutura de teste. A captura de compartilhamento mostra somente o link temporário local. A captura da fila corresponde ao `dry_run`.
- Scanner, QR, pinagem TLS de LAN e uso offline nos apps iOS e Android aguardam captura e teste em dispositivo.
