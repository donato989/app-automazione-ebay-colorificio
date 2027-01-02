// Ponte eBay del Colorificio Top Color
// Un server MCP (connettore per Claude) che pubblica e aggiorna le inserzioni
// su eBay.it con la Sell Inventory API. Gira come Cloudflare Worker.
//
// Variabili segrete da impostare nel Worker (Impostazioni → Variabili e segreti):
//   EBAY_CLIENT_ID      App ID (Client ID) dell'applicazione eBay, Production
//   EBAY_CLIENT_SECRET  Cert ID (Client Secret)
//   EBAY_RUNAME         RuName (eBay Redirect URL name)
//   PASSWORD            Password scelta da te per collegare Claude e eBay
// Facoltative, per leggere i prodotti da WooCommerce:
//   WC_URL              Indirizzo del sito, es. https://www.topcolorstore.com
//   WC_KEY / WC_SECRET  Chiavi REST API di WooCommerce (solo lettura)
// Facoltative, per gli avvisi su Telegram (ordini nuovi, scorte basse):
//   TELEGRAM_TOKEN      Token del bot creato con @BotFather
//   TELEGRAM_CHAT_ID    Il tuo ID chat (te lo dà @userinfobot)
// Per gli avvisi automatici aggiungi un Cron Trigger al Worker: */15 * * * *
// Associazione KV obbligatoria: OAUTH_KV

import { OAuthProvider } from '@cloudflare/workers-oauth-provider';

const MARKET = 'EBAY_IT';
const API = 'https://api.ebay.com';
const AUTH = 'https://auth.ebay.com/oauth2/authorize';
const SCOPES = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.account',
  'https://api.ebay.com/oauth/api_scope/sell.fulfillment',
  'https://api.ebay.com/oauth/api_scope/sell.marketing',
].join(' ');
const VERSION = '1.21.0';

/* GetMyMessages restituisce 25 intestazioni per pagina se non si chiede altro: leggo tutte le pagine (200 per pagina) */
async function msgHeads(env, folder, start, end, maxPages = 10) {
  const out = [];
  for (let pg = 1; pg <= maxPages; pg++) {
    const { x } = await trading(env, 'GetMyMessages', `<DetailLevel>ReturnHeaders</DetailLevel><FolderID>${folder}</FolderID><StartTime>${start.toISOString()}</StartTime><EndTime>${end.toISOString()}</EndTime><Pagination><EntriesPerPage>200</EntriesPerPage><PageNumber>${pg}</PageNumber></Pagination>`);
    const got = xall((x.match(/<Messages>[\s\S]*<\/Messages>/) || [''])[0], 'Message');
    out.push(...got);
    const tp = parseInt(xone(x, 'TotalNumberOfPages') || '0', 10);
    if (got.length < 200 || (tp && pg >= tp)) break;
  }
  return out;
}

/* ---------------- utilità ---------------- */
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const html = (body, status = 200, headers) => {
  const h = new Headers(headers || {});
  h.set('Content-Type', 'text/html; charset=utf-8');
  h.set('X-Frame-Options', 'DENY');
  h.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'");
  return new Response(page(body), { status, headers: h });
};
const page = (body) => `<!doctype html><html lang="it"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ponte eBay Top Color</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:520px;margin:40px auto;padding:0 16px;color:#1d1a18;background:#f6f4f2}
h1{font-size:22px}.box{background:#fff;border:1px solid #e2dcd7;border-radius:12px;padding:20px}
input{font:inherit;width:100%;padding:10px;border:1px solid #cbc2bb;border-radius:8px;box-sizing:border-box;margin:6px 0 14px}
button{font:inherit;font-weight:600;padding:10px 18px;border-radius:8px;border:0;background:#d4002c;color:#fff;cursor:pointer}
button.no{background:#e2dcd7;color:#1d1a18}.ok{color:#1f7a3a}.bad{color:#b4231a}small{color:#6d655f}</style>
<div class="box">${body}</div></html>`;

function sameText(a, b) {
  // confronto a tempo costante
  const x = new TextEncoder().encode(String(a || ''));
  const y = new TextEncoder().encode(String(b || ''));
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0 && x.length > 0;
}
async function tooManyTries(env, req) {
  const ip = req.headers.get('CF-Connecting-IP') || 'x';
  const k = 'tries:' + ip;
  const n = parseInt((await env.OAUTH_KV.get(k)) || '0', 10);
  return { blocked: n >= 8, fail: () => env.OAUTH_KV.put(k, String(n + 1), { expirationTtl: 3600 }) };
}
function checkEnv(env) {
  const miss = ['EBAY_CLIENT_ID', 'EBAY_CLIENT_SECRET', 'EBAY_RUNAME', 'PASSWORD'].filter((k) => !env[k]);
  if (!env.OAUTH_KV) miss.push('associazione KV «OAUTH_KV»');
  return miss;
}

/* ---------------- token eBay ---------------- */
const basic = (env) => 'Basic ' + btoa(env.EBAY_CLIENT_ID + ':' + env.EBAY_CLIENT_SECRET);
async function tokenCall(env, form) {
  const r = await fetch(API + '/identity/v1/oauth2/token', {
    method: 'POST',
    headers: { Authorization: basic(env), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('eBay ha rifiutato il token: ' + (j.error_description || j.error || r.status));
  return j;
}
async function userToken(env) {
  const cached = await env.OAUTH_KV.get('ebay:access');
  if (cached) return cached;
  const refresh = await env.OAUTH_KV.get('ebay:refresh');
  if (!refresh) throw new Error('eBay non è ancora collegato. Apri l\'indirizzo del ponte nel browser e premi «Collega eBay».');
  const j = await tokenCall(env, { grant_type: 'refresh_token', refresh_token: refresh, scope: SCOPES });
  await env.OAUTH_KV.put('ebay:access', j.access_token, { expirationTtl: Math.max(60, (j.expires_in || 7200) - 300) });
  return j.access_token;
}
async function appToken(env) {
  const cached = await env.OAUTH_KV.get('ebay:app');
  if (cached) return cached;
  const j = await tokenCall(env, { grant_type: 'client_credentials', scope: 'https://api.ebay.com/oauth/api_scope' });
  await env.OAUTH_KV.put('ebay:app', j.access_token, { expirationTtl: Math.max(60, (j.expires_in || 7200) - 300) });
  return j.access_token;
}

class EbayError extends Error {
  constructor(status, body) {
    let errs = (body && (body.errors || body.warnings)) || [];
    // le chiamate «bulk» quando falliscono tutte rispondono 400 con gli errori dentro «responses»
    if (!errs.length && body && Array.isArray(body.responses)) {
      const bad = body.responses.filter((x) => x.statusCode >= 300 && x.errors && x.errors.length);
      if (bad.length) errs = bad[0].errors.map((e) => ({ ...e, message: (bad[0].sku ? 'SKU ' + bad[0].sku + ': ' : '') + (e.message || '') + (bad.length > 1 ? ' (e altre ' + (bad.length - 1) + ')' : '') }));
    }
    const msg = errs.length
      ? errs.map((e) => (e.message || '') + (e.longMessage && e.longMessage !== e.message ? ' — ' + e.longMessage : '') + (e.parameters ? ' [' + e.parameters.map((p) => p.name + '=' + p.value).join(', ') + ']' : '')).join(' | ')
      : 'HTTP ' + status;
    super(msg);
    this.status = status;
  }
}
async function ebay(env, method, path, body, opt = {}) {
  const token = opt.app ? await appToken(env) : await userToken(env);
  const headers = {
    Authorization: 'Bearer ' + token,
    'Accept-Language': 'it-IT',
    'Content-Language': 'it-IT',
    'X-EBAY-C-MARKETPLACE-ID': MARKET,
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401 && !opt.retried) {
    await env.OAUTH_KV.delete(opt.app ? 'ebay:app' : 'ebay:access');
    return ebay(env, method, path, body, { ...opt, retried: true });
  }
  const text = await r.text();
  let j = null;
  try { j = text ? JSON.parse(text) : null; } catch { j = { raw: text.slice(0, 500) }; }
  // le chiamate «bulk» rispondono 400 anche quando ogni riga ha il suo esito: le righe le controlla chi chiama
  if (!r.ok && !(opt.ok404 && r.status === 404) && !(opt.bulk && r.status < 500 && j && Array.isArray(j.responses))) throw new EbayError(r.status, j);
  if (opt.headers) return { body: j, location: r.headers.get('Location') || '' };
  return r.status === 404 ? null : j;
}
const enc = encodeURIComponent;

/* ---------------- impostazioni salvate ---------------- */
async function getConf(env) {
  try { return JSON.parse((await env.OAUTH_KV.get('conf')) || '{}'); } catch { return {}; }
}

/* ---------------- logica eBay ---------------- */
// eBay accetta al massimo 4000 caratteri nella descrizione del singolo articolo: lì va il testo semplice,
// la descrizione HTML completa va nell'offerta (o nel gruppo, per le varianti)
function testoBreve(html, alt) {
  return String(html || '').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim().slice(0, 3900) || alt;
}

function aspectsOf(specs, extra) {
  const a = {};
  Object.entries(specs || {}).forEach(([k, v]) => {
    if (v == null || v === '') return;
    a[k] = (Array.isArray(v) ? v : [v]).map((x) => String(x).slice(0, 65));
  });
  Object.entries(extra || {}).forEach(([k, v]) => { a[k] = [String(v).slice(0, 65)]; });
  return a;
}
function regOut(itemX) {
  const r = (String(itemX || '').match(/<Regulatory>[\s\S]*?<\/Regulatory>/) || [''])[0];
  const one = (blk) => {
    if (!blk) return null;
    const o = { nome: xone(blk, 'CompanyName'), indirizzo: [xone(blk, 'Street1'), xone(blk, 'Street2')].filter(Boolean).join(', '), citta: xone(blk, 'CityName'), cap: xone(blk, 'PostalCode'), provincia: xone(blk, 'StateOrProvince'), paese: xone(blk, 'Country'), email: xone(blk, 'Email'), telefono: xone(blk, 'Phone'), sito: xone(blk, 'ContactURL') };
    return o.nome ? o : null;
  };
  const man = (r.match(/<Manufacturer>[\s\S]*?<\/Manufacturer>/) || [''])[0];
  const rp = (r.match(/<ResponsiblePerson>[\s\S]*?<\/ResponsiblePerson>/) || [''])[0];
  return { produttore: one(man), responsabile_ue: one(rp) };
}
function regulatoryOf(p) {
  const m = p.produttore;
  if (!m || !m.nome) return undefined;
  const mf = {
    companyName: m.nome, addressLine1: m.indirizzo, city: m.citta, postalCode: m.cap,
    stateOrProvince: m.provincia, country: m.paese || 'IT', email: m.email, phone: m.telefono, contactUrl: m.sito,
  };
  Object.keys(mf).forEach((k) => { if (!mf[k]) delete mf[k]; });
  return { manufacturer: mf };
}
async function policiesOf(env, p) {
  const c = await getConf(env);
  const pol = {
    fulfillmentPolicyId: p.policy_spedizione || c.fulfillmentPolicyId,
    paymentPolicyId: p.policy_pagamento || c.paymentPolicyId,
    returnPolicyId: p.policy_reso || c.returnPolicyId,
  };
  const loc = p.sede || c.merchantLocationKey;
  const miss = [];
  if (!pol.fulfillmentPolicyId) miss.push('policy di spedizione');
  if (!pol.paymentPolicyId) miss.push('policy di pagamento');
  if (!pol.returnPolicyId) miss.push('policy di reso');
  if (!loc) miss.push('sede di spedizione');
  if (miss.length) throw new Error('Mancano: ' + miss.join(', ') + '. Usa lo strumento «configura» (o «prepara_sede» per la sede).');
  return { pol, loc };
}
async function offerFor(env, sku) {
  const j = await ebay(env, 'GET', `/sell/inventory/v1/offer?sku=${enc(sku)}&marketplace_id=${MARKET}`, undefined, { ok404: true });
  return j && j.offers && j.offers.length ? j.offers[0] : null;
}
async function upsertOffer(env, sku, data) {
  const ex = await offerFor(env, sku);
  if (ex) {
    await ebay(env, 'PUT', `/sell/inventory/v1/offer/${enc(ex.offerId)}`, data);
    return { offerId: ex.offerId, status: ex.status, listingId: ex.listing && ex.listing.listingId };
  }
  const j = await ebay(env, 'POST', '/sell/inventory/v1/offer', { sku, marketplaceId: MARKET, format: 'FIXED_PRICE', ...data });
  return { offerId: j.offerId, status: 'UNPUBLISHED' };
}
const money = (v) => ({ value: Number(v).toFixed(2), currency: 'EUR' });

async function pubblica(env, p) {
  if (!p.sku) throw new Error('Serve lo SKU (codice) del prodotto.');
  if (!p.titolo || p.titolo.length > 80) throw new Error('Il titolo manca o supera 80 caratteri.');
  if (!p.categoria_id) throw new Error('Serve l\'ID categoria eBay. Usa «cerca_categoria».');
  const foto = (p.foto || []).filter((u) => /^https:\/\//i.test(u));
  if (!foto.length) throw new Error('Serve almeno un link https della foto.');
  const { pol, loc } = await policiesOf(env, p);
  const varianti = Array.isArray(p.varianti) ? p.varianti.filter((v) => v && (v.valore || (v.aspetti && typeof v.aspetti === 'object'))) : [];
  if (varianti.length > 250) throw new Error('eBay accetta al massimo 250 varianti per inserzione (qui sono ' + varianti.length + ').');
  const offerBase = {
    categoryId: String(p.categoria_id),
    listingDescription: p.descrizione_html,
    listingPolicies: pol,
    merchantLocationKey: loc,
    listingDuration: 'GTC',
  };
  const reg = regulatoryOf(p);
  if (reg) offerBase.regulatory = reg;
  const po = p.proposte;
  if (po && po.attiva && !(Array.isArray(p.varianti) && p.varianti.length)) {
    const bt = { bestOfferEnabled: true };
    if (po.accetta_da > 0) bt.autoAcceptPrice = money(po.accetta_da);
    if (po.rifiuta_sotto > 0) bt.autoDeclinePrice = money(po.rifiuta_sotto);
    offerBase.listingPolicies = { ...offerBase.listingPolicies, bestOfferTerms: bt };
  } else if (po && po.attiva === false) offerBase.listingPolicies = { ...offerBase.listingPolicies, bestOfferTerms: { bestOfferEnabled: false } };
  if (p.categoria_negozio) offerBase.storeCategoryNames = ['/' + String(p.categoria_negozio).replace(/^\/+/, '')];
  const condition = p.condizione || 'NEW';

  if (!varianti.length) {
    if (p.prezzo == null) throw new Error('Manca il prezzo.');
    const product = { title: p.titolo, description: testoBreve(p.descrizione_html, p.titolo), imageUrls: foto.slice(0, 24), aspects: aspectsOf(p.specifiche) };
    if (p.marca) product.brand = p.marca;
    product.ean = [p.ean && /^\d{8,14}$/.test(p.ean) ? p.ean : 'Non applicabile'];
    await ebay(env, 'PUT', `/sell/inventory/v1/inventory_item/${enc(p.sku)}`, {
      condition, product, availability: { shipToLocationAvailability: { quantity: Math.max(0, parseInt(p.quantita || 0, 10)) } },
    });
    const off = await upsertOffer(env, p.sku, { ...offerBase, availableQuantity: Math.max(0, parseInt(p.quantita || 0, 10)), pricingSummary: { price: money(p.prezzo) } });
    if (off.status === 'PUBLISHED') return { esito: 'aggiornata', sku: p.sku, offerId: off.offerId, listingId: off.listingId, link: off.listingId ? 'https://www.ebay.it/itm/' + off.listingId : undefined };
    const pub = await ebay(env, 'POST', `/sell/inventory/v1/offer/${enc(off.offerId)}/publish`, {});
    return { esito: 'pubblicata', sku: p.sku, offerId: off.offerId, listingId: pub.listingId, link: 'https://www.ebay.it/itm/' + pub.listingId, avvisi: pub.warnings };
  }

  // inserzione con varianti (una o più dimensioni, es. Colore e Formato)
  const nomi = Array.isArray(p.nomi_varianti) && p.nomi_varianti.length ? p.nomi_varianti.map(String) : [p.nome_variante || 'Colore'];
  const aspOf = (v) => {
    if (v.aspetti && typeof v.aspetti === 'object') return v.aspetti;
    const parts = String(v.valore).split(' / ');
    const o = {};
    nomi.forEach((n, i) => { o[n] = nomi.length === 1 ? String(v.valore) : parts[i] || ''; });
    return o;
  };
  varianti.forEach((v) => { const a = aspOf(v); nomi.forEach((n) => { if (!String(a[n] || '').trim()) throw new Error('Alla variante «' + (v.valore || JSON.stringify(a)) + '» manca il valore di «' + n + '».'); }); });
  const vname = (v) => nomi.map((n) => aspOf(v)[n]).join(' / ');
  const common = aspectsOf(p.specifiche);
  nomi.forEach((n) => delete common[n]);
  // le varianti vanno su eBay a gruppi di 25 (funzioni «bulk»): così anche 200+ colori restano
  // dentro il limite di chiamate di Cloudflare (50 per volta con il piano gratuito)
  const rows = varianti.map((v, i) => {
    const prezzo = v.prezzo != null ? v.prezzo : p.prezzo;
    if (prezzo == null) throw new Error('Manca il prezzo della variante «' + vname(v) + '».');
    const sku = v.sku || p.sku + '-' + (i + 1);
    const qty = Math.max(0, parseInt(v.quantita || 0, 10));
    const vfoto = [v.foto, ...foto].filter((u) => u && /^https:\/\//i.test(u)).slice(0, 24);
    return {
      v, sku, qty, prezzo,
      item: {
        sku, locale: 'it_IT', condition,
        product: { title: p.titolo, description: testoBreve(p.descrizione_html, p.titolo), imageUrls: vfoto, aspects: { ...common, ...Object.fromEntries(nomi.map((n) => [n, [String(aspOf(v)[n]).slice(0, 65)]])) }, ...(p.marca ? { brand: p.marca } : {}), ean: [/^\d{8,14}$/.test(String(v.ean || '')) ? String(v.ean) : 'Non applicabile'] },
        availability: { shipToLocationAvailability: { quantity: qty } },
      },
    };
  });
  const skus = rows.map((r) => r.sku);
  const nameOf = (sku) => { const r = rows.find((x) => x.sku === sku); return r ? vname(r.v) : sku; };
  const errOf = (x) => (x.errors || []).map((e) => e.message + (e.parameters ? ' [' + e.parameters.map((q) => q.name + '=' + q.value).join(', ') + ']' : '')).join(' | ');
  const chunks = (list) => { const out = []; for (let i = 0; i < list.length; i += 25) out.push(list.slice(i, i + 25)); return out; };
  const inPool = async (list, fn) => { const out = []; for (let i = 0; i < list.length; i += 3) out.push(...(await Promise.all(list.slice(i, i + 3).map(fn)))); return out; };
  // 1) articoli
  await inPool(chunks(rows), async (ch) => {
    const j = await ebay(env, 'POST', '/sell/inventory/v1/bulk_create_or_replace_inventory_item', { requests: ch.map((r) => r.item) }, { bulk: true });
    const bad = (j.responses || []).filter((x) => x.statusCode >= 300);
    if (bad.length) throw new Error('Variante «' + nameOf(bad[0].sku) + '»: ' + errOf(bad[0]) + (bad.length > 1 ? ' (e altre ' + (bad.length - 1) + ')' : ''));
  });
  // 2) offerte: quelle nuove in blocco; quelle che esistono già le aggiorno
  const esistenti = [];
  await inPool(chunks(rows), async (ch) => {
    const j = await ebay(env, 'POST', '/sell/inventory/v1/bulk_create_offer', {
      requests: ch.map((r) => ({ sku: r.sku, marketplaceId: MARKET, format: 'FIXED_PRICE', ...offerBase, availableQuantity: r.qty, pricingSummary: { price: money(r.prezzo) } })),
    }, { bulk: true });
    for (const x of j.responses || []) {
      if (x.statusCode < 300) continue;
      const ex = (x.errors || []).find((e) => e.errorId === 25002 || /already exists/i.test(e.message || ''));
      if (!ex) throw new Error('Variante «' + nameOf(x.sku) + '»: ' + errOf(x));
      const par = (ex.parameters || []).find((q) => q.name === 'offerId');
      esistenti.push({ row: rows.find((r) => r.sku === x.sku), offerId: par ? par.value : null });
    }
  });
  if (esistenti.length) {
    for (const e of esistenti) if (!e.offerId) { const o = await offerFor(env, e.row.sku); if (o) e.offerId = o.offerId; }
    if (esistenti.length <= 10) {
      for (const e of esistenti) if (e.offerId) await ebay(env, 'PUT', `/sell/inventory/v1/offer/${enc(e.offerId)}`, { ...offerBase, availableQuantity: e.row.qty, pricingSummary: { price: money(e.row.prezzo) } });
    } else {
      for (const ch of chunks(esistenti.filter((e) => e.offerId))) {
        const j = await ebay(env, 'POST', '/sell/inventory/v1/bulk_update_price_quantity', {
          requests: ch.map((e) => ({ sku: e.row.sku, shipToLocationAvailability: { quantity: e.row.qty }, offers: [{ offerId: e.offerId, availableQuantity: e.row.qty, price: money(e.row.prezzo) }] })),
        }, { bulk: true });
        const bad = (j.responses || []).filter((x) => x.statusCode >= 300);
        if (bad.length) throw new Error('Variante «' + nameOf(bad[0].sku) + '»: ' + errOf(bad[0]) + (bad.length > 1 ? ' (e altre ' + (bad.length - 1) + ')' : ''));
      }
    }
  }
  const group = p.sku;
  await ebay(env, 'PUT', `/sell/inventory/v1/inventory_item_group/${enc(group)}`, {
    title: p.titolo, description: p.descrizione_html, imageUrls: foto.slice(0, 24), aspects: common,
    variantSKUs: skus,
    variesBy: { aspectsImageVariesBy: varianti.some((v) => v.foto) ? [nomi[0]] : [], specifications: nomi.map((n) => ({ name: n, values: [...new Set(varianti.map((v) => String(aspOf(v)[n]).slice(0, 65)))] })) },
  });
  const pub = await ebay(env, 'POST', '/sell/inventory/v1/offer/publish_by_inventory_item_group', { inventoryItemGroupKey: group, marketplaceId: MARKET });
  return { esito: 'pubblicata con varianti', sku: group, varianti: skus.length, listingId: pub.listingId, link: pub.listingId ? 'https://www.ebay.it/itm/' + pub.listingId : undefined, avvisi: pub.warnings };
}

/* ---------------- Trading API (inserzioni già online) ---------------- */
const xesc = (v) => String(v ?? '').replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const xdec = (v) => String(v ?? '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const xone = (x, t) => { const m = String(x || '').match(new RegExp('<' + t + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + t + '>')); return m ? xdec(m[1]).trim() : ''; };
const xall = (x, t) => { const out = []; const re = new RegExp('<' + t + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + t + '>', 'g'); let m; while ((m = re.exec(String(x || '')))) out.push(m[1]); return out; };
async function trading(env, call, inner, retried) {
  const token = await userToken(env);
  const r = await fetch(API + '/ws/api.dll', {
    method: 'POST',
    headers: { 'X-EBAY-API-SITEID': '101', 'X-EBAY-API-COMPATIBILITY-LEVEL': '1300', 'X-EBAY-API-CALL-NAME': call, 'X-EBAY-API-IAF-TOKEN': token, 'Content-Type': 'text/xml' },
    body: `<?xml version="1.0" encoding="utf-8"?><${call}Request xmlns="urn:ebay:apis:eBLBaseComponents"><ErrorLanguage>it_IT</ErrorLanguage><WarningLevel>High</WarningLevel>${inner}</${call}Request>`,
  });
  const x = await r.text();
  const ack = xone(x, 'Ack');
  const errs = xall(x, 'Errors').filter((e) => xone(e, 'SeverityCode') === 'Error');
  if (errs.length && /931|932|21917053/.test(errs.map((e) => xone(e, 'ErrorCode')).join(',')) && !retried) {
    await env.OAUTH_KV.delete('ebay:access');
    return trading(env, call, inner, true);
  }
  if (!r.ok || ack === 'Failure') throw new Error(errs.map((e) => xone(e, 'LongMessage') || xone(e, 'ShortMessage')).join(' | ') || 'Errore eBay HTTP ' + r.status);
  return { x, avvisi: xall(x, 'Errors').filter((e) => xone(e, 'SeverityCode') === 'Warning').map((e) => xone(e, 'ShortMessage')) };
}
function parseItem(full) {
  const it = String(full).replace(/<Variations>[\s\S]*<\/Variations>/, '');
  const qty = parseInt(xone(it, 'Quantity') || '0', 10);
  const sold = parseInt(xone(xone(it, 'SellingStatus') ? it.match(/<SellingStatus>[\s\S]*?<\/SellingStatus>/)[0] : '', 'QuantitySold') || '0', 10);
  const vm = String(full).match(/<Variations>[\s\S]*<\/Variations>/);
  const varsX = vm ? xall(vm[0], 'Variation') : [];
  const o = {
    numero: xone(it, 'ItemID'), sku: xone(it, 'SKU'), titolo: xone(it, 'Title'),
    prezzo: parseFloat(xone(it, 'CurrentPrice') || xone(it, 'StartPrice') || '0') || null,
    disponibili: xone(it, 'QuantityAvailable') !== '' ? parseInt(xone(it, 'QuantityAvailable'), 10) : Math.max(0, qty - sold),
    venduti: sold, osservatori: parseInt(xone(it, 'WatchCount') || '0', 10),
    foto: xone(it, 'GalleryURL'), link: xone(it, 'ViewItemURL'),
  };
  const sfm = it.match(/<Storefront>[\s\S]*?<\/Storefront>/);
  if (sfm) o.categoria_negozio_id = xone(sfm[0], 'StoreCategoryID');
  if (varsX.length) {
    o.varianti = varsX.map((v) => {
      const q = parseInt(xone(v, 'Quantity') || '0', 10), s = parseInt(xone(v, 'QuantitySold') || '0', 10);
      const nvl = xall((v.match(/<VariationSpecifics>[\s\S]*?<\/VariationSpecifics>/) || [''])[0], 'NameValueList').map((n) => [xone(n, 'Name'), xone(n, 'Value')]).filter((x) => x[0]);
      return { sku: xone(v, 'SKU'), valore: nvl.map((x) => x[1]).join(' / '), specifiche: Object.fromEntries(nvl), prezzo: parseFloat(xone(v, 'StartPrice') || '0') || null, disponibili: Math.max(0, q - s), venduti: s };
    });
    o.nome_variante = Object.keys(o.varianti[0].specifiche || {}).join(' / ') || 'Variante';
    o.disponibili = o.varianti.reduce((a, v) => a + v.disponibili, 0);
  }
  if (!o.link && o.numero) o.link = 'https://www.ebay.it/itm/' + o.numero;
  return o;
}

const cdata = (v) => '<![CDATA[' + String(v ?? '').split(']]>').join(']]]]><![CDATA[>') + ']]>';

/* ---------------- WooCommerce ---------------- */
const stripTags = (h) => String(h || '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
async function wc(env, path) {
  if (!env.WC_URL || !env.WC_KEY || !env.WC_SECRET) throw new Error('WooCommerce non è configurato nel ponte: mancano WC_URL, WC_KEY e WC_SECRET in Impostazioni → Variabili e segreti del Worker.');
  const base = String(env.WC_URL).replace(/\/+$/, '');
  if (!/^https:\/\//i.test(base)) throw new Error('WC_URL deve iniziare con https://');
  const r = await fetch(base + '/wp-json/wc/v3/' + path, { headers: { Authorization: 'Basic ' + btoa(env.WC_KEY + ':' + env.WC_SECRET), Accept: 'application/json' } });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error('WooCommerce ha risposto ' + r.status + ': ' + ((j && (j.message || j.code)) || ''));
  return { j, total: parseInt(r.headers.get('X-WP-Total') || '0', 10), pages: parseInt(r.headers.get('X-WP-TotalPages') || '1', 10) };
}

/* ---------------- strumenti MCP ---------------- */
const S = (props, required) => ({ type: 'object', properties: props, required: required || [], additionalProperties: false });
const str = (d) => ({ type: 'string', description: d });
const num = (d) => ({ type: 'number', description: d });

const TOOLS = [
  {
    name: 'stato',
    description: 'Controlla se eBay è collegato e mostra le policy (spedizione, pagamento, reso), le sedi di spedizione e le impostazioni salvate. Usalo per primo.',
    inputSchema: S({}),
    annotations: { readOnlyHint: true },
    run: async (env) => {
      const conf = await getConf(env);
      const colleg = !!(await env.OAUTH_KV.get('ebay:refresh'));
      if (!colleg) return { ebay_collegato: false, cosa_fare: 'Apri l\'indirizzo del ponte nel browser e premi «Collega eBay».', impostazioni: conf };
      const [f, pa, r, l] = await Promise.all([
        ebay(env, 'GET', `/sell/account/v1/fulfillment_policy?marketplace_id=${MARKET}`),
        ebay(env, 'GET', `/sell/account/v1/payment_policy?marketplace_id=${MARKET}`),
        ebay(env, 'GET', `/sell/account/v1/return_policy?marketplace_id=${MARKET}`),
        ebay(env, 'GET', '/sell/inventory/v1/location?limit=20'),
      ]);
      let utente = conf.ebayUser || '';
      try { const { x } = await trading(env, 'GetUser', ''); utente = xone(x, 'UserID') || utente; if (utente && utente !== conf.ebayUser) { conf.ebayUser = utente; await env.OAUTH_KV.put('conf', JSON.stringify(conf)); } } catch {}
      return {
        ebay_collegato: true,
        versione_ponte: VERSION,
        utente_ebay: utente,
        impostazioni: conf,
        policy_spedizione: (f.fulfillmentPolicies || []).map((x) => ({ id: x.fulfillmentPolicyId, nome: x.name })),
        policy_pagamento: (pa.paymentPolicies || []).map((x) => ({ id: x.paymentPolicyId, nome: x.name })),
        policy_reso: (r.returnPolicies || []).map((x) => ({ id: x.returnPolicyId, nome: x.name })),
        sedi: (l.locations || []).map((x) => ({ chiave: x.merchantLocationKey, citta: x.location && x.location.address && x.location.address.city })),
      };
    },
  },
  {
    name: 'configura',
    description: 'Salva le policy e la sede da usare per tutte le inserzioni (gli ID si vedono con «stato»).',
    inputSchema: S({ policy_spedizione: str('ID policy di spedizione'), policy_pagamento: str('ID policy di pagamento'), policy_reso: str('ID policy di reso'), sede: str('Chiave della sede di spedizione') }),
    run: async (env, a) => {
      const c = await getConf(env);
      if (a.policy_spedizione) c.fulfillmentPolicyId = String(a.policy_spedizione);
      if (a.policy_pagamento) c.paymentPolicyId = String(a.policy_pagamento);
      if (a.policy_reso) c.returnPolicyId = String(a.policy_reso);
      if (a.sede) c.merchantLocationKey = String(a.sede);
      await env.OAUTH_KV.put('conf', JSON.stringify(c));
      return { salvato: c };
    },
  },
  {
    name: 'prepara_sede',
    description: 'Crea su eBay la sede da cui spedisci (serve una volta sola) e la imposta come predefinita.',
    inputSchema: S({ chiave: str('Nome breve senza spazi, es. negozio'), nome: str('Nome del negozio'), indirizzo: str('Via e numero'), citta: str('Città'), cap: str('CAP'), provincia: str('Sigla provincia, es. SA') }, ['chiave', 'citta', 'cap', 'provincia']),
    run: async (env, a) => {
      const key = String(a.chiave).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 36) || 'negozio';
      const ex = await ebay(env, 'GET', `/sell/inventory/v1/location/${enc(key)}`, undefined, { ok404: true });
      if (!ex) {
        await ebay(env, 'POST', `/sell/inventory/v1/location/${enc(key)}`, {
          name: a.nome || 'Negozio', merchantLocationStatus: 'ENABLED', locationTypes: ['WAREHOUSE'],
          location: { address: { addressLine1: a.indirizzo, city: a.citta, postalCode: a.cap, stateOrProvince: a.provincia, country: 'IT' } },
        });
      }
      const c = await getConf(env);
      c.merchantLocationKey = key;
      await env.OAUTH_KV.put('conf', JSON.stringify(c));
      return { sede: key, creata: !ex };
    },
  },
  {
    name: 'cerca_categoria',
    description: 'Trova le categorie eBay.it giuste per un prodotto (con il loro ID) partendo da qualche parola, es. "smalto sintetico legno".',
    inputSchema: S({ parole: str('Parole che descrivono il prodotto') }, ['parole']),
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      const j = await ebay(env, 'GET', `/commerce/taxonomy/v1/category_tree/101/get_category_suggestions?q=${enc(a.parole)}`, undefined, { app: true });
      return (j.categorySuggestions || []).slice(0, 8).map((s) => ({
        id: s.category.categoryId, nome: s.category.categoryName,
        percorso: (s.categoryTreeNodeAncestors || []).map((x) => x.categoryName).reverse().join(' > '),
      }));
    },
  },
  {
    name: 'specifiche_categoria',
    description: 'Elenca le specifiche (aspetti) che eBay chiede per una categoria: obbligatorie e consigliate, con i valori ammessi più comuni.',
    inputSchema: S({ categoria_id: str('ID categoria eBay') }, ['categoria_id']),
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      const j = await ebay(env, 'GET', `/commerce/taxonomy/v1/category_tree/101/get_item_aspects_for_category?category_id=${enc(a.categoria_id)}`, undefined, { app: true });
      return (j.aspects || []).filter((x) => x.aspectConstraint && (x.aspectConstraint.aspectRequired || x.aspectConstraint.aspectUsage === 'RECOMMENDED')).slice(0, 30).map((x) => ({
        nome: x.localizedAspectName, obbligatoria: !!x.aspectConstraint.aspectRequired,
        valori_esempio: (x.aspectValues || []).slice(0, 15).map((v) => v.localizedValue),
      }));
    },
  },
  {
    name: 'pubblica_inserzione',
    description: 'Crea o aggiorna un\'inserzione su eBay.it a prezzo fisso e la mette online. Se lo SKU esiste già aggiorna l\'inserzione invece di crearne un\'altra. Con «varianti» crea un\'unica inserzione con più colori o formati.',
    inputSchema: S({
      sku: str('Codice univoco del prodotto (per le varianti: codice del prodotto padre)'),
      titolo: str('Titolo, massimo 80 caratteri'),
      descrizione_html: str('Descrizione completa in HTML'),
      categoria_id: str('ID categoria eBay.it'),
      prezzo: num('Prezzo in euro (per le varianti: prezzo di base)'),
      quantita: num('Quantità disponibile (senza varianti)'),
      foto: { type: 'array', items: { type: 'string' }, description: 'Link https delle foto, la prima è la principale' },
      marca: str('Marca'),
      ean: str('Codice EAN'),
      condizione: str('NEW (predefinito) oppure NEW_OTHER'),
      categoria_negozio: str('Categoria del negozio eBay, es. Verniciatura (per sottocategorie: Verniciatura/Fondi)'),
      proposte: S({ attiva: { type: 'boolean' }, accetta_da: num('Accetta in automatico le offerte da questo prezzo in su'), rifiuta_sotto: num('Rifiuta in automatico sotto questo prezzo') }),
      specifiche: { type: 'object', additionalProperties: { type: 'string' }, description: 'Specifiche dell\'oggetto, es. {"Marca":"…","Volume":"750 ml"}' },
      produttore: S({ nome: str(''), indirizzo: str(''), citta: str(''), cap: str(''), provincia: str(''), paese: str('Codice paese, es. IT'), email: str(''), telefono: str(''), sito: str('') }),
      nome_variante: str('Nome della variante, es. Colore (una sola dimensione)'),
      nomi_varianti: { type: 'array', items: { type: 'string' }, description: 'Per varianti su più dimensioni, es. ["Colore","Formato"]' },
      varianti: { type: 'array', items: S({ valore: str('es. Rosso RAL 3020'), aspetti: { type: 'object', additionalProperties: { type: 'string' }, description: 'Valori per dimensione, es. {"Colore":"Rosso","Formato":"400 ml"}' }, sku: str(''), quantita: num(''), prezzo: num(''), foto: str('link https'), ean: str('EAN del singolo colore, se c\'è') }) },
      policy_spedizione: str('ID policy (vuoto = quella configurata)'),
      policy_pagamento: str('ID policy (vuoto = quella configurata)'),
      policy_reso: str('ID policy (vuoto = quella configurata)'),
      sede: str('Chiave sede (vuoto = quella configurata)'),
    }, ['sku', 'titolo', 'descrizione_html', 'categoria_id', 'foto']),
    annotations: { destructiveHint: false, openWorldHint: true },
    run: pubblica,
  },
  {
    name: 'aggiorna_prezzo_quantita',
    description: 'Cambia prezzo e/o quantità di inserzioni già create con questo ponte, anche molte insieme (fino a 25 SKU per volta).',
    inputSchema: S({ articoli: { type: 'array', items: S({ sku: str(''), prezzo: num(''), quantita: num('') }, ['sku']) } }, ['articoli']),
    run: async (env, a) => {
      const list = (a.articoli || []).slice(0, 25);
      const requests = [];
      for (const it of list) {
        const off = await offerFor(env, it.sku);
        const r = { sku: it.sku };
        if (it.quantita != null) r.shipToLocationAvailability = { quantity: Math.max(0, parseInt(it.quantita, 10)) };
        if (off && (it.prezzo != null || it.quantita != null)) {
          const o = { offerId: off.offerId };
          if (it.prezzo != null) o.price = money(it.prezzo);
          if (it.quantita != null) o.availableQuantity = Math.max(0, parseInt(it.quantita, 10));
          r.offers = [o];
        }
        requests.push(r);
      }
      const j = await ebay(env, 'POST', '/sell/inventory/v1/bulk_update_price_quantity', { requests });
      return (j.responses || []).map((x) => ({ sku: x.sku, esito: x.statusCode === 200 ? 'ok' : 'errore', errori: (x.errors || []).map((e) => e.message) }));
    },
  },
  {
    name: 'categoria_negozio_varianti',
    description: "Sposta un'inserzione con varianti creata con questo ponte in un'altra categoria del negozio eBay. Lavora 20 varianti per volta: richiamalo con «da» uguale al valore «prossimo» finché «finito» è true; all'ultimo giro aggiorna l'inserzione online.",
    inputSchema: S({ sku: str('SKU del prodotto padre (gruppo)'), categoria_negozio: str('Percorso della categoria, es. Spray/Vernice Spray'), da: num('Da quale variante partire (0 la prima volta)') }, ['sku', 'categoria_negozio']),
    run: async (env, a) => {
      const g = await ebay(env, 'GET', `/sell/inventory/v1/inventory_item_group/${enc(a.sku)}`, undefined, { ok404: true });
      if (!g || !Array.isArray(g.variantSKUs)) throw new Error('Nessuna inserzione con varianti con SKU ' + a.sku + '.');
      const cat = '/' + String(a.categoria_negozio).replace(/^\/+/, '');
      const da = Math.max(0, parseInt(a.da || 0, 10));
      const parte = g.variantSKUs.slice(da, da + 20);
      const KEEP = ['availableQuantity', 'categoryId', 'listingDescription', 'listingPolicies', 'merchantLocationKey', 'pricingSummary', 'quantityLimitPerBuyer', 'tax', 'listingDuration', 'includeCatalogProductDetails', 'hideBuyerDetails', 'lotSize', 'charity', 'regulatory', 'secondaryCategoryId', 'listingStartDate'];
      let fatte = 0;
      await Promise.all(parte.map(async (sku) => {
        const o = await offerFor(env, sku);
        if (!o) return;
        if ((o.storeCategoryNames || []).join() === cat) { fatte++; return; }
        const body = Object.fromEntries(KEEP.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
        body.storeCategoryNames = [cat];
        await ebay(env, 'PUT', `/sell/inventory/v1/offer/${enc(o.offerId)}`, body);
        fatte++;
      }));
      const prossimo = da + parte.length;
      const finito = prossimo >= g.variantSKUs.length;
      let pub = null;
      if (finito) pub = await ebay(env, 'POST', '/sell/inventory/v1/offer/publish_by_inventory_item_group', { inventoryItemGroupKey: a.sku, marketplaceId: MARKET });
      return { aggiornate: fatte, da, prossimo, totale: g.variantSKUs.length, finito, listingId: pub && pub.listingId, avvisi: pub && pub.warnings };
    },
  },
  {
    name: 'leggi_inserzione',
    description: 'Mostra lo stato su eBay di uno SKU: quantità, prezzo, se è online e il link.',
    inputSchema: S({ sku: str('') }, ['sku']),
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      const item = await ebay(env, 'GET', `/sell/inventory/v1/inventory_item/${enc(a.sku)}`, undefined, { ok404: true });
      if (!item) return { trovato: false };
      const off = await offerFor(env, a.sku);
      return {
        trovato: true, titolo: item.product && item.product.title,
        quantita: item.availability && item.availability.shipToLocationAvailability && item.availability.shipToLocationAvailability.quantity,
        prezzo: off && off.pricingSummary && off.pricingSummary.price && off.pricingSummary.price.value,
        stato: off ? off.status : 'senza offerta',
        link: off && off.listing && off.listing.listingId ? 'https://www.ebay.it/itm/' + off.listing.listingId : undefined,
      };
    },
  },
  {
    name: 'elenca_inserzioni',
    description: 'Elenca i prodotti caricati su eBay con questo ponte (SKU, titolo, quantità).',
    inputSchema: S({ pagina: num('Da 0'), }),
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      const off = Math.max(0, parseInt(a.pagina || 0, 10)) * 100;
      const j = await ebay(env, 'GET', `/sell/inventory/v1/inventory_item?limit=100&offset=${off}`);
      return { totale: j.total || 0, articoli: (j.inventoryItems || []).map((x) => ({ sku: x.sku, titolo: x.product && x.product.title, quantita: x.availability && x.availability.shipToLocationAvailability && x.availability.shipToLocationAvailability.quantity })) };
    },
  },
  {
    name: 'ritira_inserzione',
    description: 'Chiude (ritira) da eBay l\'inserzione di uno SKU. Il prodotto resta salvato e si può ripubblicare.',
    inputSchema: S({ sku: str('') }, ['sku']),
    annotations: { destructiveHint: true },
    run: async (env, a) => {
      const off = await offerFor(env, a.sku);
      if (!off) return { esito: 'nessuna inserzione per questo SKU' };
      if (off.status !== 'PUBLISHED') return { esito: 'non era online' };
      await ebay(env, 'POST', `/sell/inventory/v1/offer/${enc(off.offerId)}/withdraw`, {});
      return { esito: 'ritirata', sku: a.sku };
    },
  },
  {
    name: 'inserzioni_negozio',
    description: 'Elenca TUTTE le inserzioni attive del negozio eBay (anche quelle create da Seller Hub o da file): numero oggetto, SKU, titolo, prezzo, quantità disponibile, venduti, osservatori, varianti. 200 per pagina.',
    inputSchema: S({ pagina: num('Pagina, da 1') }),
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      const pg = Math.max(1, parseInt(a.pagina || 1, 10));
      const { x } = await trading(env, 'GetMyeBaySelling', `<ActiveList><Include>true</Include><Pagination><EntriesPerPage>200</EntriesPerPage><PageNumber>${pg}</PageNumber></Pagination></ActiveList><HideVariations>false</HideVariations>`);
      const al = (x.match(/<ActiveList>[\s\S]*<\/ActiveList>/) || [''])[0];
      const items = xall(al, 'Item').map(parseItem);
      return { pagina: pg, pagine_totali: parseInt(xone(al, 'TotalNumberOfPages') || '1', 10), totale: parseInt(xone(al, 'TotalNumberOfEntries') || String(items.length), 10), inserzioni: items };
    },
  },
  {
    name: 'categorie_inserzioni',
    description: 'Per tutte le inserzioni attive dice in quale categoria del negozio eBay si trovano (ID categoria del negozio e categoria eBay). 200 per pagina: molto più veloce che leggerle una alla volta.',
    inputSchema: S({ pagina: num('Pagina, da 1') }),
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      const pg = Math.max(1, parseInt(a.pagina || 1, 10));
      const from = new Date(Date.now() - 864e5).toISOString(), to = new Date(Date.now() + 119 * 864e5).toISOString();
      const { x } = await trading(env, 'GetSellerList', `<EndTimeFrom>${from}</EndTimeFrom><EndTimeTo>${to}</EndTimeTo><GranularityLevel>Fine</GranularityLevel><IncludeVariations>false</IncludeVariations><Pagination><EntriesPerPage>200</EntriesPerPage><PageNumber>${pg}</PageNumber></Pagination><OutputSelector>ItemArray.Item.ItemID</OutputSelector><OutputSelector>ItemArray.Item.Storefront</OutputSelector><OutputSelector>ItemArray.Item.PrimaryCategory.CategoryID</OutputSelector><OutputSelector>ItemArray.Item.SellingStatus.ListingStatus</OutputSelector><OutputSelector>PaginationResult</OutputSelector>`);
      const items = xall(x, 'Item').map((it) => ({ numero: xone(it, 'ItemID'), categoria_negozio_id: xone(it, 'StoreCategoryID') || '', categoria_negozio2_id: (xone(it, 'StoreCategory2ID') || '').replace(/^0$/, ''), categoria_id: xone(it, 'CategoryID') || '', stato: xone(it, 'ListingStatus') || '' })).filter((i) => i.numero && (!i.stato || i.stato === 'Active'));
      return { pagina: pg, pagine_totali: parseInt(xone(x, 'TotalNumberOfPages') || '1', 10), totale: parseInt(xone(x, 'TotalNumberOfEntries') || String(items.length), 10), inserzioni: items };
    },
  },
  {
    name: 'produttori_inserzioni',
    description: 'Per le inserzioni attive legge marca e dati del produttore (GPSR: nome, indirizzo, email...) e della persona responsabile UE, se presenti. 40 per pagina.',
    inputSchema: S({ pagina: num('Pagina, da 1') }),
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      const pg = Math.max(1, parseInt(a.pagina || 1, 10));
      const from = new Date(Date.now() - 864e5).toISOString(), to = new Date(Date.now() + 119 * 864e5).toISOString();
      const { x } = await trading(env, 'GetSellerList', `<EndTimeFrom>${from}</EndTimeFrom><EndTimeTo>${to}</EndTimeTo><GranularityLevel>Coarse</GranularityLevel><Pagination><EntriesPerPage>40</EntriesPerPage><PageNumber>${pg}</PageNumber></Pagination><OutputSelector>ItemArray.Item.ItemID</OutputSelector><OutputSelector>ItemArray.Item.SellingStatus.ListingStatus</OutputSelector><OutputSelector>PaginationResult</OutputSelector>`);
      const ids = xall(x, 'Item').filter((it) => !xone(it, 'ListingStatus') || xone(it, 'ListingStatus') === 'Active').map((it) => xone(it, 'ItemID')).filter(Boolean);
      const items = [], errori = [];
      for (let i = 0; i < ids.length; i += 8) {
        await Promise.all(ids.slice(i, i + 8).map(async (id) => {
          try {
            const { x: gx } = await trading(env, 'GetItem', `<ItemID>${xesc(id)}</ItemID><DetailLevel>ReturnAll</DetailLevel><IncludeItemSpecifics>true</IncludeItemSpecifics><OutputSelector>Item.ItemID</OutputSelector><OutputSelector>Item.ItemSpecifics</OutputSelector><OutputSelector>Item.Regulatory</OutputSelector><OutputSelector>Item.ProductListingDetails</OutputSelector><OutputSelector>Item.Storefront</OutputSelector>`);
            const it = (gx.match(/<Item>[\s\S]*<\/Item>/) || [''])[0].replace(/<Variations>[\s\S]*<\/Variations>/, '');
            const isx = (it.match(/<ItemSpecifics>[\s\S]*?<\/ItemSpecifics>/) || [''])[0];
            let marca = '';
            xall(isx, 'NameValueList').forEach((n) => { if (/^(marca|brand)$/i.test(xone(n, 'Name'))) marca = marca || xone(n, 'Value'); });
            if (!marca) marca = xone((it.match(/<BrandMPN>[\s\S]*?<\/BrandMPN>/) || [''])[0], 'Brand');
            items.push({ numero: id, marca, categoria_negozio_id: xone(it, 'StoreCategoryID') || '', ...regOut(it) });
          } catch (e) { errori.push(id + ': ' + e.message); }
        }));
      }
      return { versione: VERSION, pagina: pg, pagine_totali: parseInt(xone(x, 'TotalNumberOfPages') || '1', 10), totale: parseInt(xone(x, 'TotalNumberOfEntries') || String(ids.length), 10), inserzioni: items, errori };
    },
  },
  {
    name: 'modifica_inserzione_esistente',
    description: 'Cambia prezzo e/o quantità (disponibile) di inserzioni già online create da Seller Hub o da file, usando il numero oggetto. Per una variante indica il suo SKU oppure, se non ha SKU, «variante» con i suoi valori, es. {"Colore":"Rosso"}. Attenzione: quantità 0 su una variante mai venduta la elimina. Per quelle create con questo ponte usa invece aggiorna_prezzo_quantita.',
    inputSchema: S({ articoli: { type: 'array', items: S({ numero: str('Numero oggetto eBay'), sku: str('SKU della variante, se ce l\'ha'), variante: { type: 'object', additionalProperties: { type: 'string' }, description: 'Valori della variante senza SKU, es. {"Colore":"Rosso","Formato":"400 ml"}' }, prezzo: num(''), quantita: num('Quantità disponibile') }, ['numero']) } }, ['articoli']),
    run: async (env, a) => {
      const all = (a.articoli || []).filter((x) => x.prezzo != null || x.quantita != null);
      if (!all.length) throw new Error('Indica almeno un prezzo o una quantità.');
      const bySpec = all.filter((x) => !x.sku && x.variante && typeof x.variante === 'object' && Object.keys(x.variante).length);
      const fatti = [];
      const groups = {};
      bySpec.forEach((x) => { (groups[x.numero] = groups[x.numero] || []).push(x); });
      for (const num of Object.keys(groups)) {
        const vars = groups[num].slice(0, 250).map((x) => `<Variation>${x.prezzo != null ? '<StartPrice>' + Number(x.prezzo).toFixed(2) + '</StartPrice>' : ''}${x.quantita != null ? '<Quantity>' + Math.max(0, parseInt(x.quantita, 10)) + '</Quantity>' : ''}<VariationSpecifics>${Object.entries(x.variante).map(([k, v]) => `<NameValueList><Name>${xesc(k)}</Name><Value>${xesc(v)}</Value></NameValueList>`).join('')}</VariationSpecifics></Variation>`).join('');
        await trading(env, 'ReviseFixedPriceItem', `<Item><ItemID>${xesc(num)}</ItemID><Variations>${vars}</Variations></Item>`);
        groups[num].forEach((x) => fatti.push({ numero: num, variante: x.variante, quantita: x.quantita, prezzo: x.prezzo }));
      }
      const list = all.filter((x) => !bySpec.includes(x)).slice(0, 4);
      if (!list.length) return { esito: 'aggiornate', articoli: fatti };
      const inner = list.map((x) => `<InventoryStatus><ItemID>${xesc(x.numero)}</ItemID>${x.sku ? '<SKU>' + xesc(x.sku) + '</SKU>' : ''}${x.quantita != null ? '<Quantity>' + Math.max(0, parseInt(x.quantita, 10)) + '</Quantity>' : ''}${x.prezzo != null ? '<StartPrice>' + Number(x.prezzo).toFixed(2) + '</StartPrice>' : ''}</InventoryStatus>`).join('');
      const { x, avvisi } = await trading(env, 'ReviseInventoryStatus', inner);
      return { esito: 'aggiornate', articoli: fatti.concat(xall(x, 'InventoryStatus').map((i) => ({ numero: xone(i, 'ItemID'), sku: xone(i, 'SKU'), quantita: xone(i, 'Quantity'), prezzo: xone(i, 'StartPrice') }))), avvisi };
    },
  },
  {
    name: 'leggi_inserzione_ebay',
    description: 'Legge tutto di un\'inserzione già online dal numero oggetto: titolo, descrizione HTML, specifiche, foto, categoria, SKU e varianti.',
    inputSchema: S({ numero: str('Numero oggetto eBay') }, ['numero']),
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      const { x } = await trading(env, 'GetItem', `<ItemID>${xesc(a.numero)}</ItemID><DetailLevel>ReturnAll</DetailLevel><IncludeItemSpecifics>true</IncludeItemSpecifics>`);
      const itemX = (x.match(/<Item>[\s\S]*<\/Item>/) || [''])[0];
      const base = itemX.replace(/<Variations>[\s\S]*<\/Variations>/, '');
      const o = parseItem(itemX);
      const isx = (base.match(/<ItemSpecifics>[\s\S]*?<\/ItemSpecifics>/) || [''])[0];
      o.specifiche = {};
      xall(isx, 'NameValueList').forEach((n) => { const k = xone(n, 'Name'); if (k) o.specifiche[k] = xall(n, 'Value').map(xdec).join(', '); });
      o.descrizione_html = xone(base, 'Description');
      o.categoria_id = xone(xone(base, 'PrimaryCategory') ? base.match(/<PrimaryCategory>[\s\S]*?<\/PrimaryCategory>/)[0] : '', 'CategoryID');
      o.foto = xall((base.match(/<PictureDetails>[\s\S]*?<\/PictureDetails>/) || [''])[0], 'PictureURL').map(xdec);
      Object.assign(o, regOut(base));
      return o;
    },
  },
  {
    name: 'riscrivi_inserzione_esistente',
    description: 'Cambia titolo, descrizione HTML e/o specifiche di un\'inserzione già online (creata da Seller Hub o da file), dal numero oggetto. Le specifiche, se indicate, sostituiscono tutte quelle attuali.',
    inputSchema: S({ numero: str('Numero oggetto eBay'), titolo: str('Nuovo titolo, massimo 80 caratteri'), descrizione_html: str('Nuova descrizione completa in HTML'), specifiche: { type: 'object', additionalProperties: { type: 'string' } }, categoria_negozio_id: str('ID della categoria del negozio eBay'), proposte: S({ attiva: { type: 'boolean' }, accetta_da: num(''), rifiuta_sotto: num('') }) }, ['numero']),
    run: async (env, a) => {
      if (a.titolo && a.titolo.length > 80) throw new Error('Il titolo supera 80 caratteri.');
      let inner = `<ItemID>${xesc(a.numero)}</ItemID>`;
      if (a.titolo) inner += `<Title>${xesc(a.titolo)}</Title>`;
      if (a.descrizione_html) inner += `<Description>${cdata(a.descrizione_html)}</Description>`;
      if (a.specifiche && Object.keys(a.specifiche).length) inner += '<ItemSpecifics>' + Object.entries(a.specifiche).filter(([, v]) => v).map(([k, v]) => `<NameValueList><Name>${xesc(k)}</Name><Value>${xesc(String(v).slice(0, 65))}</Value></NameValueList>`).join('') + '</ItemSpecifics>';
      if (a.categoria_negozio_id && /^\d+$/.test(String(a.categoria_negozio_id))) inner += `<Storefront><StoreCategoryID>${a.categoria_negozio_id}</StoreCategoryID></Storefront>`;
      if (a.proposte && typeof a.proposte.attiva === 'boolean') {
        inner += `<BestOfferDetails><BestOfferEnabled>${a.proposte.attiva}</BestOfferEnabled></BestOfferDetails>`;
        if (a.proposte.attiva && (a.proposte.accetta_da > 0 || a.proposte.rifiuta_sotto > 0)) inner += '<ListingDetails>' + (a.proposte.accetta_da > 0 ? `<BestOfferAutoAcceptPrice currencyID="EUR">${Number(a.proposte.accetta_da).toFixed(2)}</BestOfferAutoAcceptPrice>` : '') + (a.proposte.rifiuta_sotto > 0 ? `<MinimumBestOfferPrice currencyID="EUR">${Number(a.proposte.rifiuta_sotto).toFixed(2)}</MinimumBestOfferPrice>` : '') + '</ListingDetails>';
      }
      if (inner.indexOf('<Title>') < 0 && inner.indexOf('<Description>') < 0 && inner.indexOf('<ItemSpecifics>') < 0 && inner.indexOf('<Storefront>') < 0 && inner.indexOf('<BestOfferDetails>') < 0) throw new Error('Niente da cambiare.');
      const { avvisi } = await trading(env, 'ReviseFixedPriceItem', `<Item>${inner}</Item>`);
      return { esito: 'aggiornata', numero: a.numero, avvisi };
    },
  },
  {
    name: 'categorie_negozio',
    description: 'Elenca le categorie del negozio eBay del venditore (nome, percorso e ID), comprese le sottocategorie.',
    inputSchema: S({}),
    annotations: { readOnlyHint: true },
    run: async (env) => {
      const { x } = await trading(env, 'GetStore', '<CategoryStructureOnly>true</CategoryStructureOnly><LevelLimit>3</LevelLimit>');
      const out = [];
      // scorre i blocchi CustomCategory/ChildCategory di primo livello, poi i figli
      const walk = (blk, path) => {
        const tag = /<(\/?)(CustomCategory|ChildCategory)>/g;
        let depth = 0, start = -1, m;
        while ((m = tag.exec(blk))) {
          if (!m[1]) { if (depth === 0) start = m.index + m[0].length; depth++; continue; }
          depth--;
          if (depth !== 0 || start < 0) continue;
          const inner = blk.slice(start, m.index);
          const firstChild = inner.indexOf('<ChildCategory>');
          const own = firstChild < 0 ? inner : inner.slice(0, firstChild);
          const name = xone(own, 'Name'), id = xone(own, 'CategoryID');
          const p = path ? path + '/' + name : name;
          if (name && !/^(other|altro)$/i.test(name)) out.push({ nome: name, percorso: p, id });
          if (firstChild >= 0) walk(inner.slice(firstChild), p);
          start = -1;
        }
      };
      const cc = (x.match(/<CustomCategories>([\s\S]*)<\/CustomCategories>/) || ['', ''])[1];
      walk(cc, '');
      return { categorie: out };
    },
  },
  {
    name: 'prezzi_concorrenza',
    description: 'Cerca su eBay.it lo stesso prodotto venduto da altri (per EAN o parole) e riassume i prezzi: minimo, medio, massimo, con le offerte più economiche. Solo prezzo fisso e nuovo.',
    inputSchema: S({ parole: str('Parole di ricerca, es. marca + prodotto + formato'), ean: str('Codice EAN (se c\'è è più preciso)'), escludi_venditore: str('Nome utente eBay da escludere (il tuo)') }),
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      if (!a.parole && !a.ean) throw new Error('Indica parole o EAN.');
      const conf = await getConf(env);
      const me = String(a.escludi_venditore || conf.ebayUser || '').toLowerCase();
      const q = new URLSearchParams({ limit: '50', filter: 'buyingOptions:{FIXED_PRICE},conditions:{NEW},itemLocationCountry:IT' });
      if (a.ean && /^\d{8,14}$/.test(a.ean)) q.set('gtin', a.ean); else q.set('q', String(a.parole).slice(0, 100));
      let j = await ebay(env, 'GET', '/buy/browse/v1/item_summary/search?' + q.toString(), undefined, { app: true });
      if ((!j.itemSummaries || !j.itemSummaries.length) && a.ean && a.parole) { q.delete('gtin'); q.set('q', String(a.parole).slice(0, 100)); j = await ebay(env, 'GET', '/buy/browse/v1/item_summary/search?' + q.toString(), undefined, { app: true }); }
      const items = (j.itemSummaries || []).filter((i) => !(i.seller && String(i.seller.username || '').toLowerCase() === me)).map((i) => {
        const p = i.price ? Number(i.price.value) : null;
        const so = (i.shippingOptions || [])[0];
        const sh = so && so.shippingCost ? Number(so.shippingCost.value) : null;
        return { titolo: i.title, prezzo: p, spedizione: sh, totale: p != null ? Math.round((p + (sh || 0)) * 100) / 100 : null, venditore: i.seller && i.seller.username, feedback: i.seller && i.seller.feedbackPercentage, link: i.itemWebUrl };
      }).filter((i) => i.totale != null).sort((x, y) => x.totale - y.totale);
      if (!items.length) return { trovati: 0 };
      const t = items.map((i) => i.totale);
      const med = t.length % 2 ? t[(t.length - 1) / 2] : (t[t.length / 2 - 1] + t[t.length / 2]) / 2;
      return { trovati: items.length, ricerca: a.ean && q.has('gtin') ? 'EAN ' + a.ean : a.parole, minimo: t[0], mediana: Math.round(med * 100) / 100, massimo: t[t.length - 1], piu_economici: items.slice(0, 6) };
    },
  },
  {
    name: 'messaggi',
    description: 'Elenca le domande degli acquirenti ricevute su eBay (di default quelle senza risposta degli ultimi 30 giorni), con oggetto, testo e le risposte già date.',
    inputSchema: S({ tutte: { type: 'boolean', description: 'true = anche quelle già risposte' }, giorni: num('Giorni indietro, massimo 30') }),
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      const days = Math.min(30, Math.max(1, parseInt(a.giorni || 30, 10)));
      const end = new Date(), start = new Date(Date.now() - days * 864e5);
      const { x } = await trading(env, 'GetMemberMessages', `<MailMessageType>All</MailMessageType>${a.tutte ? '' : '<MessageStatus>Unanswered</MessageStatus>'}<StartCreationTime>${start.toISOString()}</StartCreationTime><EndCreationTime>${end.toISOString()}</EndCreationTime><Pagination><EntriesPerPage>100</EntriesPerPage><PageNumber>1</PageNumber></Pagination>`);
      const ex = xall(x, 'MemberMessageExchange');
      return {
        messaggi: ex.map((m) => {
          const it = (m.match(/<Item>[\s\S]*?<\/Item>/) || [''])[0], qn = (m.match(/<Question>[\s\S]*?<\/Question>/) || [''])[0];
          return { id: xone(qn, 'MessageID'), da: xone(qn, 'SenderID'), oggetto: xone(qn, 'Subject'), testo: xone(qn, 'Body').slice(0, 2000), numero: xone(it, 'ItemID'), titolo: xone(it, 'Title'), data: xone(m, 'CreationDate'), stato: xone(m, 'MessageStatus'), risposte: xall(m, 'Response').map((r) => xdec(r).trim()).filter(Boolean).map((r) => r.slice(0, 2000)), aggiornato: xone(m, 'LastModifiedDate') };
        }).filter((m) => m.id),
      };
    },
  },
  {
    name: 'casella',
    description: 'Elenca le conversazioni della casella messaggi di eBay (fino a un anno indietro), raggruppate per cliente: ultimo messaggio, oggetto, numero di messaggi e non letti.',
    inputSchema: S({ giorni: num('Quanti giorni indietro (predefinito 90, massimo 365)') }),
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      const days = Math.min(365, Math.max(1, parseInt(a.giorni || 90, 10)));
      const conf = await getConf(env);
      const me = String(conf.ebayUser || '').toLowerCase();
      const end = new Date(), start = new Date(Date.now() - days * 864e5);
      const errs = [];
      const heads = async (folder) => {
        try {
          return (await msgHeads(env, folder, start, end)).map((m) => ({
            da: xone(m, 'Sender'), a: xone(m, 'SendToName') || xone(m, 'RecipientUserID'), oggetto: xone(m, 'Subject'),
            data: xone(m, 'ReceiveDate'), numero: xone(m, 'ItemID'), letto: xone(m, 'Read') === 'true', cartella: folder,
          }));
        } catch (e) { errs.push((folder ? 'inviati: ' : 'ricevuti: ') + e.message); return []; }
      };
      const [inbox, sent] = await Promise.all([heads(0), heads(1)]);
      const sys = (u) => !u || /^ebay$/i.test(u) || u.toLowerCase() === me;
      const conv = new Map();
      const add = (u, m, chi) => { if (sys(u)) return; const k = u.toLowerCase(); const c = conv.get(k) || { utente: u, totale: 0, non_letti: 0, ultimo: null }; c.totale++; if (chi === 'cliente' && !m.letto) c.non_letti++; if (!c.ultimo || new Date(m.data) > new Date(c.ultimo.data)) c.ultimo = { data: m.data, oggetto: m.oggetto.replace(/^.*relativo a\s*/i, '').replace(/\s*n°\s*\d+\s*$/, ''), numero: m.numero, chi }; conv.set(k, c); };
      inbox.forEach((m) => add(m.da, m, 'cliente'));
      sent.forEach((m) => add(m.a, m, 'noi'));
      const list = [...conv.values()].sort((p, q) => new Date(q.ultimo.data) - new Date(p.ultimo.data)).slice(0, 300);
      return { versione: VERSION, giorni: days, ricevuti: inbox.length, inviati: sent.length, errori: errs, conversazioni: list };
    },
  },
  {
    name: 'conversazione',
    description: 'Ricostruisce la conversazione completa con un cliente dalla casella messaggi di eBay: i suoi messaggi e le tue risposte (anche quelle scritte dal sito eBay), in ordine di data.',
    inputSchema: S({ utente: str('Nome utente eBay del cliente'), giorni: num('Quanti giorni indietro (predefinito 365, massimo 365)') }, ['utente']),
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      const who = String(a.utente || '').trim().toLowerCase();
      if (!who) throw new Error('Indica il cliente.');
      const days = Math.min(365, Math.max(1, parseInt(a.giorni || 365, 10)));
      const end = new Date(), start = new Date(Date.now() - days * 864e5);
      const errs = [];
      const heads = async (folder) => {
        try {
          return (await msgHeads(env, folder, start, end)).map((m) => ({
            id: xone(m, 'MessageID'), da: xone(m, 'Sender'), a: xone(m, 'SendToName') || xone(m, 'RecipientUserID'), oggetto: xone(m, 'Subject'),
            data: xone(m, 'ReceiveDate'), numero: xone(m, 'ItemID'), cartella: folder,
          }));
        } catch (e) { errs.push((folder ? 'inviati: ' : 'ricevuti: ') + e.message); return []; }
      };
      const [inbox, sent] = await Promise.all([heads(0), heads(1)]);
      const mine = inbox.filter((m) => m.da.toLowerCase() === who).map((m) => ({ ...m, chi: 'cliente' }))
        .concat(sent.filter((m) => m.a.toLowerCase() === who || (!m.a && m.oggetto.toLowerCase().includes(who))).map((m) => ({ ...m, chi: 'noi' })))
        .sort((p, q) => new Date(p.data) - new Date(q.data)).slice(-100);
      const body = new Map(), ext = new Map();
      for (let i = 0; i < mine.length; i += 10) {
        const ids = mine.slice(i, i + 10).map((m) => `<MessageID>${xesc(m.id)}</MessageID>`).join('');
        const { x } = await trading(env, 'GetMyMessages', `<DetailLevel>ReturnMessages</DetailLevel><MessageIDs>${ids}</MessageIDs>`);
        xall((x.match(/<Messages>[\s\S]*<\/Messages>/) || [''])[0], 'Message').forEach((m) => {
          let t = xone(m, 'Content');
          if (!t) {
            const html = xone(m, 'Text');
            const ui = html.match(/<div[^>]*id=["']?UserInputtedText["']?[^>]*>([\s\S]*?)<\/div>/i);
            t = (ui ? ui[1] : html).replace(/<br\s*\/?>/gi, '\n').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
          }
          body.set(xone(m, 'MessageID'), t.slice(0, 2000));
          if (xone(m, 'ExternalMessageID')) ext.set(xone(m, 'MessageID'), xone(m, 'ExternalMessageID'));
        });
      }
      return { versione: VERSION, utente: a.utente, giorni: days, diagnostica: { ricevuti_totali: inbox.length, inviati_totali: sent.length, del_cliente: mine.filter((m) => m.chi === 'cliente').length, a_lui: mine.filter((m) => m.chi === 'noi').length, mittenti_esempio: [...new Set(inbox.slice(0, 5).map((m) => m.da))], destinatari_esempio: [...new Set(sent.slice(0, 5).map((m) => m.a || '(vuoto)'))], errori: errs }, messaggi: mine.map((m) => ({ id: m.id, id_esterno: ext.get(m.id) || '', chi: m.chi, testo: body.get(m.id) || '', data: m.data, numero: m.numero, oggetto: m.oggetto })).filter((m) => m.testo) };
    },
  },
  {
    name: 'rispondi_messaggio',
    description: 'Invia la risposta a un cliente su eBay: a una domanda (id del messaggio) o a qualunque messaggio della casella legato a un oggetto (anche dopo l\'acquisto).',
    inputSchema: S({ id: str('ID del messaggio a cui rispondi (id_esterno se c\'è)'), numero: str('Numero oggetto'), destinatario: str('Nome utente dell\'acquirente'), testo: str('Testo della risposta'), oggetto: str('Oggetto della conversazione, facoltativo') }, ['numero', 'destinatario', 'testo']),
    run: async (env, a) => {
      if (!String(a.testo || '').trim()) throw new Error('Il testo è vuoto.');
      if (!/^\d+$/.test(String(a.numero || ''))) throw new Error('Questo messaggio non è legato a un oggetto: rispondi dal sito eBay.');
      const body = xesc(String(a.testo).slice(0, 2000));
      let primo = '';
      if (a.id) {
        try {
          await trading(env, 'AddMemberMessageRTQ', `<ItemID>${xesc(a.numero)}</ItemID><MemberMessage><Body>${body}</Body><ParentMessageID>${xesc(a.id)}</ParentMessageID><RecipientID>${xesc(a.destinatario)}</RecipientID><DisplayToPublic>false</DisplayToPublic></MemberMessage>`);
          return { esito: 'inviata', a: a.destinatario, modo: 'risposta' };
        } catch (e) { primo = e.message; }
      }
      try {
        await trading(env, 'AddMemberMessageAAQToPartner', `<ItemID>${xesc(a.numero)}</ItemID><MemberMessage><Body>${body}</Body><QuestionType>General</QuestionType><RecipientID>${xesc(a.destinatario)}</RecipientID><Subject>${xesc(String(a.oggetto || 'Top Color: risposta al suo messaggio').slice(0, 100))}</Subject></MemberMessage>`);
        return { esito: 'inviata', a: a.destinatario, modo: 'messaggio all\'acquirente' };
      } catch (e) { throw new Error(primo ? primo + ' | ' + e.message : e.message); }
    },
  },
  {
    name: 'avvisi',
    description: 'Configura gli avvisi su Telegram (nuovi ordini, scorte basse) e manda un messaggio di prova. Richiede TELEGRAM_TOKEN e TELEGRAM_CHAT_ID nel Worker e un Cron Trigger.',
    inputSchema: S({ ordini: { type: 'boolean', description: 'Avvisa per ogni nuovo ordine' }, scorte: { type: 'boolean', description: 'Avvisa quando un\'inserzione sta finendo' }, soglia: num('Quantità sotto cui avvisare (predefinita 2)'), prova: { type: 'boolean', description: 'Manda un messaggio di prova' } }),
    run: async (env, a) => {
      const c = await notifConf(env);
      if (a.ordini != null) c.ordini = !!a.ordini;
      if (a.scorte != null) c.scorte = !!a.scorte;
      if (a.soglia != null) c.soglia = Math.max(0, parseInt(a.soglia, 10));
      await env.OAUTH_KV.put('notif:conf', JSON.stringify(c));
      const pronto = !!(env.TELEGRAM_TOKEN && env.TELEGRAM_CHAT_ID);
      if (a.prova) { if (!pronto) throw new Error('Mancano TELEGRAM_TOKEN e TELEGRAM_CHAT_ID nei segreti del Worker.'); await telegram(env, '✅ Avvisi del ponte eBay Top Color attivi.'); }
      return { telegram_configurato: pronto, impostazioni: c, ultimo_controllo: (await env.OAUTH_KV.get('notif:ran')) || 'mai (serve il Cron Trigger */15 * * * *)' };
    },
  },
  {
    name: 'foto',
    description: 'Scarica una foto da un link https e la restituisce come immagine (serve all\'app per mostrare l\'anteprima delle inserzioni). Massimo 1,5 MB.',
    inputSchema: S({ url: str('Link https della foto') }, ['url']),
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      let u;
      try { u = new URL(String(a.url)); } catch { throw new Error('Link non valido.'); }
      if (u.protocol !== 'https:') throw new Error('Il link deve iniziare con https://');
      // alcuni siti (es. WordPress con protezioni) rifiutano le richieste senza un browser: ci presentiamo come tale
      const H = { Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', Referer: u.origin + '/', 'Accept-Language': 'it-IT,it;q=0.9' };
      const get = async (url) => { const r = await fetch(url, { headers: H, redirect: 'follow' }); if (!r.ok) return { err: 'Il sito della foto ha risposto ' + r.status };
        const type = (r.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
        if (!/^image\/(jpeg|png|gif|webp)$/.test(type)) return { err: 'Il link non è una foto JPG, PNG, GIF o WEBP.' };
        const buf = new Uint8Array(await r.arrayBuffer()); if (buf.length > 1.5e6) return { err: 'Foto troppo grande per l\'anteprima (oltre 1,5 MB).', big: true };
        return { buf, type }; };
      let got = await get(u.toString());
      // riserva: servizio pubblico di ridimensionamento (gestisce anche foto pesanti e siti che bloccano)
      if (got.err) { const alt = await get('https://wsrv.nl/?url=' + encodeURIComponent(u.toString()) + '&w=800&h=800&fit=inside&output=jpg&q=82').catch(() => ({ err: 'x' })); if (!alt.err) got = alt; }
      if (got.err) throw new Error(got.err);
      const { buf, type } = got;
      let bin = '';
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      return { __image: { data: btoa(bin), mimeType: type }, byte: buf.length };
    },
  },
  {
    name: 'sconti_quantita',
    description: 'Elenca gli sconti per quantità («Acquista di più e risparmia») attivi o programmati nel negozio eBay.',
    inputSchema: S({}),
    annotations: { readOnlyHint: true },
    run: async (env) => {
      const j = await ebay(env, 'GET', `/sell/marketing/v1/promotion?marketplace_id=${MARKET}&promotion_type=VOLUME_DISCOUNT&limit=100`);
      return { sconti: (j.promotions || []).map((p) => ({ id: p.promotionId, nome: p.name, stato: p.promotionStatus, inizio: p.startDate, fine: p.endDate, livelli: (p.discountRules || []).filter((r) => r.discountSpecification && r.discountSpecification.minQuantity > 1).map((r) => ({ da: r.discountSpecification.minQuantity, sconto: Number((r.discountBenefit || {}).percentageOffItem || 0) })) })) };
    },
  },
  {
    name: 'crea_sconto_quantita',
    description: 'Crea uno sconto per quantità («Acquista di più e risparmia») su alcune inserzioni: es. 2 pezzi -5%, 3 pezzi -10%, 4 o più -15%. Massimo 3 livelli e 500 inserzioni.',
    inputSchema: S({
      nome: str('Nome dello sconto (solo per te)'),
      livelli: { type: 'array', items: S({ da: num('Da quanti pezzi (2, 3 o 4)'), sconto: num('Percentuale di sconto') }, ['da', 'sconto']) },
      numeri_oggetto: { type: 'array', items: { type: 'string' }, description: 'Numeri oggetto eBay delle inserzioni' },
      giorni: num('Durata in giorni (predefinito 365)'),
    }, ['nome', 'livelli', 'numeri_oggetto']),
    run: async (env, a) => {
      const liv = (a.livelli || []).map((l) => ({ da: parseInt(l.da, 10), sconto: Number(l.sconto) })).filter((l) => l.da >= 2 && l.sconto > 0).sort((x, y) => x.da - y.da).slice(0, 3);
      if (!liv.length) throw new Error('Indica almeno un livello, es. da 2 pezzi 5%.');
      liv.forEach((l, i) => { if (l.da !== i + 2) throw new Error('I livelli devono essere da 2, 3 e 4 pezzi, in ordine.'); if (i && l.sconto <= liv[i - 1].sconto) throw new Error('Ogni livello deve avere uno sconto più alto del precedente.'); if (l.sconto > 80) throw new Error('Sconto troppo alto.'); });
      const ids = [...new Set((a.numeri_oggetto || []).map(String).filter((x) => /^\d+$/.test(x)))].slice(0, 500);
      if (!ids.length) throw new Error('Nessuna inserzione online indicata.');
      const start = new Date(Date.now() + 5 * 60e3), end = new Date(start.getTime() + Math.min(730, Math.max(1, parseInt(a.giorni || 365, 10))) * 864e5);
      const rules = [{ discountSpecification: { minQuantity: 1 }, discountBenefit: { percentageOffItem: '0' }, ruleOrder: 1 }].concat(liv.map((l, i) => ({ discountSpecification: { minQuantity: l.da }, discountBenefit: { percentageOffItem: String(l.sconto) }, ruleOrder: i + 2 })));
      const r = await ebay(env, 'POST', '/sell/marketing/v1/item_promotion', {
        name: String(a.nome).slice(0, 90), marketplaceId: MARKET, promotionStatus: 'SCHEDULED', promotionType: 'VOLUME_DISCOUNT',
        startDate: start.toISOString(), endDate: end.toISOString(), applyDiscountToSingleItemOnly: true, discountRules: rules,
        inventoryCriterion: { inventoryCriterionType: 'INVENTORY_BY_VALUE', listingIds: ids },
      }, { headers: true });
      return { esito: 'creato', id: (r.location.match(/item_promotion\/([^/?]+)/) || [])[1] || '', inserzioni: ids.length, inizio: start.toISOString(), fine: end.toISOString(), livelli: liv };
    },
  },
  {
    name: 'elimina_sconto',
    description: 'Elimina uno sconto per quantità dal negozio eBay.',
    inputSchema: S({ id: str('ID dello sconto') }, ['id']),
    annotations: { destructiveHint: true },
    run: async (env, a) => {
      await ebay(env, 'DELETE', `/sell/marketing/v1/item_promotion/${enc(a.id)}`, undefined, { ok404: true });
      return { esito: 'eliminato', id: a.id };
    },
  },
  {
    name: 'ordini',
    description: 'Elenca gli ordini eBay: di default quelli ancora da spedire, con articoli, SKU, quantità, totale e indirizzo di spedizione.',
    inputSchema: S({ tutti: { type: 'boolean', description: 'true = anche quelli già spediti' }, giorni: num('Quanti giorni indietro (predefinito 30, massimo 90)'), pagina: num('Da 1, 100 ordini per pagina') }),
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      const days = Math.min(90, Math.max(1, parseInt(a.giorni || 30, 10)));
      const from = new Date(Date.now() - days * 864e5).toISOString();
      let filter = `creationdate:[${from}..]`;
      if (!a.tutti) filter += ',orderfulfillmentstatus:{NOT_STARTED|IN_PROGRESS}';
      const pg = Math.max(1, parseInt(a.pagina || 1, 10));
      const j = await ebay(env, 'GET', `/sell/fulfillment/v1/order?limit=100&offset=${(pg - 1) * 100}&filter=${enc(filter)}`);
      return {
        totale: j.total || 0, pagina: pg, pagine_totali: Math.max(1, Math.ceil((j.total || 0) / 100)),
        ordini: (j.orders || []).map((o) => {
          const st = (o.fulfillmentStartInstructions || [])[0] || {};
          const to = (st.shippingStep && st.shippingStep.shipTo) || {};
          const ad = to.contactAddress || {};
          return {
            ordine: o.orderId, data: o.creationDate, stato: o.orderFulfillmentStatus, pagamento: o.orderPaymentStatus,
            acquirente: o.buyer && o.buyer.username, totale: o.pricingSummary && o.pricingSummary.total && Number(o.pricingSummary.total.value),
            spedire_a: { nome: to.fullName, indirizzo: [ad.addressLine1, ad.addressLine2].filter(Boolean).join(', '), cap: ad.postalCode, citta: ad.city, provincia: ad.stateOrProvince, paese: ad.countryCode, telefono: to.primaryPhone && to.primaryPhone.phoneNumber },
            servizio: st.shippingStep && st.shippingStep.shippingServiceCode,
            spedire_entro: ((o.lineItems || [])[0] && o.lineItems[0].lineItemFulfillmentInstructions && o.lineItems[0].lineItemFulfillmentInstructions.shipByDate),
            note: o.buyerCheckoutNotes || '',
            annullato: !!(o.cancelStatus && o.cancelStatus.cancelState && o.cancelStatus.cancelState !== 'NONE_REQUESTED'),
            email: to.email || '',
            articoli: (o.lineItems || []).map((l) => ({ riga: l.lineItemId, titolo: l.title, sku: l.sku, quantita: l.quantity, numero: l.legacyItemId, variante: (l.variationAspects || []).map((v) => v.value).join(' / '), prezzo: l.lineItemCost ? Number(l.lineItemCost.value) : null })),
            spedizione: o.pricingSummary && o.pricingSummary.deliveryCost ? Number(o.pricingSummary.deliveryCost.value) : null,
          };
        }),
      };
    },
  },
  {
    name: 'segna_spedito',
    description: 'Segna un ordine eBay come spedito e inserisce il numero di tracking (tutti gli articoli dell\'ordine).',
    inputSchema: S({ ordine: str('Numero ordine eBay'), tracking: str('Numero di tracking'), corriere: str('Codice corriere eBay, es. GLS, BRT, SDA, POSTE_ITALIANE (predefinito GLS)') }, ['ordine', 'tracking']),
    run: async (env, a) => {
      const o = await ebay(env, 'GET', `/sell/fulfillment/v1/order/${enc(a.ordine)}`);
      const lineItems = (o.lineItems || []).map((l) => ({ lineItemId: l.lineItemId, quantity: l.quantity }));
      const r = await ebay(env, 'POST', `/sell/fulfillment/v1/order/${enc(a.ordine)}/shipping_fulfillment`, { lineItems, shippedDate: new Date().toISOString(), shippingCarrierCode: a.corriere || 'GLS', trackingNumber: String(a.tracking).trim() });
      return { esito: 'segnato come spedito', ordine: a.ordine, tracking: a.tracking, riferimento: r && r.fulfillmentId };
    },
  },
  {
    name: 'prodotti_woocommerce',
    description: 'Legge i prodotti dal negozio WooCommerce (sito) con varianti, prezzi, quantità, foto e descrizioni. 20 prodotti per pagina.',
    inputSchema: S({ pagina: num('Da 1'), cerca: str('Parola da cercare (facoltativo)'), per_pagina: num('Da 1 a 30, predefinito 20') }),
    annotations: { readOnlyHint: true },
    run: async (env, a) => {
      const pg = Math.max(1, parseInt(a.pagina || 1, 10));
      const pp = Math.min(30, Math.max(1, parseInt(a.per_pagina || 20, 10)));
      const q = `products?per_page=${pp}&page=${pg}&status=publish&orderby=id&order=asc` + (a.cerca ? '&search=' + enc(a.cerca) : '');
      const { j, total, pages } = await wc(env, q);
      const out = [];
      for (const p of j || []) {
        const attr = {};
        (p.attributes || []).forEach((t) => { attr[t.name] = t.options || (t.option ? [t.option] : []); });
        const brand = (p.brands || [])[0];
        const o = {
          id: p.id, nome: stripTags(p.name), sku: p.sku, tipo: p.type,
          prezzo: p.regular_price ? Number(p.regular_price) : p.price ? Number(p.price) : null,
          quantita: p.stock_quantity, disponibile: p.stock_status,
          marca: brand ? brand.name : (attr.Marca || attr.Brand || [])[0],
          categorie: (p.categories || []).map((c) => stripTags(c.name)),
          foto: (p.images || []).map((i) => i.src).filter((u) => /^https:/i.test(u)).slice(0, 12),
          descrizione_breve: stripTags(p.short_description).slice(0, 800),
          descrizione: stripTags(p.description).slice(0, 2500),
          attributi: attr, peso: p.weight, link: p.permalink,
        };
        if (p.type === 'variable' && (p.variations || []).length) {
          const v = await wc(env, `products/${p.id}/variations?per_page=100`);
          o.nome_variante = (p.attributes || []).filter((t) => t.variation).map((t) => t.name).join(' / ') || 'Variante';
          o.varianti = (v.j || []).map((x) => ({
            sku: x.sku, valore: (x.attributes || []).map((t) => t.option).join(' / '),
            prezzo: x.regular_price ? Number(x.regular_price) : x.price ? Number(x.price) : null,
            quantita: x.stock_quantity, foto: x.image && /^https:/i.test(x.image.src || '') ? x.image.src : '',
          }));
        }
        out.push(o);
      }
      return { pagina: pg, pagine_totali: pages, totale: total, prodotti: out };
    },
  },
  {
    name: 'trasferisci_inserzioni_esistenti',
    description: 'Trasferisce nel ponte inserzioni già online create da Seller Hub o da file (fino a 5 numeri oggetto per volta), così poi si possono aggiornare da qui. Le inserzioni devono avere uno SKU (etichetta personalizzata).',
    inputSchema: S({ numeri_oggetto: { type: 'array', items: { type: 'string' }, description: 'Numeri oggetto eBay' } }, ['numeri_oggetto']),
    run: async (env, a) => {
      const requests = (a.numeri_oggetto || []).slice(0, 5).map((id) => ({ listingId: String(id) }));
      const j = await ebay(env, 'POST', '/sell/inventory/v1/bulk_migrate_listing', { requests });
      return (j.responses || []).map((x) => ({ numero: x.listingId, esito: x.statusCode === 200 ? 'trasferita' : 'errore', sku: (x.inventoryItems || []).map((i) => i.sku), errori: (x.errors || []).map((e) => e.message) }));
    },
  },
];

/* ---------------- server MCP (HTTP, senza stato) ---------------- */
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
async function handleRpc(env, m) {
  const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id: m.id ?? null, error: { code, message } });
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return err(-32600, 'Richiesta non valida');
  if (m.id === undefined) return null; // notifica
  switch (m.method) {
    case 'initialize': {
      const want = m.params && m.params.protocolVersion;
      return ok({
        protocolVersion: want && /^\d{4}-\d{2}-\d{2}$/.test(want) ? want : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'topcolor-ebay', title: 'Ponte eBay Top Color', version: VERSION },
        instructions: 'Pubblica e aggiorna le inserzioni eBay.it del Colorificio Top Color. Prima di pubblicare chiedi conferma all\'utente. Usa «stato» per controllare il collegamento e «cerca_categoria» per trovare l\'ID categoria.',
      });
    }
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS.map(({ run, ...t }) => t) });
    case 'tools/call': {
      const t = TOOLS.find((x) => x.name === (m.params && m.params.name));
      if (!t) return err(-32602, 'Strumento sconosciuto');
      try {
        const out = await t.run(env, (m.params && m.params.arguments) || {});
        if (out && out.__image) return ok({ content: [{ type: 'image', data: out.__image.data, mimeType: out.__image.mimeType }, { type: 'text', text: JSON.stringify({ byte: out.byte, tipo: out.__image.mimeType }) }] });
        return ok({ content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], structuredContent: Array.isArray(out) ? { risultati: out } : out });
      } catch (e) {
        return ok({ isError: true, content: [{ type: 'text', text: 'Errore: ' + (e && e.message ? e.message : String(e)) }] });
      }
    }
    default: return err(-32601, 'Metodo non supportato: ' + m.method);
  }
}
const McpApi = {
  async fetch(request, env) {
    if (request.method === 'GET') return new Response('Usa POST', { status: 405, headers: { Allow: 'POST' } });
    if (request.method === 'DELETE') return new Response(null, { status: 204 });
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    let body;
    try { body = await request.json(); } catch { return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON non valido' } }, { status: 400 }); }
    const batch = Array.isArray(body);
    const res = (await Promise.all((batch ? body : [body]).map((m) => handleRpc(env, m)))).filter(Boolean);
    if (!res.length) return new Response(null, { status: 202 });
    return Response.json(batch ? res : res[0]);
  },
};

/* ---------------- pagine: collegamento Claude e eBay ---------------- */
const Pages = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const miss = checkEnv(env);
    if (miss.length) return html(`<h1>Ponte eBay Top Color</h1><p class="bad">Configurazione incompleta. Mancano: ${miss.map(esc).join(', ')}.</p>`, 500);
    const oauth = env.OAUTH_PROVIDER;

    // Claude chiede il permesso di usare il ponte
    if (url.pathname === '/authorize') {
      if (request.method === 'GET') {
        let req;
        try { req = await oauth.parseAuthRequest(request); } catch (e) {
          if (e && e.redirectTo) return Response.redirect(e.redirectTo, 302);
          return html('<h1>Richiesta non valida</h1><p>' + esc(e && e.message) + '</p>', 400);
        }
        const d = await oauth.describeConsent(req);
        const c = await oauth.beginConsent(req);
        return html(`<h1>Collegare «${esc(d.clientName)}» al ponte eBay?</h1>
<p>L'accesso verrà inviato a <b>${esc(d.redirectHost)}</b>. ${d.clientDomain ? 'Pubblicato da <b>' + esc(d.clientDomain) + '</b>.' : ''}</p>
${d.redirectIsLoopback ? '<p class="bad"><b>Attenzione:</b> l\'accesso va a un programma su questo computer. Continua solo se l\'hai avviato tu.</p>' : ''}
<p>Potrà pubblicare e modificare le inserzioni del tuo negozio eBay.</p>
<form method="post"><input type="hidden" name="handle" value="${esc(c.handle)}">
<label>Password del ponte<input type="password" name="password" autocomplete="current-password" required></label>
<button name="decision" value="approve">Consenti</button> <button class="no" name="decision" value="deny" formnovalidate>Rifiuta</button></form>`, 200, c.headers);
      }
      if (request.method === 'POST') {
        const form = await request.formData();
        const handle = String(form.get('handle') || '');
        if (form.get('decision') !== 'approve') {
          const den = await oauth.denyConsent(request, handle);
          return new Response(null, { status: 302, headers: den.headers });
        }
        const t = await tooManyTries(env, request);
        if (t.blocked) return html('<h1>Troppi tentativi</h1><p>Riprova tra un\'ora.</p>', 429);
        if (!sameText(form.get('password'), env.PASSWORD)) {
          await t.fail();
          return html('<h1>Password sbagliata</h1><p>Torna su Claude e riprova a collegare il connettore.</p>', 403);
        }
        const ap = await oauth.approveConsent(request, handle, {});
        const { redirectTo } = await oauth.completeAuthorization({ request: ap.request, userId: 'topcolor', metadata: {}, scope: ap.request.scope, props: { userId: 'topcolor' } });
        ap.headers.set('Location', redirectTo);
        return new Response(null, { status: 302, headers: ap.headers });
      }
      return new Response(null, { status: 405 });
    }

    // collegamento del negozio eBay (una volta sola)
    if (url.pathname === '/ebay/collega' && request.method === 'POST') {
      const form = await request.formData();
      const t = await tooManyTries(env, request);
      if (t.blocked) return html('<h1>Troppi tentativi</h1><p>Riprova tra un\'ora.</p>', 429);
      if (!sameText(form.get('password'), env.PASSWORD)) { await t.fail(); return html('<h1>Password sbagliata</h1><p><a href="/">Torna indietro</a></p>', 403); }
      const state = crypto.randomUUID();
      await env.OAUTH_KV.put('ebay:state:' + state, '1', { expirationTtl: 900 });
      const u = new URL(AUTH);
      u.searchParams.set('client_id', env.EBAY_CLIENT_ID);
      u.searchParams.set('redirect_uri', env.EBAY_RUNAME);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('scope', SCOPES);
      u.searchParams.set('state', state);
      u.searchParams.set('locale', 'it-IT');
      return Response.redirect(u.toString(), 302);
    }
    if (url.pathname === '/ebay/ritorno') {
      const state = url.searchParams.get('state') || '';
      const code = url.searchParams.get('code');
      if (!state || !(await env.OAUTH_KV.get('ebay:state:' + state))) return html('<h1>Collegamento scaduto</h1><p><a href="/">Riprova</a></p>', 400);
      await env.OAUTH_KV.delete('ebay:state:' + state);
      if (!code) return html('<h1>eBay non ha dato il permesso</h1><p>' + esc(url.searchParams.get('error_description') || url.searchParams.get('error') || '') + '</p><p><a href="/">Riprova</a></p>', 400);
      try {
        const j = await tokenCall(env, { grant_type: 'authorization_code', code, redirect_uri: env.EBAY_RUNAME });
        await env.OAUTH_KV.put('ebay:refresh', j.refresh_token);
        await env.OAUTH_KV.put('ebay:refresh_scade', String(Date.now() + (j.refresh_token_expires_in || 0) * 1000));
        await env.OAUTH_KV.put('ebay:access', j.access_token, { expirationTtl: Math.max(60, (j.expires_in || 7200) - 300) });
      } catch (e) {
        return html('<h1>Errore</h1><p class="bad">' + esc(e.message) + '</p><p><a href="/">Riprova</a></p>', 500);
      }
      return html('<h1 class="ok">eBay collegato ✓</h1><p>Il ponte ora può pubblicare sul tuo negozio. Puoi chiudere questa pagina.</p>');
    }
    if (url.pathname === '/ebay/annulla') return html('<h1>Collegamento annullato</h1><p><a href="/">Torna indietro</a></p>');

    if (url.pathname === '/' && request.method === 'GET') {
      const colleg = !!(await env.OAUTH_KV.get('ebay:refresh'));
      const sc = parseInt((await env.OAUTH_KV.get('ebay:refresh_scade')) || '0', 10);
      return html(`<h1>Ponte eBay Top Color</h1>
<p>Stato eBay: ${colleg ? '<b class="ok">collegato</b>' + (sc ? ' <small>(da ricollegare entro il ' + new Date(sc).toLocaleDateString('it-IT') + ')</small>' : '') : '<b class="bad">non collegato</b>'}</p>
<form method="post" action="/ebay/collega"><label>Password del ponte<input type="password" name="password" autocomplete="current-password" required></label>
<button>${colleg ? 'Ricollega eBay' : 'Collega eBay'}</button></form>
<p><small>Indirizzo per Claude: <b>${esc(url.origin)}/mcp</b></small></p>`);
    }
    return new Response('Non trovato', { status: 404 });
  },
};

/* ---------------- avvisi automatici ---------------- */
async function notifConf(env) { try { return Object.assign({ ordini: true, scorte: true, soglia: 2 }, JSON.parse((await env.OAUTH_KV.get('notif:conf')) || '{}')); } catch { return { ordini: true, scorte: true, soglia: 2 }; } }
async function telegram(env, text) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: String(text).slice(0, 3900), disable_web_page_preview: true }) });
  if (!r.ok) throw new Error('Telegram ha risposto ' + r.status);
}
const euro = (v) => (v == null ? '' : Number(v).toFixed(2).replace('.', ',') + ' €');
async function cronJob(env) {
  if (!env.TELEGRAM_TOKEN || !env.TELEGRAM_CHAT_ID || !(await env.OAUTH_KV.get('ebay:refresh'))) return;
  const c = await notifConf(env);
  const now = new Date();
  await env.OAUTH_KV.put('notif:ran', now.toISOString());
  if (c.ordini) {
    const last = await env.OAUTH_KV.get('notif:last');
    if (!last) await env.OAUTH_KV.put('notif:last', now.toISOString());
    else {
      const j = await ebay(env, 'GET', `/sell/fulfillment/v1/order?limit=50&filter=${enc('creationdate:[' + last + '..]')}`);
      for (const o of (j.orders || []).slice(0, 10)) {
        if (await env.OAUTH_KV.get('notif:o:' + o.orderId)) continue;
        await env.OAUTH_KV.put('notif:o:' + o.orderId, '1', { expirationTtl: 30 * 864e2 });
        const righe = (o.lineItems || []).map((l) => `• ${l.quantity}× ${l.title}${(l.variationAspects || []).length ? ' — ' + l.variationAspects.map((v) => v.value).join(' / ') : ''}`).join('\n');
        const to = (((o.fulfillmentStartInstructions || [])[0] || {}).shippingStep || {}).shipTo || {};
        await telegram(env, `🛒 Nuovo ordine eBay ${euro(o.pricingSummary && o.pricingSummary.total && o.pricingSummary.total.value)}\n${righe}\nSpedire a: ${(to.contactAddress && to.contactAddress.city) || ''}`);
      }
      await env.OAUTH_KV.put('notif:last', now.toISOString());
    }
  }
  if (c.scorte) {
    const lastS = parseInt((await env.OAUTH_KV.get('notif:stockAt')) || '0', 10);
    if (Date.now() - lastS > 6 * 3600e3) {
      await env.OAUTH_KV.put('notif:stockAt', String(Date.now()));
      const low = [];
      for (let pg = 1; pg <= 10; pg++) {
        const { x } = await trading(env, 'GetMyeBaySelling', `<ActiveList><Include>true</Include><Pagination><EntriesPerPage>200</EntriesPerPage><PageNumber>${pg}</PageNumber></Pagination></ActiveList>`);
        const al = (x.match(/<ActiveList>[\s\S]*<\/ActiveList>/) || [''])[0];
        xall(al, 'Item').map(parseItem).forEach((it) => {
          if (it.varianti) it.varianti.forEach((v) => { if (v.disponibili <= c.soglia) low.push({ k: it.numero + ':' + v.sku, t: `${it.titolo} — ${v.valore}: ${v.disponibili}` }); });
          else if (it.disponibili <= c.soglia) low.push({ k: it.numero, t: `${it.titolo}: ${it.disponibili}` });
        });
        if (pg >= parseInt(xone(al, 'TotalNumberOfPages') || '1', 10)) break;
      }
      const fresh = [];
      for (const l of low) { if (await env.OAUTH_KV.get('notif:s:' + l.k)) continue; await env.OAUTH_KV.put('notif:s:' + l.k, '1', { expirationTtl: 86400 }); fresh.push(l.t); if (fresh.length >= 25) break; }
      if (fresh.length) await telegram(env, `📦 Scorte basse su eBay (≤ ${c.soglia}):\n` + fresh.map((t) => '• ' + t).join('\n'));
    }
  }
}

/* ---------------- avvio ---------------- */
let provider = null;
export default {
  fetch(request, env, ctx) {
    if (!provider) {
      const origin = new URL(request.url).origin;
      provider = new OAuthProvider({
        apiRoute: '/mcp',
        apiHandler: McpApi,
        defaultHandler: Pages,
        authorizeEndpoint: '/authorize',
        tokenEndpoint: '/oauth/token',
        clientRegistrationEndpoint: '/oauth/register',
        resourceMetadata: { resource: origin + '/mcp', authorization_servers: [origin] },
      });
    }
    return provider.fetch(request, env, ctx);
  },
  scheduled(event, env, ctx) {
    ctx.waitUntil(cronJob(env).catch((e) => console.error('avvisi', e && e.message)));
  },
};
