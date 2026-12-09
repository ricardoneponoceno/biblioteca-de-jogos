// Testes de integração de POST /contas-plataforma/steam/importar (#43):
// resolução de capas verticais em lote, fallback e preservação das capas da biblioteca.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, authedFetch } = require('../test-support/testapp');
const {
  STEAM_ASSETS_BASE_URL,
  steamLibraryCoverFallbackUrl,
} = require('../steam-covers');

let app;

before(async () => {
  app = await startTestApp();
});

after(async () => {
  if (app) await app.close();
});

const get = (path, opts) => authedFetch(app.baseUrl, path, { method: 'GET', ...opts });
const post = (path, opts) => authedFetch(app.baseUrl, path, { method: 'POST', ...opts });
const patch = (path, opts) => authedFetch(app.baseUrl, path, { method: 'PATCH', ...opts });

test('POST /contas-plataforma/steam/importar resolve library_capsule em lote, ignora jogos já com posse e não altera capas da biblioteca', async () => {
  const eu = await app.criarUsuario('steam_capas_u1');
  const steamPlatId = await app.criarPlataforma('Steam');

  const jogoExistenteId = await app.criarJogo('Jogo Já Possuído');
  const capaCatalogoOriginal = 'https://media.rawg.io/media/games/capa-original.jpg';
  await app.pool.query('UPDATE jogos SET capa = $1 WHERE id = $2', [capaCatalogoOriginal, jogoExistenteId]);
  await app.pool.query(
    `INSERT INTO posses (usuario_id, jogo_id, plataforma_id, identificador_externo)
     VALUES ($1, $2, $3, '10')`,
    [eu.id, jogoExistenteId, steamPlatId]
  );

  const jogoDestinoId = await app.criarJogo('Jogo Destino');
  const capaDestinoOriginal = 'https://media.rawg.io/media/games/capa-destino.jpg';
  await app.pool.query('UPDATE jogos SET capa = $1 WHERE id = $2', [capaDestinoOriginal, jogoDestinoId]);

  const linkRes = await post('/contas-plataforma', {
    token: eu.token,
    body: { plataforma_id: steamPlatId, identificador_externo: '76561198000000001' },
  });
  assert.equal(linkRes.status, 200);

  const originalFetch = globalThis.fetch;
  const originalSteamKey = process.env.STEAM_API_KEY;
  process.env.STEAM_API_KEY = 'fake-steam-key-for-test';

  let appIdsConsultadosNoBrowse = [];
  globalThis.fetch = async (url, options) => {
    const urlStr = String(url);
    if (urlStr.startsWith(app.baseUrl)) {
      return originalFetch(url, options);
    }
    if (urlStr.includes('IPlayerService/GetOwnedGames/v1')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            response: {
              games: [
                { appid: 10, name: 'Jogo Já Possuído' },
                { appid: 2246340, name: 'Jogo Novo Com Hash' },
                { appid: 555, name: 'Jogo Só Com Header' },
                { appid: 777, name: 'Jogo Delisted Sem StoreItem' },
              ],
            },
          };
        },
      };
    }
    if (urlStr.includes('IStoreBrowseService/GetItems/v1')) {
      const parsed = new URL(urlStr);
      const input = JSON.parse(parsed.searchParams.get('input_json'));
      appIdsConsultadosNoBrowse = input.ids.map((x) => x.appid);
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            response: {
              store_items: [
                {
                  appid: 2246340,
                  assets: {
                    asset_url_format: 'steam/apps/2246340/${FILENAME}?t=999',
                    library_capsule: 'e3fc16c6/library_600x900.jpg',
                    header: 'header.jpg',
                  },
                },
                {
                  appid: 555,
                  assets: {
                    asset_url_format: 'steam/apps/555/${FILENAME}?t=888',
                    header: 'header.jpg',
                  },
                },
              ],
            },
          };
        },
      };
    }
    throw new Error(`Fetch inesperado no teste: ${urlStr}`);
  };

  try {
    const impRes = await post('/contas-plataforma/steam/importar', { token: eu.token });
    assert.equal(impRes.status, 200);
    const impBody = await impRes.json();
    assert.equal(impBody.total_steam, 4);
    assert.equal(impBody.novos_pendentes, 3);

    assert.deepEqual(appIdsConsultadosNoBrowse, [2246340, 555, 777]);

    const pendRes = await get('/importacoes-pendentes', { token: eu.token });
    assert.equal(pendRes.status, 200);
    const pendentes = await pendRes.json();
    const porAppId = new Map(pendentes.map((p) => [p.identificador_externo, p]));

    assert.equal(
      porAppId.get('2246340').capa,
      `${STEAM_ASSETS_BASE_URL}steam/apps/2246340/e3fc16c6/library_600x900.jpg?t=999`
    );
    assert.equal(
      porAppId.get('555').capa,
      `${STEAM_ASSETS_BASE_URL}steam/apps/555/header.jpg?t=888`
    );
    assert.equal(
      porAppId.get('777').capa,
      steamLibraryCoverFallbackUrl('777')
    );

    const resolveRes = await patch(`/importacoes-pendentes/${porAppId.get('2246340').id}`, {
      token: eu.token,
      body: { jogo_id: jogoDestinoId },
    });
    assert.equal(resolveRes.status, 200);

    const checkJogos = await app.pool.query(
      'SELECT id, capa FROM jogos WHERE id IN ($1, $2) ORDER BY id',
      [jogoExistenteId, jogoDestinoId]
    );
    const mapaCapas = new Map(checkJogos.rows.map((r) => [r.id, r.capa]));
    assert.equal(mapaCapas.get(jogoExistenteId), capaCatalogoOriginal);
    assert.equal(mapaCapas.get(jogoDestinoId), capaDestinoOriginal);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalSteamKey === undefined) delete process.env.STEAM_API_KEY;
    else process.env.STEAM_API_KEY = originalSteamKey;
  }
});

test('POST /contas-plataforma/steam/importar segue funcionando com fallback library_600x900.jpg se IStoreBrowseService falhar', async () => {
  const eu = await app.criarUsuario('steam_capas_u2');
  const steamPlatId = await app.criarPlataforma('Steam');
  const linkRes = await post('/contas-plataforma', {
    token: eu.token,
    body: { plataforma_id: steamPlatId, identificador_externo: '76561198000000002' },
  });
  assert.equal(linkRes.status, 200);

  const originalFetch = globalThis.fetch;
  const originalSteamKey = process.env.STEAM_API_KEY;
  process.env.STEAM_API_KEY = 'fake-steam-key-for-test';

  globalThis.fetch = async (url, options) => {
    const urlStr = String(url);
    if (urlStr.startsWith(app.baseUrl)) {
      return originalFetch(url, options);
    }
    if (urlStr.includes('IPlayerService/GetOwnedGames/v1')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            response: {
              games: [{ appid: 268910, name: 'Cuphead' }],
            },
          };
        },
      };
    }
    if (urlStr.includes('IStoreBrowseService/GetItems/v1')) {
      return { ok: false, status: 500, async json() { return {}; } };
    }
    throw new Error(`Fetch inesperado no teste: ${urlStr}`);
  };

  try {
    const impRes = await post('/contas-plataforma/steam/importar', { token: eu.token });
    assert.equal(impRes.status, 200);
    const pendRes = await get('/importacoes-pendentes', { token: eu.token });
    const pendentes = await pendRes.json();
    assert.equal(pendentes.length, 1);
    assert.equal(pendentes[0].capa, steamLibraryCoverFallbackUrl('268910'));
  } finally {
    globalThis.fetch = originalFetch;
    if (originalSteamKey === undefined) delete process.env.STEAM_API_KEY;
    else process.env.STEAM_API_KEY = originalSteamKey;
  }
});
