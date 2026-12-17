// Testes da busca de usuários autenticada (GET /usuarios).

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

test('GET /usuarios sem token -> 401', async () => {
  const res = await get('/usuarios');
  assert.equal(res.status, 401);
});

test('GET /usuarios sem q exclui o próprio usuário, retorna avatar_url/total_jogos e não vaza campos sensíveis', async () => {
  const eu = await app.criarUsuario('busca_eu_1');
  const outro = await app.criarUsuario('busca_outro_1');
  const plat = await app.criarPlataforma('Steam-busca-1');
  const plat2 = await app.criarPlataforma('GOG-busca-1');
  const j1 = await app.criarJogo('Jogo Busca 1A');
  const j2 = await app.criarJogo('Jogo Busca 1B');
  await app.criarPosse(outro.id, j1, plat);
  await app.criarPosse(outro.id, j1, plat2); // mesmo jogo em 2 plataformas -> ainda conta 1
  await app.criarPosse(outro.id, j2, plat);

  const avatarUrl = 'https://example.com/busca-outro-1.png';
  const patchRes = await patch('/perfil', { token: outro.token, body: { avatar_url: avatarUrl } });
  assert.equal(patchRes.status, 200);

  const res = await get('/usuarios?limit=50', { token: eu.token });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.usuarios));
  assert.equal(typeof body.total, 'number');
  assert.equal(body.limit, 50);

  // Não inclui o próprio usuário logado
  assert.ok(!body.usuarios.some((u) => u.id === eu.id));

  const encontrado = body.usuarios.find((u) => u.username === outro.username);
  assert.ok(encontrado);
  assert.equal(encontrado.id, outro.id);
  assert.equal(encontrado.avatar_url, avatarUrl);
  assert.equal(encontrado.total_jogos, 2);
  assert.equal(encontrado.vinculo_amizade, null);
  assert.equal(encontrado.vinculo_familiar, null);
  assert.equal('password_hash' in encontrado, false);
  assert.equal('is_admin' in encontrado, false);
});

test('GET /usuarios?q= ordena exato -> prefixo -> substring (case-insensitive) e escapa % e _', async () => {
  const eu = await app.criarUsuario('busca_eu_2');
  // Prefixo comum único para isolar o teste dos demais usuários da suíte
  await app.criarUsuario('zz_mid_kora_9');
  await app.criarUsuario('kora_beta');
  await app.criarUsuario('Kora');
  await app.criarUsuario('kora_alpha');
  await app.criarUsuario('pct_100%real');
  await app.criarUsuario('pct_100Xreal');

  const res = await get('/usuarios?q=KORA', { token: eu.token });
  assert.equal(res.status, 200);
  const body = await res.json();
  const nomes = body.usuarios.map((u) => u.username);
  assert.deepEqual(nomes, ['Kora', 'kora_alpha', 'kora_beta', 'zz_mid_kora_9']);
  assert.equal(body.total, 4);

  // Escapa % literal — não deve casar com pct_100Xreal
  const resPct = await get(`/usuarios?q=${encodeURIComponent('100%')}`, { token: eu.token });
  assert.equal(resPct.status, 200);
  const bodyPct = await resPct.json();
  assert.deepEqual(bodyPct.usuarios.map((u) => u.username), ['pct_100%real']);

  // Termo sem correspondência -> lista vazia e total 0
  const resVazio = await get('/usuarios?q=usuario_que_nao_existe_xyz', { token: eu.token });
  assert.equal(resVazio.status, 200);
  const bodyVazio = await resVazio.json();
  assert.deepEqual(bodyVazio.usuarios, []);
  assert.equal(bodyVazio.total, 0);
});

test('GET /usuarios reflete vínculos aceitos/pendentes e ignora recusados', async () => {
  const eu = await app.criarUsuario('busca_v_eu');
  const amigoFam = await app.criarUsuario('busca_v_amigofam');
  const pendEnviado = await app.criarUsuario('busca_v_enviado');
  const pendRecebido = await app.criarUsuario('busca_v_recebido');
  const recusado = await app.criarUsuario('busca_v_recusado');

  await app.criarVinculoAceito(eu.id, amigoFam.id, 'amizade');
  await app.criarVinculoAceito(eu.id, amigoFam.id, 'familiar');

  const rEnv = await post('/vinculos', { token: eu.token, body: { destinatario_id: pendEnviado.id, tipo: 'amizade' } });
  assert.equal(rEnv.status, 201);

  const rRec = await post('/vinculos', { token: pendRecebido.token, body: { destinatario_id: eu.id, tipo: 'familiar' } });
  assert.equal(rRec.status, 201);

  const rRej = await post('/vinculos', { token: eu.token, body: { destinatario_id: recusado.id, tipo: 'amizade' } });
  const rejBody = await rRej.json();
  await patch(`/vinculos/${rejBody.id}`, { token: recusado.token, body: { status: 'recusado' } });

  const res = await get('/usuarios?q=busca_v_', { token: eu.token });
  assert.equal(res.status, 200);
  const body = await res.json();
  const porNome = Object.fromEntries(body.usuarios.map((u) => [u.username, u]));

  assert.equal(porNome.busca_v_amigofam.vinculo_amizade.status, 'aceito');
  assert.equal(porNome.busca_v_amigofam.vinculo_familiar.status, 'aceito');

  assert.equal(porNome.busca_v_enviado.vinculo_amizade.status, 'pendente');
  assert.equal(porNome.busca_v_enviado.vinculo_amizade.solicitante_id, eu.id);
  assert.equal(porNome.busca_v_enviado.vinculo_familiar, null);

  assert.equal(porNome.busca_v_recebido.vinculo_amizade, null);
  assert.equal(porNome.busca_v_recebido.vinculo_familiar.status, 'pendente');
  assert.equal(porNome.busca_v_recebido.vinculo_familiar.solicitante_id, pendRecebido.id);

  assert.equal(porNome.busca_v_recusado.vinculo_amizade, null);
  assert.equal(porNome.busca_v_recusado.vinculo_familiar, null);
});

test('GET /usuarios respeita limit (com teto 50) e retorna total real', async () => {
  const eu = await app.criarUsuario('busca_lim_eu');
  await app.criarUsuario('busca_lim_1');
  await app.criarUsuario('busca_lim_2');
  await app.criarUsuario('busca_lim_3');

  const res = await get('/usuarios?q=busca_lim_&limit=2', { token: eu.token });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.usuarios.length, 2);
  assert.equal(body.total, 3);
  assert.equal(body.limit, 2);

  const resMax = await get('/usuarios?q=busca_lim_&limit=999', { token: eu.token });
  assert.equal(resMax.status, 200);
  const bodyMax = await resMax.json();
  assert.equal(bodyMax.limit, 50);
  assert.equal(bodyMax.usuarios.length, 3);
});
