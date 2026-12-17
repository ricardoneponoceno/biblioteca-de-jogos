// Fase 3 do #1 (fechada depois do #3): GET /biblioteca (a própria index) passa a
// incluir também as posses de quem tem vínculo familiar aceito comigo — mesmo
// padrão de "biblioteca efetiva" que o #3 já usa no perfil, mas aqui a origem
// DEVE aparecer (dono_username), ao contrário do perfil que a esconde de
// propósito. TDD: escrito antes do endpoint mudar.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, authedFetch } = require('../test-support/testapp');

let app;

before(async () => {
  app = await startTestApp();
});

after(async () => {
  await app.close();
});

const get = (path, opts) => authedFetch(app.baseUrl, path, { method: 'GET', ...opts });
const put = (path, opts) => authedFetch(app.baseUrl, path, { method: 'PUT', ...opts });

test('GET /biblioteca sem vínculo familiar mostra só as posses próprias', async () => {
  const eu = await app.criarUsuario('bib1');
  const steam = await app.criarPlataforma('Steam-bib-1');
  const jogo = await app.criarJogo('Jogo Próprio 1');
  await app.criarPosse(eu.id, jogo, steam);

  const res = await get('/biblioteca', { token: eu.token });
  assert.equal(res.status, 200);
  const lista = await res.json();
  assert.equal(lista.length, 1);
  assert.equal(lista[0].titulo, 'Jogo Próprio 1');
  assert.equal(lista[0].origem_username, null);
});

test('GET /biblioteca inclui as posses de quem tem vínculo familiar aceito', async () => {
  const eu = await app.criarUsuario('bib2');
  const familiar = await app.criarUsuario('bib2-familiar');
  const steam = await app.criarPlataforma('Steam-bib-2');
  const jogoDoFamiliar = await app.criarJogo('Jogo Só Do Familiar 2');
  await app.criarPosse(familiar.id, jogoDoFamiliar, steam);
  await app.criarVinculoAceito(eu.id, familiar.id, 'familiar');

  const res = await get('/biblioteca', { token: eu.token });
  const lista = await res.json();
  const item = lista.find((j) => j.titulo === 'Jogo Só Do Familiar 2');
  assert.ok(item, 'jogo do familiar deveria aparecer na minha index');
  assert.equal(item.origem_username, familiar.username);
});

test('GET /biblioteca não inclui posses de quem NÃO tem vínculo familiar (só amizade, por exemplo)', async () => {
  const eu = await app.criarUsuario('bib3');
  const amigo = await app.criarUsuario('bib3-amigo');
  const steam = await app.criarPlataforma('Steam-bib-3');
  const jogoDoAmigo = await app.criarJogo('Jogo Só Do Amigo 3');
  await app.criarPosse(amigo.id, jogoDoAmigo, steam);
  await app.criarVinculoAceito(eu.id, amigo.id, 'amizade');

  const res = await get('/biblioteca', { token: eu.token });
  const lista = await res.json();
  assert.ok(!lista.some((j) => j.titulo === 'Jogo Só Do Amigo 3'));
});

test('GET /biblioteca: quando eu e o familiar temos o mesmo jogo+plataforma, aparece uma vez só e prefere a minha posse (editável)', async () => {
  const eu = await app.criarUsuario('bib4');
  const familiar = await app.criarUsuario('bib4-familiar');
  const steam = await app.criarPlataforma('Steam-bib-4');
  const jogo = await app.criarJogo('Jogo Compartilhado 4');
  const minhaPosse = await app.criarPosse(eu.id, jogo, steam);
  await app.criarPosse(familiar.id, jogo, steam);
  await app.criarVinculoAceito(eu.id, familiar.id, 'familiar');

  const res = await get('/biblioteca', { token: eu.token });
  const lista = await res.json();
  const ocorrencias = lista.filter((j) => j.titulo === 'Jogo Compartilhado 4');
  assert.equal(ocorrencias.length, 1);
  assert.equal(ocorrencias[0].posse_id, minhaPosse.id);
  assert.equal(ocorrencias[0].origem_username, null);
});

test('GET /biblioteca: vínculo familiar pendente (ainda não aceito) não traz as posses do outro', async () => {
  const eu = await app.criarUsuario('bib5');
  const outro = await app.criarUsuario('bib5-outro');
  const steam = await app.criarPlataforma('Steam-bib-5');
  const jogoDoOutro = await app.criarJogo('Jogo Pendente 5');
  await app.criarPosse(outro.id, jogoDoOutro, steam);
  await app.pool.query(
    'INSERT INTO vinculos (solicitante_id, destinatario_id, tipo) VALUES ($1, $2, $3)',
    [eu.id, outro.id, 'familiar']
  ); // status default é 'pendente', não aceito

  const res = await get('/biblioteca', { token: eu.token });
  const lista = await res.json();
  assert.ok(!lista.some((j) => j.titulo === 'Jogo Pendente 5'));
});

// --- #20: consolidar jogo repetido entre quem tem vínculo familiar ---
//
// A regra: um jogo aparece uma vez por plataforma que EU possuo; se eu não
// tenho nenhuma posse dele, aparece uma vez só. Todo card carrega `donos` com
// todas as posses daquele jogo entre os membros efetivos.

test('GET /biblioteca: mesmo jogo em plataformas DIFERENTES por pessoa vira um card só (era o buraco da #20)', async () => {
  const eu = await app.criarUsuario('bib20a');
  const familiar = await app.criarUsuario('bib20a-familiar');
  const steam = await app.criarPlataforma('Steam-bib-20a');
  const gog = await app.criarPlataforma('GOG-bib-20a');
  const jogo = await app.criarJogo('Jogo Nas Duas Lojas 20a');
  const minhaPosse = await app.criarPosse(eu.id, jogo, steam);
  await app.criarPosse(familiar.id, jogo, gog);
  await app.criarVinculoAceito(eu.id, familiar.id, 'familiar');

  const lista = await (await get('/biblioteca', { token: eu.token })).json();

  // Antes da #20 isso devolvia 2 cards, sem nenhum sinal de ser o mesmo jogo.
  assert.equal(lista.length, 1);
  assert.equal(lista[0].posse_id, minhaPosse.id, 'o card tem que ser a MINHA posse, pra continuar editável');
  assert.equal(lista[0].plataforma_nome, 'Steam-bib-20a');

  const donos = lista[0].donos;
  assert.equal(donos.length, 2);
  assert.deepEqual(
    donos.map((d) => d.plataforma_nome).sort(),
    ['GOG-bib-20a', 'Steam-bib-20a'],
    'o selo precisa das duas plataformas, não só da minha'
  );
  assert.equal(donos[0].usuario_id, eu.id, 'eu venho primeiro no array');
});

test('GET /biblioteca: as MINHAS duas plataformas consolidam em 1 card com minhas_posses detalhado', async () => {
  const eu = await app.criarUsuario('bib20b');
  const steam = await app.criarPlataforma('Steam-bib-20b');
  const gog = await app.criarPlataforma('GOG-bib-20b');
  const jogo = await app.criarJogo('Jogo Meu Em Duas 20b');
  const posseSteam = await app.criarPosse(eu.id, jogo, steam);
  const posseGog = await app.criarPosse(eu.id, jogo, gog, { midia_fisica: true });

  const lista = await (await get('/biblioteca', { token: eu.token })).json();

  assert.equal(lista.length, 1);
  const card = lista[0];
  // Primeira em ordem alfabética (GOG antes de Steam) como posse_id de compatibilidade
  assert.equal(card.posse_id, posseGog.id);
  assert.equal(card.plataforma_nome, 'GOG-bib-20b');
  assert.equal(card.origem_username, null);
  assert.equal(card.minhas_posses.length, 2);
  assert.deepEqual(
    card.minhas_posses.map((p) => ({ posse_id: p.posse_id, nome: p.plataforma_nome, fisica: p.midia_fisica })),
    [
      { posse_id: posseGog.id, nome: 'GOG-bib-20b', fisica: true },
      { posse_id: posseSteam.id, nome: 'Steam-bib-20b', fisica: false },
    ]
  );

  // Sutileza que o filtro da #21 depende: são 2 posses, mas UMA pessoa só —
  // isso não é "duplicado na família".
  assert.equal(card.donos.length, 2, 'as duas posses aparecem em donos');
  assert.equal(new Set(card.donos.map((d) => d.usuario_id)).size, 1, 'mas é uma pessoa só');
});

test('GET /biblioteca: jogo que só o familiar tem, em duas plataformas, aparece uma vez só', async () => {
  const eu = await app.criarUsuario('bib20c');
  const familiar = await app.criarUsuario('bib20c-familiar');
  const steam = await app.criarPlataforma('Steam-bib-20c');
  const gog = await app.criarPlataforma('GOG-bib-20c');
  const jogo = await app.criarJogo('Jogo Só Dele Em Duas 20c');
  await app.criarPosse(familiar.id, jogo, steam);
  await app.criarPosse(familiar.id, jogo, gog);
  await app.criarVinculoAceito(eu.id, familiar.id, 'familiar');

  const lista = await (await get('/biblioteca', { token: eu.token })).json();

  assert.equal(lista.length, 1);
  assert.equal(lista[0].origem_username, 'bib20c-familiar', 'não é meu, então continua marcado como dele');
  assert.equal(lista[0].donos.length, 2);
  assert.equal(new Set(lista[0].donos.map((d) => d.usuario_id)).size, 1);
});

test('GET /biblioteca: jogo só meu traz donos com um item só (sem selo)', async () => {
  const eu = await app.criarUsuario('bib20d');
  const steam = await app.criarPlataforma('Steam-bib-20d');
  const jogo = await app.criarJogo('Jogo Só Meu 20d');
  const posse = await app.criarPosse(eu.id, jogo, steam);

  const lista = await (await get('/biblioteca', { token: eu.token })).json();

  assert.equal(lista.length, 1);
  assert.equal(lista[0].donos.length, 1);
  assert.equal(lista[0].donos[0].usuario_id, eu.id);
  assert.equal(lista[0].donos[0].posse_id, posse.id);
});

test('GET /biblioteca: donos não vaza posse de quem não é membro efetivo', async () => {
  const eu = await app.criarUsuario('bib20e');
  const estranho = await app.criarUsuario('bib20e-estranho');
  const amigo = await app.criarUsuario('bib20e-amigo');
  const steam = await app.criarPlataforma('Steam-bib-20e');
  const jogo = await app.criarJogo('Jogo Que Muita Gente Tem 20e');
  await app.criarPosse(eu.id, jogo, steam);
  await app.criarPosse(estranho.id, jogo, steam);
  await app.criarPosse(amigo.id, jogo, steam);
  // Amizade NÃO conta pra biblioteca efetiva — só vínculo familiar.
  await app.criarVinculoAceito(eu.id, amigo.id, 'amizade');

  const lista = await (await get('/biblioteca', { token: eu.token })).json();

  assert.equal(lista.length, 1);
  assert.equal(lista[0].donos.length, 1, 'só eu — nem o estranho nem o amigo entram');
  assert.equal(lista[0].donos[0].usuario_id, eu.id);
});

test('PUT /posses/jogo/:jogo_id exige auth, valida entrada e retorna 404 para jogo inexistente', async () => {
  const eu = await app.criarUsuario('sync_val_eu');
  const steam = await app.criarPlataforma('Steam-sync-val');
  const jogo = await app.criarJogo('Jogo Sync Val');

  assert.equal((await put(`/posses/jogo/${jogo}`, { body: { posses: [] } })).status, 401);
  assert.equal((await put('/posses/jogo/abc', { token: eu.token, body: { posses: [] } })).status, 400);
  assert.equal((await put(`/posses/jogo/${jogo}`, { token: eu.token, body: {} })).status, 400);
  assert.equal((await put(`/posses/jogo/${jogo}`, { token: eu.token, body: { posses: [{ plataforma_id: true }] } })).status, 400);
  assert.equal((await put(`/posses/jogo/${jogo}`, { token: eu.token, body: { posses: [{ plataforma_id: steam }, { plataforma_id: steam }] } })).status, 400);
  assert.equal((await put(`/posses/jogo/${jogo}`, { token: eu.token, body: { posses: [{ plataforma_id: steam, midia_fisica: 'sim' }] } })).status, 400);
  assert.equal((await put(`/posses/jogo/${jogo}`, { token: eu.token, body: { posses: [{ plataforma_id: steam, data_aquisicao: '17/12/2026' }] } })).status, 400);
  assert.equal((await put(`/posses/jogo/${jogo}`, { token: eu.token, body: { posses: [{ plataforma_id: 999999 }] } })).status, 400);
  assert.equal((await put('/posses/jogo/999999', { token: eu.token, body: { posses: [{ plataforma_id: steam }] } })).status, 404);
});

test('PUT /posses/jogo/:jogo_id sincroniza via diff preservando identificador_externo, created_at, log e posses alheias', async () => {
  const eu = await app.criarUsuario('sync_diff_eu');
  const outro = await app.criarUsuario('sync_diff_outro');
  const sw = await app.criarPlataforma('Switch-sync-diff');
  const steam = await app.criarPlataforma('Steam-sync-diff');
  const gog = await app.criarPlataforma('GOG-sync-diff');
  const jogo = await app.criarJogo('Bayonetta Sync Diff');

  const posseOutro = await app.criarPosse(outro.id, jogo, steam);
  await put(`/logs-jogo/${jogo}`, { token: eu.token, body: { status: 'em_andamento', plataforma_id: sw } });

  // 1. Insere Switch (física com data) + Steam (digital)
  const r1 = await put(`/posses/jogo/${jogo}`, {
    token: eu.token,
    body: {
      posses: [
        { plataforma_id: sw, midia_fisica: true, data_aquisicao: '2026-07-19' },
        { plataforma_id: steam, midia_fisica: false, data_aquisicao: null },
      ],
    },
  });
  assert.equal(r1.status, 200);
  const b1 = await r1.json();
  assert.equal(b1.jogo_id, jogo);
  assert.equal(b1.posses.length, 2);
  const steamAntes = b1.posses.find((p) => p.plataforma_id === steam);
  assert.ok(steamAntes);

  // Anexa identificador_externo (AppID Steam) na posse da Steam
  await app.pool.query('UPDATE posses SET identificador_externo = $1 WHERE id = $2', ['460790', steamAntes.posse_id]);

  // 2. Mantém Steam (atualizando data), remove Switch e adiciona GOG
  const r2 = await put(`/posses/jogo/${jogo}`, {
    token: eu.token,
    body: {
      posses: [
        { plataforma_id: steam, midia_fisica: false, data_aquisicao: '2026-12-17' },
        { plataforma_id: gog, midia_fisica: false },
      ],
    },
  });
  assert.equal(r2.status, 200);
  const b2 = await r2.json();
  assert.deepEqual(b2.posses.map((p) => p.plataforma_id).sort((a, b) => a - b), [steam, gog].sort((a, b) => a - b));
  const steamDepois = b2.posses.find((p) => p.plataforma_id === steam);
  assert.equal(steamDepois.posse_id, steamAntes.posse_id, 'posse mantida não deve ser recriada');
  assert.equal(steamDepois.identificador_externo, '460790', 'identificador_externo da Steam deve ser preservado');
  assert.equal(steamDepois.created_at, steamAntes.created_at, 'created_at deve ser preservado');
  assert.ok(String(steamDepois.data_aquisicao).startsWith('2026-12-17'));

  // 3. Array vazio remove todas as posses próprias sem afetar outro usuário nem logs_jogo
  const r3 = await put(`/posses/jogo/${jogo}`, { token: eu.token, body: { posses: [] } });
  assert.equal(r3.status, 200);
  const b3 = await r3.json();
  assert.deepEqual(b3.posses, []);

  const outroCheck = await app.pool.query('SELECT id FROM posses WHERE id = $1', [posseOutro.id]);
  assert.equal(outroCheck.rows.length, 1);
  const logCheck = await app.pool.query('SELECT id FROM logs_jogo WHERE usuario_id = $1 AND jogo_id = $2', [eu.id, jogo]);
  assert.equal(logCheck.rows.length, 1);
});
