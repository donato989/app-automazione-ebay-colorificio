# app-automazione-ebay-colorificio

App per gestire le inserzioni eBay del Colorificio Top Color: catalogo, testi scritti con l'AI, prezzi, pubblicazione diretta su eBay, ordini e analisi.

## Struttura

- `app/` — l'app (una pagina HTML usata come artifact su claude.ai)
  - `part1.html` — stili e struttura della pagina
  - `tpl.html` — il modello HTML predefinito della descrizione eBay
  - `part2.html` — tutto il codice JavaScript
  - `build.sh` — unisce le tre parti in `topcolor-inserzioni.html`
- `ponte/` — il «ponte»: un Cloudflare Worker (server MCP) che parla con le API di eBay
  - `src/index.js` — il codice
  - `build.sh` — crea `dist/ponte-ebay.js`, il file unico da incollare su Cloudflare

## Segreti

Le chiavi eBay (App ID, Cert ID, RuName), la password del ponte e gli eventuali token (WooCommerce, Telegram) stanno **solo** nei Secrets del Worker su Cloudflare. Non vanno mai scritti in questo repository.
