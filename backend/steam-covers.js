// Resolução de capas verticais (library_capsule / 600x900) para jogos da Steam
// via API pública IStoreBrowseService/GetItems/v1 em lote.
//
// Por que não montar só library_600x900.jpg estaticamente?
// Desde 2024/2025, a Valve passou a hospedar assets novos/atualizados sob um
// diretório de hash (ex.: steam/apps/{appid}/{hash}/library_600x900.jpg), e
// alguns jogos antigos/delisted não possuem library_capsule (apenas header.jpg).
// Consultar IStoreBrowseService em lote resolve os hashes e já identifica
// quando a loja só expõe header, caindo para a URL estática library_600x900.jpg
// (com fallback final para header.jpg no frontend) se o item não vier ou se a
// API oscilar.

const STEAM_STORE_BROWSE_URL = 'https://api.steampowered.com/IStoreBrowseService/GetItems/v1/';
const STEAM_ASSETS_BASE_URL = 'https://shared.fastly.steamstatic.com/store_item_assets/';
const FILENAME_PLACEHOLDER = '${FILENAME}';

function steamLibraryCoverFallbackUrl(appid) {
  return `${STEAM_ASSETS_BASE_URL}steam/apps/${appid}/library_600x900.jpg`;
}

function steamHeaderFallbackUrl(appid) {
  return `https://cdn.akamai.steamstatic.com/steam/apps/${appid}/header.jpg`;
}

function montarUrlAssetSteam(assetUrlFormat, filename) {
  if (!assetUrlFormat || !filename) return null;
  const relative = assetUrlFormat.includes(FILENAME_PLACEHOLDER)
    ? assetUrlFormat.replace(FILENAME_PLACEHOLDER, filename)
    : `${assetUrlFormat.replace(/\/+$/, '')}/${filename.replace(/^\/+/, '')}`;
  if (/^https?:\/\//i.test(relative)) {
    return relative;
  }
  return `${STEAM_ASSETS_BASE_URL}${relative.replace(/^\/+/, '')}`;
}

function extrairCapaDeStoreItem(item) {
  const assets = item && item.assets;
  if (!assets || !assets.asset_url_format) return null;
  if (assets.library_capsule) {
    return montarUrlAssetSteam(assets.asset_url_format, assets.library_capsule);
  }
  if (assets.header) {
    return montarUrlAssetSteam(assets.asset_url_format, assets.header);
  }
  return null;
}

async function consultarLoteStoreBrowse(appIdsChunk, { fetchImpl, timeoutMs }) {
  const payload = {
    ids: appIdsChunk.map((id) => ({ appid: Number(id) })),
    context: { language: 'english', country_code: 'US' },
    data_request: { include_assets: true },
  };
  const url = `${STEAM_STORE_BROWSE_URL}?input_json=${encodeURIComponent(JSON.stringify(payload))}`;
  const options = {};
  if (timeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    options.signal = AbortSignal.timeout(timeoutMs);
  }

  const res = await fetchImpl(url, options);
  if (!res || !res.ok) {
    throw new Error(`HTTP ${res ? res.status : 'sem resposta'}`);
  }
  const data = await res.json();
  const items = (data && data.response && Array.isArray(data.response.store_items))
    ? data.response.store_items
    : [];

  const mapa = new Map();
  for (const item of items) {
    if (!item || item.appid == null) continue;
    const capa = extrairCapaDeStoreItem(item);
    if (capa) {
      mapa.set(String(item.appid), capa);
    }
  }
  return mapa;
}

/**
 * Resolve URLs de capa em lote para uma lista de AppIDs da Steam.
 * Nunca lança erro: em caso de falha ou timeout em algum lote, registra aviso
 * e devolve as capas resolvidas dos demais lotes, permitindo que o chamador
 * aplique `steamLibraryCoverFallbackUrl(appid)` nos faltantes.
 */
async function resolverCapasSteamEmLote(
  appIds,
  { fetchImpl = globalThis.fetch, chunkSize = 100, concurrency = 3, timeoutMs = 8000 } = {}
) {
  const resultado = new Map();
  if (!Array.isArray(appIds) || appIds.length === 0 || typeof fetchImpl !== 'function') {
    return resultado;
  }

  const unicos = [];
  const vistos = new Set();
  for (const rawId of appIds) {
    const idStr = String(rawId).trim();
    if (!/^\d+$/.test(idStr) || vistos.has(idStr)) continue;
    vistos.add(idStr);
    unicos.push(idStr);
  }
  if (unicos.length === 0) return resultado;

  const chunks = [];
  for (let i = 0; i < unicos.length; i += chunkSize) {
    chunks.push(unicos.slice(i, i + chunkSize));
  }

  let cursor = 0;
  const numWorkers = Math.min(Math.max(1, concurrency), chunks.length);
  const workers = Array.from({ length: numWorkers }, async () => {
    while (cursor < chunks.length) {
      const idx = cursor++;
      const chunk = chunks[idx];
      try {
        const lote = await consultarLoteStoreBrowse(chunk, { fetchImpl, timeoutMs });
        for (const [appid, url] of lote.entries()) {
          resultado.set(appid, url);
        }
      } catch (err) {
        console.warn(`Aviso ao consultar capas da Steam (lote ${idx + 1}/${chunks.length}):`, err && err.message ? err.message : err);
      }
    }
  });

  await Promise.all(workers);
  return resultado;
}

module.exports = {
  STEAM_STORE_BROWSE_URL,
  STEAM_ASSETS_BASE_URL,
  steamLibraryCoverFallbackUrl,
  steamHeaderFallbackUrl,
  montarUrlAssetSteam,
  extrairCapaDeStoreItem,
  resolverCapasSteamEmLote,
};
