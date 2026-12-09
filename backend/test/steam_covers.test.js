// Testes unitários de backend/steam-covers.js (sem dependência de banco de dados).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  STEAM_ASSETS_BASE_URL,
  steamLibraryCoverFallbackUrl,
  steamHeaderFallbackUrl,
  montarUrlAssetSteam,
  extrairCapaDeStoreItem,
  resolverCapasSteamEmLote,
} = require('../steam-covers');

test('steam-covers: URLs de fallback estáticas', () => {
  assert.equal(
    steamLibraryCoverFallbackUrl('268910'),
    `${STEAM_ASSETS_BASE_URL}steam/apps/268910/library_600x900.jpg`
  );
  assert.equal(
    steamHeaderFallbackUrl('268910'),
    'https://cdn.akamai.steamstatic.com/steam/apps/268910/header.jpg'
  );
});

test('steam-covers: montarUrlAssetSteam e extrairCapaDeStoreItem resolvem library_capsule com hash e fallback para header', () => {
  assert.equal(
    montarUrlAssetSteam('steam/apps/2246340/${FILENAME}?t=123', 'e3fc16/library_600x900.jpg'),
    `${STEAM_ASSETS_BASE_URL}steam/apps/2246340/e3fc16/library_600x900.jpg?t=123`
  );
  assert.equal(
    montarUrlAssetSteam('https://cdn.exemplo.com/apps/1/${FILENAME}', 'library_600x900.jpg'),
    'https://cdn.exemplo.com/apps/1/library_600x900.jpg'
  );
  assert.equal(montarUrlAssetSteam('', 'library_600x900.jpg'), null);

  assert.equal(
    extrairCapaDeStoreItem({
      appid: 2246340,
      assets: {
        asset_url_format: 'steam/apps/2246340/${FILENAME}?t=1',
        library_capsule: 'abc123/library_600x900.jpg',
        header: 'def456/header.jpg',
      },
    }),
    `${STEAM_ASSETS_BASE_URL}steam/apps/2246340/abc123/library_600x900.jpg?t=1`
  );

  assert.equal(
    extrairCapaDeStoreItem({
      appid: 999,
      assets: {
        asset_url_format: 'steam/apps/999/${FILENAME}?t=2',
        header: 'header.jpg',
      },
    }),
    `${STEAM_ASSETS_BASE_URL}steam/apps/999/header.jpg?t=2`
  );

  assert.equal(extrairCapaDeStoreItem({ appid: 888, assets: {} }), null);
});

test('steam-covers: resolverCapasSteamEmLote divide em lotes, deduplica IDs e tolera falha parcial', async () => {
  const chamadas = [];
  const fakeFetch = async (url) => {
    const parsed = new URL(url);
    const input = JSON.parse(parsed.searchParams.get('input_json'));
    const ids = input.ids.map((x) => x.appid);
    chamadas.push(ids);

    if (ids.includes(300)) {
      return { ok: false, status: 503, async json() { return {}; } };
    }

    return {
      ok: true,
      status: 200,
      async json() {
        return {
          response: {
            store_items: ids.map((appid) => ({
              appid,
              assets: {
                asset_url_format: `steam/apps/${appid}/\${FILENAME}?t=10`,
                library_capsule: `hash_${appid}/library_600x900.jpg`,
              },
            })),
          },
        };
      },
    };
  };

  const mapa = await resolverCapasSteamEmLote(['100', '200', '100', 'invalido', '300', '400'], {
    fetchImpl: fakeFetch,
    chunkSize: 2,
    concurrency: 2,
    timeoutMs: 0,
  });

  assert.equal(chamadas.length, 2);
  assert.equal(
    mapa.get('100'),
    `${STEAM_ASSETS_BASE_URL}steam/apps/100/hash_100/library_600x900.jpg?t=10`
  );
  assert.equal(
    mapa.get('200'),
    `${STEAM_ASSETS_BASE_URL}steam/apps/200/hash_200/library_600x900.jpg?t=10`
  );
  assert.equal(mapa.has('300'), false);
  assert.equal(mapa.has('400'), false);
});
