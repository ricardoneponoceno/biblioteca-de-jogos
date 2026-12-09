// Issue #44: Identificação de mídia física nas posses — testes de POST /posses,
// PATCH /posses/:id, GET /biblioteca (incluindo vínculo familiar e sem_posse) e
// GET /usuarios/:username/biblioteca (normal e ?em_comum=true).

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
const post = (path, opts) => authedFetch(app.baseUrl, path, { method: 'POST', ...opts });
const patch = (path, opts) => authedFetch(app.baseUrl, path, { method: 'PATCH', ...opts });
const put = (path, opts) => authedFetch(app.baseUrl, path, { method: 'PUT', ...opts });

test('POST /posses assume midia_fisica=false por padrão, aceita true e rejeita não-booleano', async () => {
  const eu = await app.criarUsuario('mf_post1');
  const ps5 = await app.criarPlataforma('PS5-mf-1');
  const sw = await app.criarPlataforma('Switch-mf-1');
  const jogo = await app.criarJogo('Jogo Midia 1');

  // Default (sem enviar midia_fisica) -> digital (false)
  const rDefault = await post('/posses', {
    token: eu.token,
    body: { jogo_id: jogo, plataforma_id: ps5 },
  });
  assert.equal(rDefault.status, 201);
  const pDefault = await rDefault.json();
  assert.equal(pDefault.midia_fisica, false);

  // Explícito true -> física
  const rFisica = await post('/posses', {
    token: eu.token,
    body: { jogo_id: jogo, plataforma_id: sw, midia_fisica: true },
  });
  assert.equal(rFisica.status, 201);
  const pFisica = await rFisica.json();
  assert.equal(pFisica.midia_fisica, true);

  // Tipo inválido -> 400
  const rInvalido = await post('/posses', {
    token: eu.token,
    body: { jogo_id: jogo, plataforma_id: sw, midia_fisica: 'sim' },
  });
  assert.equal(rInvalido.status, 400);
});

test('PATCH /posses/:id exige autenticação, valida entrada, protege posse alheia e alterna midia_fisica', async () => {
  const eu = await app.criarUsuario('mf_patch_eu');
  const outro = await app.criarUsuario('mf_patch_outro');
  const snes = await app.criarPlataforma('SNES-mf-patch');
  const jogo = await app.criarJogo('Super Metroid MF');
  const posse = await app.criarPosse(eu.id, jogo, snes);

  // Sem token -> 401
  const rNoAuth = await patch(`/posses/${posse.id}`, { body: { midia_fisica: true } });
  assert.equal(rNoAuth.status, 401);

  // ID inválido -> 400
  const rBadId = await patch('/posses/abc', { token: eu.token, body: { midia_fisica: true } });
  assert.equal(rBadId.status, 400);

  // Payload vazio -> 400
  const rEmpty = await patch(`/posses/${posse.id}`, { token: eu.token, body: {} });
  assert.equal(rEmpty.status, 400);

  // midia_fisica não-booleano -> 400
  const rBadType = await patch(`/posses/${posse.id}`, { token: eu.token, body: { midia_fisica: 1 } });
  assert.equal(rBadType.status, 400);

  // Posse inexistente -> 404
  const r404 = await patch('/posses/999999', { token: eu.token, body: { midia_fisica: true } });
  assert.equal(r404.status, 404);

  // Posse de outro usuário -> 403
  const r403 = await patch(`/posses/${posse.id}`, { token: outro.token, body: { midia_fisica: true } });
  assert.equal(r403.status, 403);

  // Dono alterna false -> true
  const rTrue = await patch(`/posses/${posse.id}`, {
    token: eu.token,
    body: { midia_fisica: true, data_aquisicao: '2026-10-15' },
  });
  assert.equal(rTrue.status, 200);
  const atualizado1 = await rTrue.json();
  assert.equal(atualizado1.midia_fisica, true);
  assert.ok(String(atualizado1.data_aquisicao).startsWith('2026-10-15'));

  // Dono alterna true -> false
  const rFalse = await patch(`/posses/${posse.id}`, {
    token: eu.token,
    body: { midia_fisica: false },
  });
  assert.equal(rFalse.status, 200);
  const atualizado2 = await rFalse.json();
  assert.equal(atualizado2.midia_fisica, false);
});

test('GET /biblioteca expõe midia_fisica no card, em donos (família) e false em jogos sem_posse', async () => {
  const eu = await app.criarUsuario('mf_bib_eu');
  const familiar = await app.criarUsuario('mf_bib_fam');
  const ps5 = await app.criarPlataforma('PS5-mf-bib');
  const switchPlat = await app.criarPlataforma('Switch-mf-bib');
  const jogoCompartilhado = await app.criarJogo('Zelda MF Bib');
  const jogoSoFamiliar = await app.criarJogo('Mario MF Bib');
  const jogoSemPosse = await app.criarJogo('Sonic Sem Posse MF');

  await app.criarPosse(eu.id, jogoCompartilhado, switchPlat, { midia_fisica: false });
  await app.criarPosse(familiar.id, jogoCompartilhado, switchPlat, { midia_fisica: true });
  await app.criarPosse(familiar.id, jogoSoFamiliar, ps5, { midia_fisica: true });
  await app.criarVinculoAceito(eu.id, familiar.id, 'familiar');

  await put(`/logs-jogo/${jogoSemPosse}`, {
    token: eu.token,
    body: { status: 'concluido' },
  });

  const res = await get('/biblioteca', { token: eu.token });
  assert.equal(res.status, 200);
  const lista = await res.json();

  const cardCompartilhado = lista.find((i) => i.jogo_id === jogoCompartilhado);
  assert.ok(cardCompartilhado);
  // Minha posse é digital, mas o familiar tem física -> refletido em `donos`
  assert.equal(cardCompartilhado.midia_fisica, false);
  const donoEu = cardCompartilhado.donos.find((d) => d.usuario_id === eu.id);
  const donoFam = cardCompartilhado.donos.find((d) => d.usuario_id === familiar.id);
  assert.equal(donoEu.midia_fisica, false);
  assert.equal(donoFam.midia_fisica, true);

  const cardFamiliar = lista.find((i) => i.jogo_id === jogoSoFamiliar);
  assert.ok(cardFamiliar);
  assert.equal(cardFamiliar.midia_fisica, true);

  const cardSemPosse = lista.find((i) => i.jogo_id === jogoSemPosse);
  assert.ok(cardSemPosse);
  assert.equal(cardSemPosse.sem_posse, true);
  assert.equal(cardSemPosse.midia_fisica, false);
});

test('GET /usuarios/:username/biblioteca (normal e ?em_comum=true) expõe midia_fisica sem vazar origem', async () => {
  const dono = await app.criarUsuario('mf_perf_dono');
  const familiar = await app.criarUsuario('mf_perf_fam');
  const amigo = await app.criarUsuario('mf_perf_amigo');
  const n64 = await app.criarPlataforma('N64-mf-perf');
  const ps4 = await app.criarPlataforma('PS4-mf-perf');
  const jogoComum = await app.criarJogo('Ocarina MF Perf');
  const jogoDigital = await app.criarJogo('Bloodborne MF Perf');

  // Familiar tem cópia física do jogoComum -> biblioteca efetiva do dono deve exibir midia_fisica=true
  await app.criarPosse(dono.id, jogoComum, n64, { midia_fisica: false });
  await app.criarPosse(familiar.id, jogoComum, n64, { midia_fisica: true });
  await app.criarPosse(dono.id, jogoDigital, ps4, { midia_fisica: false });
  await app.criarPosse(amigo.id, jogoComum, n64, { midia_fisica: false });

  await app.criarVinculoAceito(dono.id, familiar.id, 'familiar');
  await app.criarVinculoAceito(dono.id, amigo.id, 'amizade');

  const resNormal = await get(`/usuarios/${dono.username}/biblioteca`, { token: amigo.token });
  assert.equal(resNormal.status, 200);
  const listaNormal = await resNormal.json();
  const itemFisico = listaNormal.find((i) => i.jogo_id === jogoComum);
  const itemDigital = listaNormal.find((i) => i.jogo_id === jogoDigital);
  assert.equal(itemFisico.midia_fisica, true);
  assert.equal(itemDigital.midia_fisica, false);
  // Privacidade: nunca vaza posse_id nem usuario_id no perfil
  assert.equal(itemFisico.posse_id, undefined);
  assert.equal(itemFisico.usuario_id, undefined);

  const resComum = await get(`/usuarios/${dono.username}/biblioteca?em_comum=true`, { token: amigo.token });
  assert.equal(resComum.status, 200);
  const listaComum = await resComum.json();
  assert.equal(listaComum.length, 1);
  assert.equal(listaComum[0].jogo_id, jogoComum);
  assert.equal(listaComum[0].midia_fisica, true);
});
