// Testes unitários e de integração para o importador da Epic Games Store (Issue #4),
// padronização da migration 0018 e fila multi-plataforma (Steam + EPIC).

const fs = require('fs');
const path = require('path');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, authedFetch } = require('../test-support/testapp');
const {
  limparCacheCatalogoEpic,
  extrairAuthorizationCodeEpic,
  normalizarDataIsoEpic,
  extrairCapaCatalogoEpic,
  deveSubstituirCapaPorVerticalEpic,
  avaliarItemCatalogoEpic,
} = require('../epic-import');

let app;

before(async () => {
  app = await startTestApp();
});

beforeEach(() => {
  limparCacheCatalogoEpic();
});

after(async () => {
  if (app) await app.close();
});

const get = (p, opts) => authedFetch(app.baseUrl, p, { method: 'GET', ...opts });
const post = (p, opts) => authedFetch(app.baseUrl, p, { method: 'POST', ...opts });
const patch = (p, opts) => authedFetch(app.baseUrl, p, { method: 'PATCH', ...opts });
const del = (p, opts) => authedFetch(app.baseUrl, p, { method: 'DELETE', ...opts });

test('extrairAuthorizationCodeEpic aceita código puro, JSON completo, tabela copiável e URL, e detecta null', () => {
  assert.deepEqual(extrairAuthorizationCodeEpic('a1b2c3d4e5f60123456789abcdef0123'), {
    ok: true,
    codigo: 'a1b2c3d4e5f60123456789abcdef0123',
  });

  const jsonCompleto = JSON.stringify({
    redirectUrl: 'https://localhost/launcher/authorized?code=ff00112233445566778899aabbccddeeff',
    authorizationCode: 'ff00112233445566778899aabbccddeeff',
    exchangeCode: null,
    sid: null,
  });
  assert.deepEqual(extrairAuthorizationCodeEpic(jsonCompleto), {
    ok: true,
    codigo: 'ff00112233445566778899aabbccddeeff',
  });

  // Cópia textual de visualizador JSON (ex.: Firefox)
  assert.deepEqual(
    extrairAuthorizationCodeEpic('redirectUrl\t"https://localhost"\nauthorizationCode\t"1234567890abcdef1234567890abcdef"'),
    { ok: true, codigo: '1234567890abcdef1234567890abcdef' }
  );

  // URL de redirect
  assert.deepEqual(
    extrairAuthorizationCodeEpic('https://localhost/launcher/authorized?code=abcdef1234567890abcdef1234567890'),
    { ok: true, codigo: 'abcdef1234567890abcdef1234567890' }
  );

  // authorizationCode null (usuário deslogado na Epic)
  const jsonNull = extrairAuthorizationCodeEpic('{"redirectUrl":null,"authorizationCode":null,"sid":null}');
  assert.equal(jsonNull.ok, false);
  assert.match(jsonNull.motivo, /vazio \(null\)/i);

  assert.equal(extrairAuthorizationCodeEpic('').ok, false);
  assert.equal(extrairAuthorizationCodeEpic('curto123').ok, false);
});

test('normalizarDataIsoEpic, extrairCapaCatalogoEpic e avaliarItemCatalogoEpic filtram DLCs/extras/logos', () => {
  assert.equal(normalizarDataIsoEpic('2021-12-25T16:05:12.000Z'), '2021-12-25');
  assert.equal(normalizarDataIsoEpic('2024-02-29'), '2024-02-29');
  assert.equal(normalizarDataIsoEpic('2023-02-29'), null);
  assert.equal(normalizarDataIsoEpic('invalida'), null);

  // Prioriza DieselGameBoxTall e nunca escolhe DieselGameBoxLogo transparente
  assert.equal(
    extrairCapaCatalogoEpic([
      { type: 'DieselGameBoxLogo', url: 'https://cdn1.epicgames.com/logo.png' },
      { type: 'OfferImageWide', url: 'https://cdn1.epicgames.com/wide.jpg' },
      { type: 'DieselGameBoxTall', url: 'https://cdn1.epicgames.com/tall.jpg' },
    ]),
    'https://cdn1.epicgames.com/tall.jpg'
  );

  // Quando só há logo transparente, retorna null
  assert.equal(
    extrairCapaCatalogoEpic([{ type: 'DieselGameBoxLogo', url: 'https://cdn1.epicgames.com/logo.png' }]),
    null
  );

  // Jogo base válido
  const base = avaliarItemCatalogoEpic({
    title: 'Control',
    categories: [{ path: 'games' }, { path: 'applications' }],
    keyImages: [{ type: 'OfferImageTall', url: 'https://cdn1.epicgames.com/control-tall.jpg' }],
  });
  assert.deepEqual(base, {
    ehJogoBase: true,
    titulo: 'Control',
    capa: 'https://cdn1.epicgames.com/control-tall.jpg',
    capaVertical: 'https://cdn1.epicgames.com/control-tall.jpg',
  });

  // Jogo base só com capa horizontal -> capaVertical fica null
  const baseSoWide = avaliarItemCatalogoEpic({
    title: 'Old Game',
    categories: [{ path: 'games' }],
    keyImages: [{ type: 'OfferImageWide', url: 'https://cdn1.epicgames.com/old-1920x1080.jpg' }],
  });
  assert.equal(baseSoWide.capa, 'https://cdn1.epicgames.com/old-1920x1080.jpg');
  assert.equal(baseSoWide.capaVertical, null);

  // Critério de auto-cura de capas
  const verticalEpic = 'https://cdn1.epicgames.com/spt-assets/game-tall.jpg';
  assert.equal(deveSubstituirCapaPorVerticalEpic('', verticalEpic), true);
  assert.equal(deveSubstituirCapaPorVerticalEpic('#N/A', verticalEpic), true);
  assert.equal(deveSubstituirCapaPorVerticalEpic('https://media.rawg.io/media/games/abc.jpg', verticalEpic), true);
  assert.equal(deveSubstituirCapaPorVerticalEpic('https://assets.nintendo.com/image/upload/c_fill,w_1200/switch.jpg', verticalEpic), true);
  assert.equal(deveSubstituirCapaPorVerticalEpic('https://encrypted-tbn0.gstatic.com/images?q=tbn:123', verticalEpic), true);
  assert.equal(deveSubstituirCapaPorVerticalEpic('https://cdn1.epicgames.com/offer/EGS_Game_S5-1920x1080-abc.jpg', verticalEpic), true);
  assert.equal(deveSubstituirCapaPorVerticalEpic('https://cdn.akamai.steamstatic.com/steam/apps/10/header.jpg', verticalEpic), true);
  // Preserva IGDB, HLTB e Steam vertical 600x900
  assert.equal(deveSubstituirCapaPorVerticalEpic('https://images.igdb.com/igdb/image/upload/t_original/co123.jpg', verticalEpic), false);
  assert.equal(deveSubstituirCapaPorVerticalEpic('https://howlongtobeat.com/games/123_Game.jpg', verticalEpic), false);
  assert.equal(deveSubstituirCapaPorVerticalEpic('https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/10/library_600x900.jpg', verticalEpic), false);

  // DLC com mainGameItem -> descartado
  assert.equal(
    avaliarItemCatalogoEpic({
      title: 'Control - The Foundation',
      mainGameItem: { id: 'base_id_123' },
      categories: [{ path: 'addons' }, { path: 'applications' }],
    }).ehJogoBase,
    false
  );

  // Trilha sonora / digitalextras -> descartado
  assert.equal(
    avaliarItemCatalogoEpic({
      title: 'Death Stranding Soundtrack',
      categories: [{ path: 'digitalextras' }, { path: 'applications' }],
    }).ehJogoBase,
    false
  );

  // Audience interno sem categoria games/applications -> descartado
  assert.equal(
    avaliarItemCatalogoEpic({
      title: 'GeneralAudience',
      categories: [{ path: 'audience' }],
    }).ehJogoBase,
    false
  );
});

test('Migration 0018 consolida "Epic" -> "EPIC" preservando vínculos e expõe epicImportEnabled em GET /config', async () => {
  const cfgRes = await get('/config');
  assert.equal(cfgRes.status, 200);
  const cfg = await cfgRes.json();
  assert.equal(cfg.epicImportEnabled, true);
  assert.ok(String(cfg.epicAuthUrl).includes('34a02cf8f4414e29b15921876da36f9a'));

  const sql0018 = fs.readFileSync(
    path.join(__dirname, '..', 'db', 'migrations', '0018_importador_epic.sql'),
    'utf8'
  );

  // Simula banco dev com 'Epic' tendo posse + 'EPIC' já existente
  const epicMixedId = await app.criarPlataforma('Epic');
  const u = await app.criarUsuario('migr_0018_user');
  const j = (
    await app.pool.query(
      "INSERT INTO jogos (titulo, plataforma) VALUES ('Alan Wake 2 (0018)', 'Epic') RETURNING id"
    )
  ).rows[0].id;
  await app.criarPosse(u.id, j, epicMixedId);

  await app.pool.query(sql0018);
  await app.pool.query(sql0018);

  const plats = await app.pool.query("SELECT id, nome FROM plataformas WHERE LOWER(nome) = 'epic'");
  assert.equal(plats.rows.length, 1);
  assert.equal(plats.rows[0].nome, 'EPIC');

  const jogoRow = await app.pool.query('SELECT plataforma FROM jogos WHERE id = $1', [j]);
  assert.equal(jogoRow.rows[0].plataforma, 'EPIC');

  const bibRes = await get('/biblioteca', { token: u.token });
  const bib = await bibRes.json();
  assert.equal(bib.length, 1);
  assert.equal(bib[0].plataforma_nome, 'EPIC');
});

test('POST /contas-plataforma/epic/importar pagina biblioteca, filtra extras, faz auto-match, preenche data_aquisicao sem sobrescrever manual, revoga token e protege troca de conta', async () => {
  const eu = await app.criarUsuario('epic_import_eu');
  const outro = await app.criarUsuario('epic_import_outro');
  const admin = await app.criarUsuario('epic_import_admin', { isAdmin: true });

  const platRes = await app.pool.query("SELECT id FROM plataformas WHERE nome = 'EPIC'");
  const epicPlatId = platRes.rows[0].id;
  const steamPlatId = await app.criarPlataforma('Steam');

  // 1) Posse legada na EPIC sem identificador_externo, sem data_aquisicao e com banner horizontal antigo -> deve ganhar ID + data_aquisicao + capa vertical!
  const jLegadoSemData = await app.criarJogo('Alan Wake Remastered');
  await app.pool.query(
    "UPDATE jogos SET capa = 'https://cdn1.epicgames.com/offer/EGS_AlanWake_1920x1080.jpg' WHERE id = $1",
    [jLegadoSemData]
  );
  const posseLegadaSemDataId = (
    await app.pool.query(
      'INSERT INTO posses (usuario_id, jogo_id, plataforma_id) VALUES ($1, $2, $3) RETURNING id',
      [eu.id, jLegadoSemData, epicPlatId]
    )
  ).rows[0].id;

  // 2) Posse legada na EPIC com data_aquisicao manual e capa IGDB curada -> deve ganhar ID mas PRESERVAR data manual e capa IGDB!
  const jLegadoDataManual = await app.criarJogo('Subnautica');
  await app.pool.query(
    "UPDATE jogos SET capa = 'https://images.igdb.com/igdb/image/upload/t_original/co1sub.jpg' WHERE id = $1",
    [jLegadoDataManual]
  );
  const posseDataManualId = (
    await app.pool.query(
      "INSERT INTO posses (usuario_id, jogo_id, plataforma_id, data_aquisicao) VALUES ($1, $2, $3, '2018-12-14') RETURNING id",
      [eu.id, jLegadoDataManual, epicPlatId]
    )
  ).rows[0].id;

  // 3) Jogo no catálogo para auto-match Nível 1 (ignorando ™ e pontuação)
  const jAutoNivel1 = await app.criarJogo('Death Stranding');

  // 4) Jogo no catálogo vinculado por outro usuário ao catalogItemId 'cid_conhecido'
  const jPorIdExterno = await app.criarJogo('Sifu');
  await app.pool.query(
    "INSERT INTO posses (usuario_id, jogo_id, plataforma_id, identificador_externo) VALUES ($1, $2, $3, 'cid_conhecido')",
    [outro.id, jPorIdExterno, epicPlatId]
  );

  // 5) Posse legada com título diferente da loja ('Tomb Raider GOTY' vs 'Tomb Raider GAME OF THE YEAR EDITION') e capa '#N/A'
  //    -> cairá nos pendentes e ao resolver via PATCH deve vincular na posse legada sem erro 409 e curar a capa para vertical!
  const jTombLegado = await app.criarJogo('Tomb Raider GOTY');
  await app.pool.query("UPDATE jogos SET capa = '#N/A' WHERE id = $1", [jTombLegado]);
  const posseTombLegadaId = (
    await app.pool.query(
      'INSERT INTO posses (usuario_id, jogo_id, plataforma_id) VALUES ($1, $2, $3) RETURNING id',
      [eu.id, jTombLegado, epicPlatId]
    )
  ).rows[0].id;

  // Pendente pré-existente da Steam que NÃO pode ser apagado ao importar da EPIC
  await app.pool.query(
    `INSERT INTO importacoes_pendentes (usuario_id, plataforma_id, identificador_externo, titulo, capa)
     VALUES ($1, $2, '999888', 'Pendente Da Steam Intacto', 'https://example.com/steam.jpg')`,
    [eu.id, steamPlatId]
  );

  const originalFetch = globalThis.fetch;
  const tokensRevogados = [];

  globalThis.fetch = async (url, options) => {
    const urlStr = String(url);
    if (urlStr.startsWith(app.baseUrl)) return originalFetch(url, options);

    // 1. OAuth token exchange
    if (urlStr.includes('/account/api/oauth/token')) {
      const bodyStr = String(options && options.body);
      if (bodyStr.includes('code=codigocontaprincipal000000000001')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              access_token: 'tok_efemero_principal',
              refresh_token: 'ref_nunca_salvo',
              token_type: 'bearer',
              account_id: 'acc_ricardo_111',
              displayName: 'RickEpic',
            };
          },
        };
      }
      if (bodyStr.includes('code=codigooutraconta0000000000000002')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              access_token: 'tok_efemero_outra',
              token_type: 'bearer',
              account_id: 'acc_larissa_222',
              displayName: 'LariEpic',
            };
          },
        };
      }
      return {
        ok: false,
        status: 400,
        async json() {
          return { errorCode: 'errors.com.epicgames.account.oauth.authorization_code_not_found' };
        },
      };
    }

    // 2. Kill session
    if (urlStr.includes('/account/api/oauth/sessions/kill/')) {
      tokensRevogados.push(decodeURIComponent(urlStr.split('/kill/')[1]));
      return { ok: true, status: 204, async json() { return {}; } };
    }

    // 3. Library items (2 páginas via nextCursor + itens ignorados: ue, PRIVATE, duplicata Mac/Win, DLC, soundtrack)
    if (urlStr.includes('/library/api/public/items')) {
      const u = new URL(urlStr);
      const cursor = u.searchParams.get('cursor');
      if (!cursor) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              records: [
                { namespace: 'ns1', catalogItemId: 'cid_alan', appName: 'AlanWakeRem', acquisitionDate: '2023-10-20T10:00:00.000Z' },
                { namespace: 'ns2', catalogItemId: 'cid_subnautica', appName: 'Subnautica', acquisitionDate: '2019-01-01T00:00:00.000Z' },
                // Duplicata Mac do mesmo catalogItemId com data posterior -> mantém 2019-01-01 sem contar como extra ignorado
                { namespace: 'ns2', catalogItemId: 'cid_subnautica', appName: 'SubnauticaMac', acquisitionDate: '2020-01-01T00:00:00.000Z' },
                { namespace: 'ue', catalogItemId: 'cid_ue_asset', appName: 'UE_5.4' },
                { namespace: 'ns_priv', catalogItemId: 'cid_priv', appName: 'BetaBuild', sandboxType: 'PRIVATE' },
                // Sem acquisitionDate aqui -> será preenchida via entitlements!
                { namespace: 'ns3', catalogItemId: 'cid_death', appName: 'DeathStranding' },
              ],
              responseMetadata: { nextCursor: 'cursor_pag_2' },
            };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            records: [
              { namespace: 'ns4', catalogItemId: 'cid_conhecido', appName: 'SifuApp', acquisitionDate: '2024-12-31T16:00:00.000Z' },
              { namespace: 'ns5', catalogItemId: 'cid_tomb_goty', appName: 'TombGoty', acquisitionDate: '2021-12-30T16:00:00.000Z' },
              { namespace: 'ns6', catalogItemId: 'cid_inedito', appName: 'JogoInedito', acquisitionDate: '2025-05-10T12:00:00.000Z' },
              { namespace: 'ns3', catalogItemId: 'cid_dlc', appName: 'DeathDLC' },
              { namespace: 'ns3', catalogItemId: 'cid_ost', appName: 'DeathOST' },
            ],
            responseMetadata: {},
          };
        },
      };
    }

    // 4. Entitlements fallback para grantDate
    if (urlStr.includes('/entitlement/api/account/')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return [
            { catalogItemId: 'cid_death', grantDate: '2022-12-25T16:00:00.000Z' },
          ];
        },
      };
    }

    // 5. Catalog bulk/items
    if (urlStr.includes('/catalog/api/shared/namespace/')) {
      const catalogoFake = {
        cid_alan: {
          id: 'cid_alan',
          title: 'Alan Wake Remastered',
          categories: [{ path: 'games' }, { path: 'applications' }],
          keyImages: [{ type: 'DieselGameBoxTall', url: 'https://cdn1.epicgames.com/alan-tall.jpg' }],
        },
        cid_subnautica: {
          id: 'cid_subnautica',
          title: 'Subnautica',
          categories: [{ path: 'games' }],
          keyImages: [{ type: 'DieselGameBoxTall', url: 'https://cdn1.epicgames.com/sub-tall.jpg' }],
        },
        cid_death: {
          id: 'cid_death',
          title: 'DEATH STRANDING™',
          categories: [{ path: 'games' }, { path: 'applications' }],
        },
        cid_conhecido: {
          id: 'cid_conhecido',
          title: 'Sifu - Deluxe Edition Name On Epic',
          categories: [{ path: 'games' }],
        },
        cid_tomb_goty: {
          id: 'cid_tomb_goty',
          title: 'Tomb Raider GAME OF THE YEAR EDITION',
          categories: [{ path: 'games' }],
          keyImages: [{ type: 'DieselGameBoxTall', url: 'https://cdn1.epicgames.com/tomb-tall.jpg' }],
        },
        cid_inedito: {
          id: 'cid_inedito',
          title: 'Jogo Exclusivo Epic Novo',
          categories: [{ path: 'games' }],
          keyImages: [
            { type: 'DieselGameBoxLogo', url: 'https://cdn1.epicgames.com/inedito-logo.png' },
            { type: 'OfferImageWide', url: 'https://cdn1.epicgames.com/inedito-wide.jpg' },
          ],
        },
        cid_dlc: {
          id: 'cid_dlc',
          title: 'Death Stranding Add-On',
          mainGameItem: { id: 'cid_death' },
          categories: [{ path: 'addons' }, { path: 'applications' }],
        },
        cid_ost: {
          id: 'cid_ost',
          title: 'Death Stranding Digital Soundtrack',
          categories: [{ path: 'digitalextras' }, { path: 'applications' }],
        },
      };

      const u = new URL(urlStr);
      const ids = u.searchParams.getAll('id');
      const resp = {};
      for (const id of ids) {
        if (catalogoFake[id]) resp[id] = catalogoFake[id];
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return resp;
        },
      };
    }

    throw new Error(`Fetch inesperado no teste Epic: ${urlStr}`);
  };

  try {
    // Código inválido -> 422
    const rInvalido = await post('/contas-plataforma/epic/importar', {
      token: eu.token,
      body: { codigo: 'codigoinexistente000000000000000' },
    });
    assert.equal(rInvalido.status, 422);

    // Importação válida aceitando JSON completo colado da Epic
    const rImp = await post('/contas-plataforma/epic/importar', {
      token: eu.token,
      body: {
        codigo: JSON.stringify({
          redirectUrl: 'https://localhost/launcher/authorized?code=codigocontaprincipal000000000001',
          authorizationCode: 'codigocontaprincipal000000000001',
        }),
      },
    });
    assert.equal(rImp.status, 200);
    const body = await rImp.json();

    assert.equal(body.total_epic, 6);
    assert.equal(body.itens_ignorados, 4); // ue + PRIVATE + DLC + OST
    assert.equal(body.ja_possuidos, 2); // Alan Wake Remastered + Subnautica
    assert.equal(body.datas_preenchidas, 1); // Só Alan Wake (Subnautica preservou manual!)
    assert.equal(body.capas_atualizadas, 1); // Alan Wake trocou 1920x1080 por tall (Subnautica preservou IGDB!)

    const capaAlanDb = (await app.pool.query('SELECT capa FROM jogos WHERE id = $1', [jLegadoSemData])).rows[0].capa;
    assert.equal(capaAlanDb, 'https://cdn1.epicgames.com/alan-tall.jpg');
    const capaSubDb = (await app.pool.query('SELECT capa FROM jogos WHERE id = $1', [jLegadoDataManual])).rows[0].capa;
    assert.equal(capaSubDb, 'https://images.igdb.com/igdb/image/upload/t_original/co1sub.jpg');
    assert.equal(body.adicionados_automaticamente, 2); // Death Stranding (Nível 1) + Sifu (cid_conhecido)
    assert.equal(body.novos_pendentes, 2); // Tomb Raider GAME OF THE YEAR EDITION + Jogo Exclusivo Epic Novo
    assert.equal(body.total_pendentes, 3); // 2 novos da EPIC + 1 da Steam preservado!
    assert.deepEqual(
      body.jogos_adicionados.map((j) => j.titulo),
      ['Death Stranding', 'Sifu']
    );
    assert.equal(body.conta.nome_exibicao, 'RickEpic');

    // Sessão OAuth foi encerrada ativamente e nenhum token foi salvo no banco
    assert.ok(tokensRevogados.includes('tok_efemero_principal'));
    const contaDb = await app.pool.query(
      'SELECT identificador_externo, nome_exibicao FROM contas_plataforma WHERE usuario_id = $1 AND plataforma_id = $2',
      [eu.id, epicPlatId]
    );
    assert.equal(contaDb.rows[0].identificador_externo, 'acc_ricardo_111');
    assert.equal(contaDb.rows[0].nome_exibicao, 'RickEpic');

    // Verifica backfill nas posses legadas e datas nas novas posses
    const posseAlan = (await app.pool.query('SELECT identificador_externo, data_aquisicao::text FROM posses WHERE id = $1', [posseLegadaSemDataId])).rows[0];
    assert.equal(posseAlan.identificador_externo, 'cid_alan');
    assert.equal(posseAlan.data_aquisicao, '2023-10-20');

    const posseSub = (await app.pool.query('SELECT identificador_externo, data_aquisicao::text FROM posses WHERE id = $1', [posseDataManualId])).rows[0];
    assert.equal(posseSub.identificador_externo, 'cid_subnautica');
    assert.equal(posseSub.data_aquisicao, '2018-12-14'); // Preservada a data manual!

    const posseDeath = (
      await app.pool.query(
        'SELECT identificador_externo, data_aquisicao::text FROM posses WHERE usuario_id = $1 AND jogo_id = $2 AND plataforma_id = $3',
        [eu.id, jAutoNivel1, epicPlatId]
      )
    ).rows[0];
    assert.equal(posseDeath.identificador_externo, 'cid_death');
    assert.equal(posseDeath.data_aquisicao, '2022-12-25'); // Veio do fallback de entitlements!

    // Pendentes: Steam continua intacta + 2 da EPIC com capa e data_aquisicao
    const pendentes = await (await get('/importacoes-pendentes', { token: eu.token })).json();
    assert.equal(pendentes.length, 3);
    const pendTomb = pendentes.find((p) => p.identificador_externo === 'cid_tomb_goty');
    const pendInedito = pendentes.find((p) => p.identificador_externo === 'cid_inedito');
    assert.ok(pendTomb);
    assert.equal(pendTomb.capa, 'https://cdn1.epicgames.com/tomb-tall.jpg');
    assert.equal(String(pendTomb.data_aquisicao).slice(0, 10), '2021-12-30');
    assert.ok(pendInedito);
    assert.equal(pendInedito.capa, 'https://cdn1.epicgames.com/inedito-wide.jpg'); // Ignorou logo transparente!

    // Resolver pendTomb contra posse legada jTombLegado vincula identificador_externo + data_aquisicao sem dar 409!
    const resTomb = await patch(`/importacoes-pendentes/${pendTomb.id}`, {
      token: eu.token,
      body: { jogo_id: jTombLegado },
    });
    assert.equal(resTomb.status, 200);
    const posseTombCheck = (await app.pool.query('SELECT identificador_externo, data_aquisicao::text FROM posses WHERE id = $1', [posseTombLegadaId])).rows[0];
    assert.equal(posseTombCheck.identificador_externo, 'cid_tomb_goty');
    assert.equal(posseTombCheck.data_aquisicao, '2021-12-30');
    const capaTombDb = (await app.pool.query('SELECT capa FROM jogos WHERE id = $1', [jTombLegado])).rows[0].capa;
    assert.equal(capaTombDb, 'https://cdn1.epicgames.com/tomb-tall.jpg');

    // Resolver pendInedito contra jogo recém-criado propaga data_aquisicao para a nova posse
    const novoJogoId = await app.criarJogo('Jogo Exclusivo Epic Novo');
    const resInedito = await patch(`/importacoes-pendentes/${pendInedito.id}`, {
      token: eu.token,
      body: { jogo_id: novoJogoId },
    });
    assert.equal(resInedito.status, 200);
    const posseInedito = await resInedito.json();
    assert.equal(posseInedito.identificador_externo, 'cid_inedito');
    assert.equal(String(posseInedito.data_aquisicao).slice(0, 10), '2025-05-10');

    // Trava contra troca acidental de conta Epic no navegador (409 CONTA_EPIC_DIFERENTE) + revogação imediata
    const rConflito = await post('/contas-plataforma/epic/importar', {
      token: eu.token,
      body: { codigo: 'codigooutraconta0000000000000002' },
    });
    assert.equal(rConflito.status, 409);
    const bodyConflito = await rConflito.json();
    assert.equal(bodyConflito.codigo_erro, 'CONTA_EPIC_DIFERENTE');
    assert.equal(bodyConflito.conta_vinculada.nome_exibicao, 'RickEpic');
    assert.equal(bodyConflito.conta_detectada.nome_exibicao, 'LariEpic');
    assert.ok(tokensRevogados.includes('tok_efemero_outra'));

    // Com confirmar_troca_conta: true, permite atualizar o vínculo
    const rTrocaOk = await post('/contas-plataforma/epic/importar', {
      token: eu.token,
      body: { codigo: 'codigooutraconta0000000000000002', confirmar_troca_conta: true },
    });
    assert.equal(rTrocaOk.status, 200);

    // Admin (curadoria): aceita diferentes contas Epic sem bloqueio e sem criar posses pessoais
    const rAdmin1 = await post('/contas-plataforma/epic/importar', {
      token: admin.token,
      body: { codigo: 'codigocontaprincipal000000000001' },
    });
    assert.equal(rAdmin1.status, 200);
    const rAdmin2 = await post('/contas-plataforma/epic/importar', {
      token: admin.token,
      body: { codigo: 'codigooutraconta0000000000000002' },
    });
    assert.equal(rAdmin2.status, 200);
    const possesAdmin = await app.pool.query('SELECT * FROM posses WHERE usuario_id = $1', [admin.id]);
    assert.equal(possesAdmin.rows.length, 0);

    // DELETE /importacoes-pendentes?plataforma_id=EPIC limpa só EPIC e preserva Steam!
    await app.pool.query(
      `INSERT INTO importacoes_pendentes (usuario_id, plataforma_id, identificador_externo, titulo)
       VALUES ($1, $2, 'cid_temp_epic', 'Temp Epic Pendente')`,
      [eu.id, epicPlatId]
    );
    const delEpicOnly = await del(`/importacoes-pendentes?plataforma_id=${epicPlatId}`, { token: eu.token });
    assert.equal(delEpicOnly.status, 204);
    const sobrouSteam = await (await get('/importacoes-pendentes', { token: eu.token })).json();
    assert.equal(sobrouSteam.length, 1);
    assert.equal(sobrouSteam[0].identificador_externo, '999888');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
