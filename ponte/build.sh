#!/bin/sh
# Crea il file unico da incollare nell'editor di Cloudflare (Workers › ponte-ebay-topcolor › Modifica codice).
cd "$(dirname "$0")" && npx esbuild src/index.js --bundle --format=esm --platform=browser --external:cloudflare:workers --outfile=dist/ponte-ebay.js
