// Testes unitários e de integração para resolução de SteamID/URL personalizada
// e match automático contra o catálogo global na importação da Steam.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, authedFetch } = require('../test-support/testapp');
const {
  extrairIdentificadorSteam,
  resolverSteamId64,
  construirIndiceCatalogoSteam,
  resolverMatchCatalogoSteam,
  classificarJogosSteam,
} = require('../steam-import');

let app;

before(async () => {
  app = await startTestApp();
});

after(async () => {
  if (app) await app.close();
});

const get = (path, opts) => authedFetch(app.baseUrl, path, { method: 'GET', ...opts });
const post = (path, opts) => authedFetch(app.baseUrl, path, { method: 'POST', ...opts });

test('extrairIdentificadorSteam reconhece SteamID64, /profiles/, /id/ e rejeita entradas inválidas', () => {
  assert.deepEqual(extrairIdentificadorSteam('76561198012345678'), {
    tipo: 'steamid64',
    valor: '76561198012345678',
  });
  assert.deepEqual(
    extrairIdentificadorSteam('https://steamcommunity.com/profiles/76561198012345678/games/?tab=all'),
    { tipo: 'steamid64', valor: '76561198012345678' }
  );
  assert.deepEqual(
    extrairIdentificadorSteam('steamcommunity.com/id/Meu_Apelido-99/'),
    { tipo: 'vanity', valor: 'Meu_Apelido-99' }
  );
  assert.deepEqual(extrairIdentificadorSteam('apelido_valido'), {
    tipo: 'vanity',
    valor: 'apelido_valido',
  });

  assert.equal(extrairIdentificadorSteam('').tipo, 'invalido');
  assert.equal(extrairIdentificadorSteam('123456').tipo, 'invalido');
  assert.equal(extrairIdentificadorSteam('https://steamcommunity.com/profiles/12345').tipo, 'invalido');
  assert.equal(extrairIdentificadorSteam('https://example.com/id/fulano').tipo, 'invalido');
  assert.equal(extrairIdentificadorSteam('nome com espaco').tipo, 'invalido');
});

test('resolverSteamId64 resolve /id/ via ResolveVanityURL e trata erros 400/422/500/502', async () => {
  let fetchChamado = false;
  const direto = await resolverSteamId64('https://steamcommunity.com/profiles/76561198000000111/', {
    fetchImpl: async () => {
      fetchChamado = true;
      throw new Error('Não deveria chamar fetch para SteamID64 direto');
    },
  });
  assert.equal(direto, '76561198000000111');
  assert.equal(fetchChamado, false);

  const resolvido = await resolverSteamId64('https://steamcommunity.com/id/gabelogan/', {
    steamApiKey: 'fake-key',
    fetchImpl: async (url) => {
      assert.ok(String(url).includes('ISteamUser/ResolveVanityURL/v1/'));
      assert.ok(String(url).includes('vanityurl=gabelogan'));
      return {
        ok: true,
        status: 200,
        async json() {
          return { response: { success: 1, steamid: '76561197960287930' } };
        },
      };
    },
  });
  assert.equal(resolvido, '76561197960287930');

  await assert.rejects(
    () =>
      resolverSteamId64('https://steamcommunity.com/id/naoexiste', {
        steamApiKey: 'fake-key',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            return { response: { success: 42, message: 'No match' } };
          },
        }),
      }),
    (err) => err.status === 422
  );

  await assert.rejects(
    () =>
      resolverSteamId64('https://steamcommunity.com/id/semchave', {
        steamApiKey: '',
      }),
    (err) => err.status === 500
  );

  await assert.rejects(
    () =>
      resolverSteamId64('https://steamcommunity.com/id/errohttp', {
        steamApiKey: 'fake-key',
        fetchImpl: async () => ({ ok: false, status: 503 }),
      }),
    (err) => err.status === 502
  );
});

test('resolverMatchCatalogoSteam e classificarJogosSteam respeitam prioridade, ambiguidade e deduplicação', () => {
  const indice = construirIndiceCatalogoSteam({
    jogos: [
      { id: 1, titulo: 'Batman: Arkham Knight' },
      { id: 2, titulo: "Amerzone - The Explorer's Legacy" },
      { id: 3, titulo: "Amerzone: The Explorer's Legacy" },
      { id: 4, titulo: 'Nome Diferente No Catálogo' },
      { id: 5, titulo: 'Conflito A' },
      { id: 6, titulo: 'Conflito B' },
      { id: 7, titulo: 'Hades' },
    ],
    vinculosAppId: [
      { identificador_externo: '1001', jogo_id: 4 },
      { identificador_externo: '2002', jogo_id: 5 },
      { identificador_externo: '2002', jogo_id: 6 },
    ],
  });

  // AppID inequívoco casa mesmo com título divergente
  const mApp = resolverMatchCatalogoSteam(indice, '1001', 'Titulo Steam Qualquer');
  assert.equal(mApp.jogo.id, 4);
  assert.equal(mApp.origem, 'appid');

  // AppID ambíguo (aponta para >1 jogo_id) -> null
  assert.equal(resolverMatchCatalogoSteam(indice, '2002', 'Conflito A'), null);

  // Nível 1 único casa ignorando ™ e pontuação
  const mN1 = resolverMatchCatalogoSteam(indice, '9999', 'Batman™: Arkham Knight');
  assert.equal(mN1.jogo.id, 1);
  assert.equal(mN1.origem, 'titulo_n1');

  // Nível 1 ambíguo (remakes com mesmo título normalizado) -> null
  assert.equal(resolverMatchCatalogoSteam(indice, '8888', "Amerzone: The Explorer's Legacy"), null);

  // Edição diferente (Nível 2) não casa automaticamente
  assert.equal(resolverMatchCatalogoSteam(indice, '7777', 'Hades: Complete Edition'), null);

  // Dois appids distintos casando com o mesmo jogo_id na mesma rodada não duplicam posse
  const resLote = classificarJogosSteam({
    jogosSteam: [
      { appid: 111, name: 'Batman™: Arkham Knight' },
      { appid: 112, name: 'Batman: Arkham Knight' },
    ],
    indice,
    ehAdmin: false,
    possesUsuarioNaSteam: [],
  });
  assert.equal(resLote.possesParaCriar.length, 1);
  assert.equal(resLote.jaPossuidos, 1);
  assert.equal(resLote.pendentesParaInserir.length, 0);
});

test('POST /contas-plataforma aceita URL /profiles/ e /id/ para Steam e mantém comportamento genérico noutras plataformas', async () => {
  const usuario = await app.criarUsuario('steam_link_user');
  const steamPlatId = await app.criarPlataforma('Steam');
  const gogPlatId = await app.criarPlataforma('GOG');

  const originalFetch = globalThis.fetch;
  const originalSteamKey = process.env.STEAM_API_KEY;
  process.env.STEAM_API_KEY = 'fake-steam-key-vanity';

  globalThis.fetch = async (url, options) => {
    const urlStr = String(url);
    if (urlStr.startsWith(app.baseUrl)) return originalFetch(url, options);
    if (urlStr.includes('ResolveVanityURL')) {
      if (urlStr.includes('vanityurl=usuario_ok')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return { response: { success: 1, steamid: '76561198000000999' } };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { response: { success: 42 } };
        },
      };
    }
    throw new Error(`Fetch inesperado: ${urlStr}`);
  };

  try {
    // URL /profiles/ -> extrai SteamID64 sem chamar ResolveVanityURL
    const rProf = await post('/contas-plataforma', {
      token: usuario.token,
      body: {
        plataforma_id: steamPlatId,
        identificador_externo: 'https://steamcommunity.com/profiles/76561198000000555/games/?tab=all',
      },
    });
    assert.equal(rProf.status, 200);
    assert.equal((await rProf.json()).identificador_externo, '76561198000000555');

    // URL /id/ -> resolve via ResolveVanityURL e salva SteamID64 canônico
    const rVanity = await post('/contas-plataforma', {
      token: usuario.token,
      body: {
        plataforma_id: steamPlatId,
        identificador_externo: 'https://steamcommunity.com/id/usuario_ok/',
      },
    });
    assert.equal(rVanity.status, 200);
    assert.equal((await rVanity.json()).identificador_externo, '76561198000000999');

    // Vanity inexistente -> 422
    const rNotFound = await post('/contas-plataforma', {
      token: usuario.token,
      body: {
        plataforma_id: steamPlatId,
        identificador_externo: 'https://steamcommunity.com/id/inexistente',
      },
    });
    assert.equal(rNotFound.status, 422);

    // Formato inválido -> 400
    const rInvalid = await post('/contas-plataforma', {
      token: usuario.token,
      body: {
        plataforma_id: steamPlatId,
        identificador_externo: 'https://google.com/perfil',
      },
    });
    assert.equal(rInvalid.status, 400);

    // Outra plataforma não sofre validação Steam
    const rGog = await post('/contas-plataforma', {
      token: usuario.token,
      body: {
        plataforma_id: gogPlatId,
        identificador_externo: 'minha-conta-gog',
      },
    });
    assert.equal(rGog.status, 200);
    assert.equal((await rGog.json()).identificador_externo, 'minha-conta-gog');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalSteamKey === undefined) delete process.env.STEAM_API_KEY;
    else process.env.STEAM_API_KEY = originalSteamKey;
  }
});

test('POST /contas-plataforma/steam/importar faz match automático (AppID + Nível 1), preenche posse manual e deixa só não encontrados/ambíguos pendentes', async () => {
  const eu = await app.criarUsuario('steam_auto_eu');
  const outro = await app.criarUsuario('steam_auto_outro');
  const terceiro = await app.criarUsuario('steam_auto_terceiro');
  const admin = await app.criarUsuario('steam_auto_admin', { isAdmin: true });
  const steamPlatId = await app.criarPlataforma('Steam');
  const epicPlatId = await app.criarPlataforma('Epic');

  // 1) Jogo já possuído por mim na Steam com appid 10
  const jJaMeuId = await app.criarJogo('Portal 2');
  await app.pool.query(
    `INSERT INTO posses (usuario_id, jogo_id, plataforma_id, identificador_externo) VALUES ($1, $2, $3, '10')`,
    [eu.id, jJaMeuId, steamPlatId]
  );

  // 2) Jogo já possuído manualmente por mim na Steam (identificador_externo NULL)
  const jManualSteamId = await app.criarJogo('Hollow Knight');
  const posseManualRes = await app.pool.query(
    `INSERT INTO posses (usuario_id, jogo_id, plataforma_id) VALUES ($1, $2, $3) RETURNING id`,
    [eu.id, jManualSteamId, steamPlatId]
  );
  const posseManualId = posseManualRes.rows[0].id;

  // 3) Jogo no catálogo vinculado por outro usuário ao appid 30 (título diferente na Steam)
  const jPorOutroAppId = await app.criarJogo('Celeste');
  await app.pool.query(
    `INSERT INTO posses (usuario_id, jogo_id, plataforma_id, identificador_externo) VALUES ($1, $2, $3, '30')`,
    [outro.id, jPorOutroAppId, steamPlatId]
  );

  // 4) Jogo no catálogo vinculado via curadoria do admin ao appid 40
  const jPorAdminAppId = await app.criarJogo('Disco Elysium');
  await app.pool.query(
    `INSERT INTO importacoes_pendentes (usuario_id, plataforma_id, identificador_externo, titulo, jogo_id, resolvido_em)
     VALUES ($1, $2, '40', 'Disco Elysium - The Final Cut', $3, now())`,
    [admin.id, steamPlatId, jPorAdminAppId]
  );

  // 5) Jogo no catálogo que eu já possuo na Epic (não na Steam) — deve casar via Nível 1 e criar posse Steam
  const jNivel1Id = await app.criarJogo('Batman: Arkham Knight');
  await app.criarPosse(eu.id, jNivel1Id, epicPlatId);

  // 6) AppID ambíguo (60 vinculado a dois jogos distintos) -> deve ir para pendentes
  const jConfA = await app.criarJogo('Jogo Conflito Alpha');
  const jConfB = await app.criarJogo('Jogo Conflito Beta');
  await app.pool.query(
    `INSERT INTO posses (usuario_id, jogo_id, plataforma_id, identificador_externo) VALUES ($1, $2, $3, '60')`,
    [outro.id, jConfA, steamPlatId]
  );
  await app.pool.query(
    `INSERT INTO posses (usuario_id, jogo_id, plataforma_id, identificador_externo) VALUES ($1, $2, $3, '60')`,
    [terceiro.id, jConfB, steamPlatId]
  );

  // 7) Remakes com mesmo título normalizado Nível 1 -> deve ir para pendentes
  await app.criarJogo("Amerzone - The Explorer's Legacy");
  await app.criarJogo("Amerzone: The Explorer's Legacy");

  // 8) Jogo base no catálogo para testar edição divergente (Nível 2) -> deve ir para pendentes
  await app.criarJogo('Hades');

  // Vincula conta Steam do usuário
  const linkRes = await post('/contas-plataforma', {
    token: eu.token,
    body: { plataforma_id: steamPlatId, identificador_externo: '76561198000000123' },
  });
  assert.equal(linkRes.status, 200);

  const originalFetch = globalThis.fetch;
  const originalSteamKey = process.env.STEAM_API_KEY;
  process.env.STEAM_API_KEY = 'fake-steam-key-auto';

  let appIdsConsultadosNoBrowse = [];
  globalThis.fetch = async (url, options) => {
    const urlStr = String(url);
    if (urlStr.startsWith(app.baseUrl)) return originalFetch(url, options);
    if (urlStr.includes('IPlayerService/GetOwnedGames/v1')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            response: {
              games: [
                { appid: 10, name: 'Portal 2' },
                { appid: 20, name: 'Hollow Knight™' },
                { appid: 30, name: 'Celeste (Steam Name)' },
                { appid: 40, name: 'Disco Elysium - The Final Cut' },
                { appid: 50, name: 'Batman™: Arkham Knight' },
                { appid: 60, name: 'Jogo Conflito Alpha' },
                { appid: 70, name: "Amerzone: The Explorer's Legacy" },
                { appid: 80, name: 'Hades: Complete Edition' },
                { appid: 90, name: 'Jogo Inexistente No Catalogo' },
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
          return { response: { store_items: [] } };
        },
      };
    }
    throw new Error(`Fetch inesperado: ${urlStr}`);
  };

  try {
    const imp1 = await post('/contas-plataforma/steam/importar', { token: eu.token });
    assert.equal(imp1.status, 200);
    const body1 = await imp1.json();

    assert.equal(body1.total_steam, 9);
    assert.equal(body1.ja_possuidos, 2); // appid 10 + posse manual appid 20
    assert.equal(body1.adicionados_automaticamente, 3); // appids 30, 40, 50
    assert.equal(body1.novos_pendentes, 4); // appids 60, 70, 80, 90
    assert.deepEqual(
      body1.jogos_adicionados.map((j) => j.titulo),
      ['Batman: Arkham Knight', 'Celeste', 'Disco Elysium']
    );

    // StoreBrowse só é consultado para os 4 pendentes (nunca para os 5 já possuídos/auto-adicionados)
    assert.deepEqual(appIdsConsultadosNoBrowse.sort((a, b) => a - b), [60, 70, 80, 90]);

    // Posse manual pré-existente recebeu backfill do identificador_externo = '20'
    const manualCheck = await app.pool.query('SELECT identificador_externo FROM posses WHERE id = $1', [posseManualId]);
    assert.equal(manualCheck.rows[0].identificador_externo, '20');

    // Posses criadas automaticamente têm identificador_externo correto e midia_fisica = false
    const possesSteam = await app.pool.query(
      `SELECT jogo_id, identificador_externo, midia_fisica
       FROM posses
       WHERE usuario_id = $1 AND plataforma_id = $2
       ORDER BY identificador_externo::int`,
      [eu.id, steamPlatId]
    );
    assert.deepEqual(
      possesSteam.rows.map((r) => ({
        jogo_id: r.jogo_id,
        appid: r.identificador_externo,
        midia_fisica: r.midia_fisica,
      })),
      [
        { jogo_id: jJaMeuId, appid: '10', midia_fisica: false },
        { jogo_id: jManualSteamId, appid: '20', midia_fisica: false },
        { jogo_id: jPorOutroAppId, appid: '30', midia_fisica: false },
        { jogo_id: jPorAdminAppId, appid: '40', midia_fisica: false },
        { jogo_id: jNivel1Id, appid: '50', midia_fisica: false },
      ]
    );

    // Pendentes contêm exatamente 60, 70, 80, 90
    const pendRes = await get('/importacoes-pendentes', { token: eu.token });
    const pendentes = await pendRes.json();
    assert.deepEqual(
      pendentes.map((p) => p.identificador_externo).sort((a, b) => Number(a) - Number(b)),
      ['60', '70', '80', '90']
    );

    // Reimportação é 100% idempotente
    const imp2 = await post('/contas-plataforma/steam/importar', { token: eu.token });
    assert.equal(imp2.status, 200);
    const body2 = await imp2.json();
    assert.equal(body2.total_steam, 9);
    assert.equal(body2.ja_possuidos, 5);
    assert.equal(body2.adicionados_automaticamente, 0);
    assert.deepEqual(body2.jogos_adicionados, []);
    assert.equal(body2.novos_pendentes, 4);

    // Admin curadoria pula Nível 1 inequívoco ('Batman™: Arkham Knight'), mantém remake ambíguo pendente e NÃO cria posses
    const linkAdmin = await post('/contas-plataforma', {
      token: admin.token,
      body: { plataforma_id: steamPlatId, identificador_externo: '76561198000000123' },
    });
    assert.equal(linkAdmin.status, 200);

    const impAdmin = await post('/contas-plataforma/steam/importar', { token: admin.token });
    assert.equal(impAdmin.status, 200);
    const bodyAdmin = await impAdmin.json();
    assert.equal(bodyAdmin.adicionados_automaticamente, 0);
    assert.deepEqual(bodyAdmin.jogos_adicionados, []);
    // Admin pula: 10, 20, 30, 40, 50 (já tem posse ou Nível 1 único) e 60 (já tem appid em posses) -> 6 no catálogo; 70, 80, 90 pendentes
    assert.equal(bodyAdmin.ja_no_catalogo, 6);
    assert.equal(bodyAdmin.novos_pendentes, 3);

    const possesAdmin = await app.pool.query('SELECT * FROM posses WHERE usuario_id = $1', [admin.id]);
    assert.equal(possesAdmin.rows.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalSteamKey === undefined) delete process.env.STEAM_API_KEY;
    else process.env.STEAM_API_KEY = originalSteamKey;
  }
});
