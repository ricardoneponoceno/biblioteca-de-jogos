// Utilitários de importação da Epic Games Store (Issue #4):
// - Extração tolerante do authorizationCode (código puro, JSON completo ou URL de redirect)
// - Troca OAuth 2.0 efêmera em memória (sem persistir access_token/refresh_token) + revogação imediata da sessão
// - Paginação da biblioteca (/library/api/public/items), datas de aquisição (acquisitionDate / entitlements),
//   resolução em lote do catálogo público (/catalog/api/shared/namespace/{ns}/bulk/items) com cache público em memória
// - Filtragem automática de jogos base (descartando DLCs/add-ons, trilhas/extras, Unreal Engine, mods e builds privados)
// - Classificação contra o catálogo global (ID externo inequívoco -> título normalizado Nível 1 único)
//   com backfill seguro de identificador_externo e data_aquisicao em posses legadas/manuais da EPIC.

const { construirIndiceCatalogoSteam, resolverMatchCatalogoSteam } = require('./steam-import');

const DEFAULT_EPIC_CLIENT_ID = '34a02cf8f4414e29b15921876da36f9a';
const DEFAULT_EPIC_CLIENT_SECRET = 'daafbccc737745039dffe53d94fc76cf';

const EPIC_REDIRECT_TARGET = `https://www.epicgames.com/id/api/redirect?clientId=${DEFAULT_EPIC_CLIENT_ID}&responseType=code`;
const EPIC_AUTH_REDIRECT_URL = `https://www.epicgames.com/id/login?redirectUrl=${encodeURIComponent(EPIC_REDIRECT_TARGET)}`;

const EPIC_OAUTH_TOKEN_URL = 'https://account-public-service-prod03.ol.epicgames.com/account/api/oauth/token';
const EPIC_OAUTH_KILL_URL_BASE = 'https://account-public-service-prod03.ol.epicgames.com/account/api/oauth/sessions/kill/';
const EPIC_ACCOUNT_INFO_URL_BASE = 'https://account-public-service-prod03.ol.epicgames.com/account/api/public/account/';
const EPIC_LIBRARY_ITEMS_URL = 'https://library-service.live.use1a.on.epicgames.com/library/api/public/items';
const EPIC_ENTITLEMENTS_URL_BASE = 'https://entitlement-public-service-prod08.ol.epicgames.com/entitlement/api/account/';
const EPIC_CATALOG_URL_BASE = 'https://catalog-public-service-prod06.ol.epicgames.com/catalog/api/shared/namespace/';
const EPIC_USER_AGENT = 'UELauncher/11.0.1-14907503+++Portal+Release-Live Windows/10.0.19041.1.256.64bit';

const AUTH_CODE_RAW_RE = /^[a-zA-Z0-9]{16,128}$/;
const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})/;

const TIPOS_CAPA_PRIORIDADE = [
  'DieselGameBoxTall',
  'OfferImageTall',
  'DieselStoreFrontTall',
  'Portrait',
  'VaultClosed',
  'CodeRedemption_340x440',
  'DieselGameBox',
  'OfferImageWide',
  'DieselStoreFrontWide',
  'Featured',
  'Thumbnail',
];

const TIPOS_CAPA_VERTICAIS = new Set([
  'dieselgameboxtall',
  'offerimagetall',
  'dieselstorefronttall',
  'portrait',
  'vaultclosed',
  'coderedemption_340x440',
]);

const URL_DIMENSAO_HORIZONTAL_RE = /(?:^|[-_/])(1920x1080|2560x1440|1280x720|3840x2160|1600x900)(?:[-_.?]|$)/i;

// Padrões de fontes/URLs comprovadamente verticais que NUNCA devem ser sobrescritos na auto-cura
const FONTE_CAPA_VERTICAL_CURADA_RE = new RegExp(
  '(?:' +
    'images\\.igdb\\.com/' +
    '|howlongtobeat\\.com/' +
    '|(?:steamstatic\\.com|akamaihd\\.net)/.*(?:library_600x900|library_capsule)' +
    ')',
  'i'
);

// Padrões de capas horizontais/thumbnails ruins elegíveis para substituição por capa vertical 3:4 oficial da Epic
const FONTE_CAPA_SUBSTITUIVEL_RE = new RegExp(
  '(?:' +
    'media\\.rawg\\.io/' +
    '|encrypted-tbn\\d*\\.gstatic\\.com/' +
    '|assets\\.nintendo\\.com/image/upload/' +
    '|upload\\.wikimedia\\.org/' +
    '|metacritic\\.com/' +
    '|(?:steamstatic\\.com|akamaihd\\.net)/.*/(?:header(?:_2x)?|capsule_\\d+x\\d+(?:_2x)?)\\.' +
    '|(?:epicgames\\.com|unrealengine\\.com)/.*(?:/salesEvent/|-s1-|offerimagewide|dieselgamebox(?!tall))' +
    '|(?:^|[-_/])(?:1920x1080|2560x1440|1280x720|3840x2160|1600x900)(?:[-_.?]|$)' +
    ')',
  'i'
);

// Registro em memória de URLs confirmadas como verticais pela API de catálogo da Epic
const urlsCapasVerticaisEpic = new Set();
const MAX_URLS_VERTICAIS_MEM = 10000;

function registrarUrlCapaVerticalEpic(url) {
  if (!url || typeof url !== 'string') return;
  if (urlsCapasVerticaisEpic.size >= MAX_URLS_VERTICAIS_MEM && !urlsCapasVerticaisEpic.has(url)) {
    const primeira = urlsCapasVerticaisEpic.values().next().value;
    if (primeira !== undefined) urlsCapasVerticaisEpic.delete(primeira);
  }
  urlsCapasVerticaisEpic.add(url);
}

function ehUrlCapaVerticalEpicConfirmada(url) {
  if (!url || typeof url !== 'string') return false;
  const limpa = url.trim();
  if (!/^https?:\/\//i.test(limpa)) return false;
  if (URL_DIMENSAO_HORIZONTAL_RE.test(limpa)) return false;
  if (urlsCapasVerticaisEpic.has(limpa)) return true;
  if (/(?:epicgames\.com|unrealengine\.com)/i.test(limpa)) {
    if (/(?:\/salesEvent\/|-s1-|offerimagewide)/i.test(limpa)) return false;
    if (/(?:1200x1600|600x800|800x1200|-s2-|tall)/i.test(limpa)) return true;
  }
  return false;
}

/**
 * Avalia se `capaAtual` do catálogo global deve ser substituída por uma `novaCapaVertical`
 * (comprovadamente vertical 3:4) vinda da Epic:
 * - Substitui capas vazias, '#N/A' ou não-HTTP/DataURL;
 * - Preserva capas verticais curadas (IGDB, HLTB, Steam library_600x900/library_capsule e URLs customizadas);
 * - Substitui banners horizontais e thumbnails de baixa resolução (RAWG 16:9, Nintendo Switch 16:9,
 *   gstatic, Wikipedia, Metacritic, Steam header.jpg e banners 1920x1080/2560x1440/salesEvent da Epic).
 */
function deveSubstituirCapaPorVerticalEpic(capaAtual, novaCapaVertical) {
  if (typeof novaCapaVertical !== 'string' || !novaCapaVertical.trim()) return false;
  const nova = novaCapaVertical.trim();
  if (!/^https?:\/\//i.test(nova) || URL_DIMENSAO_HORIZONTAL_RE.test(nova)) return false;

  if (typeof capaAtual !== 'string') return true;
  const atual = capaAtual.trim();
  if (!atual || atual === '#N/A' || atual === 'N/A' || atual === '-') return true;
  if (!/^https?:\/\//i.test(atual) && !/^data:image\//i.test(atual)) return true;
  if (atual === nova) return false;

  if (FONTE_CAPA_VERTICAL_CURADA_RE.test(atual)) return false;
  if (FONTE_CAPA_SUBSTITUIVEL_RE.test(atual)) return true;

  return false;
}

const TIPOS_CAPA_IGNORADOS = new Set([
  'dieselgameboxlogo',
  'productlogo',
  'logo',
  'esrb',
  'pegi',
]);

const CATEGORIAS_EXCLUIDAS_EXATAS = new Set([
  'addons',
  'digitalextras',
  'engines',
  'editors',
  'mods',
  'plugins',
  'testing',
  'spthidden',
  'consumables',
  'currency',
  'subscriptions',
]);

const CATEGORIAS_EXCLUIDAS_PREFIXOS = [
  'addons/',
  'digitalextras/',
  'engines/',
  'editors/',
  'mods/',
  'plugins/',
  'testing/',
];

// Cache em memória apenas de metadados públicos do catálogo da Epic (nunca dados de usuário/sessão).
const CACHE_CATALOGO_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_CATALOGO_MAX_ITENS = 5000;
const cacheCatalogoEpic = new Map();

function limparCacheCatalogoEpic() {
  cacheCatalogoEpic.clear();
  urlsCapasVerticaisEpic.clear();
}

function lerCacheCatalogo(chave, agora = Date.now()) {
  const entry = cacheCatalogoEpic.get(chave);
  if (!entry) return undefined;
  if (entry.expiraEm <= agora) {
    cacheCatalogoEpic.delete(chave);
    return undefined;
  }
  return entry.valor;
}

function gravarCacheCatalogo(chave, valor, agora = Date.now()) {
  if (cacheCatalogoEpic.size >= CACHE_CATALOGO_MAX_ITENS && !cacheCatalogoEpic.has(chave)) {
    const primeiraChave = cacheCatalogoEpic.keys().next().value;
    if (primeiraChave !== undefined) cacheCatalogoEpic.delete(primeiraChave);
  }
  cacheCatalogoEpic.set(chave, {
    valor,
    expiraEm: agora + CACHE_CATALOGO_TTL_MS,
  });
}

function criarErroEpic(status, message, extras = {}) {
  const err = new Error(message);
  err.status = status;
  Object.assign(err, extras);
  return err;
}

function montarOpcoesTimeout(opcoesBase, timeoutMs) {
  const opcoes = { ...opcoesBase };
  if (timeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    opcoes.signal = AbortSignal.timeout(timeoutMs);
  }
  return opcoes;
}

/**
 * Extrai o authorizationCode a partir de:
 * - Código alfanumérico puro (ex.: 32 hex chars)
 * - JSON completo retornado pela página de redirect da Epic (`{"authorizationCode":"..."}`)
 * - Cópia textual formatada de visualizador JSON (`authorizationCode: "..."`)
 * - URL de redirect contendo `?code=...` ou `?authorizationCode=...`
 */
function extrairAuthorizationCodeEpic(entrada) {
  if (typeof entrada !== 'string' || !entrada.trim()) {
    return {
      ok: false,
      motivo: 'Cole o código de autorização (authorizationCode) ou o JSON exibido pela Epic Games.',
    };
  }

  const valor = entrada.trim();

  if (AUTH_CODE_RAW_RE.test(valor)) {
    return { ok: true, codigo: valor };
  }

  if (valor.startsWith('{')) {
    try {
      const parsed = JSON.parse(valor);
      if (parsed && typeof parsed === 'object') {
        if (
          Object.prototype.hasOwnProperty.call(parsed, 'authorizationCode') &&
          (parsed.authorizationCode === null || parsed.authorizationCode === '')
        ) {
          return {
            ok: false,
            motivo:
              'O authorizationCode veio vazio (null). Faça login na Epic Games no navegador pelo link do Passo 1 e copie o novo código.',
          };
        }
        const candidato =
          typeof parsed.authorizationCode === 'string' && parsed.authorizationCode.trim()
            ? parsed.authorizationCode.trim()
            : typeof parsed.code === 'string' && parsed.code.trim()
              ? parsed.code.trim()
              : '';
        if (AUTH_CODE_RAW_RE.test(candidato)) {
          return { ok: true, codigo: candidato };
        }
        if (parsed.redirectUrl && typeof parsed.redirectUrl === 'string') {
          const mUrl = parsed.redirectUrl.match(/[?&](?:authorizationCode|code)=([a-zA-Z0-9]{16,128})(?:[&#]|$)/i);
          if (mUrl) {
            return { ok: true, codigo: mUrl[1] };
          }
        }
      }
    } catch (_) {
      // Continua pros extratores por regex (ex.: JSON truncado ou tabela do Firefox)
    }
  }

  const matchNull = valor.match(/["']?authorizationCode["']?\s*[:=\t]\s*null\b/i);
  if (matchNull) {
    return {
      ok: false,
      motivo:
        'O authorizationCode veio vazio (null). Faça login na Epic Games no navegador pelo link do Passo 1 e copie o novo código.',
    };
  }

  const matchUrlParam = valor.match(/[?&](?:authorizationCode|code)=([a-zA-Z0-9]{16,128})(?:[&#\s"']|$)/i);
  if (matchUrlParam) {
    return { ok: true, codigo: matchUrlParam[1] };
  }

  const matchKeyVal = valor.match(/["']?authorizationCode["']?\s*[:=\t]\s*["']?([a-zA-Z0-9]{16,128})["']?/i);
  if (matchKeyVal) {
    return { ok: true, codigo: matchKeyVal[1] };
  }

  return {
    ok: false,
    motivo:
      'Formato inválido. Abra o link da Epic Games, copie o valor de "authorizationCode" (ou o JSON completo da página) e cole no campo.',
  };
}

/**
 * Converte um timestamp ISO da Epic (ex.: "2020-05-14T15:00:00.000Z") em "YYYY-MM-DD" válido.
 */
function normalizarDataIsoEpic(valor) {
  if (typeof valor !== 'string' || !valor.trim()) return null;
  const m = valor.trim().match(ISO_DATE_PREFIX_RE);
  if (!m) return null;
  const ano = Number(m[1]);
  const mes = Number(m[2]);
  const dia = Number(m[3]);
  if (ano < 1990 || ano > 2100 || mes < 1 || mes > 12 || dia < 1 || dia > 31) return null;
  const dt = new Date(Date.UTC(ano, mes - 1, dia));
  if (
    dt.getUTCFullYear() !== ano ||
    dt.getUTCMonth() !== mes - 1 ||
    dt.getUTCDate() !== dia
  ) {
    return null;
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/**
 * Troca um authorizationCode descartável por uma sessão efêmera em memória.
 */
async function autenticarCodigoEpic(
  entrada,
  {
    fetchImpl = globalThis.fetch,
    timeoutMs = 10000,
    clientId = process.env.EPIC_CLIENT_ID || DEFAULT_EPIC_CLIENT_ID,
    clientSecret = process.env.EPIC_CLIENT_SECRET || DEFAULT_EPIC_CLIENT_SECRET,
  } = {}
) {
  const extraido = extrairAuthorizationCodeEpic(entrada);
  if (!extraido.ok) {
    throw criarErroEpic(400, extraido.motivo);
  }
  if (typeof fetchImpl !== 'function') {
    throw criarErroEpic(500, 'Cliente HTTP indisponível para consultar a Epic Games.');
  }

  const basicToken = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const bodyParams = new URLSearchParams({
    grant_type: 'authorization_code',
    code: extraido.codigo,
    token_type: 'eg1',
  });

  let res;
  try {
    res = await fetchImpl(
      EPIC_OAUTH_TOKEN_URL,
      montarOpcoesTimeout(
        {
          method: 'POST',
          headers: {
            Authorization: `basic ${basicToken}`,
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
            'User-Agent': EPIC_USER_AGENT,
          },
          body: bodyParams.toString(),
        },
        timeoutMs
      )
    );
  } catch (_) {
    throw criarErroEpic(502, 'Não foi possível conectar aos servidores da Epic Games. Tente novamente em instantes.');
  }

  if (!res) {
    throw criarErroEpic(502, 'Sem resposta dos servidores de autenticação da Epic Games.');
  }
  if (res.status >= 500) {
    throw criarErroEpic(502, 'Os servidores da Epic Games responderam com erro temporário. Tente novamente.');
  }

  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    throw criarErroEpic(502, 'Resposta inválida do serviço de autenticação da Epic Games.');
  }

  if (!res.ok || (data && data.errorCode)) {
    const errorCode = data && typeof data.errorCode === 'string' ? data.errorCode : '';
    if (errorCode === 'errors.com.epicgames.oauth.corrective_action_required') {
      throw criarErroEpic(
        422,
        'Sua conta Epic possui uma ação pendente (ex.: aceitar termos atualizados no site da Epic Games) antes de sincronizar.'
      );
    }
    throw criarErroEpic(
      422,
      'Código de autorização da Epic inválido, expirado ou já utilizado. Abra novamente o link da Epic para gerar um código novo.'
    );
  }

  const accessToken = data && typeof data.access_token === 'string' ? data.access_token.trim() : '';
  const accountId = data && typeof data.account_id === 'string' ? data.account_id.trim() : '';
  const tokenType = data && typeof data.token_type === 'string' && data.token_type.trim() ? data.token_type.trim() : 'bearer';

  if (!accessToken || !accountId) {
    throw criarErroEpic(502, 'A Epic Games não retornou os dados esperados da sessão.');
  }

  let displayName =
    data && typeof data.displayName === 'string' && data.displayName.trim()
      ? data.displayName.trim().slice(0, 120)
      : null;

  if (!displayName) {
    try {
      const accRes = await fetchImpl(
        `${EPIC_ACCOUNT_INFO_URL_BASE}${encodeURIComponent(accountId)}`,
        montarOpcoesTimeout(
          {
            method: 'GET',
            headers: {
              Authorization: `${tokenType} ${accessToken}`,
              Accept: 'application/json',
              'User-Agent': EPIC_USER_AGENT,
            },
          },
          Math.min(timeoutMs, 5000)
        )
      );
      if (accRes && accRes.ok) {
        const accData = await accRes.json();
        if (accData && typeof accData.displayName === 'string' && accData.displayName.trim()) {
          displayName = accData.displayName.trim().slice(0, 120);
        }
      }
    } catch (_) {
      // Best-effort: nome de exibição é opcional
    }
  }

  return {
    accessToken,
    tokenType,
    accountId,
    displayName,
  };
}

/**
 * Revoga imediatamente o token temporário na Epic Games após concluir ou abortar a importação.
 */
async function encerrarSessaoEpic(
  accessToken,
  { tokenType = 'bearer', fetchImpl = globalThis.fetch, timeoutMs = 4000 } = {}
) {
  if (!accessToken || typeof fetchImpl !== 'function') return;
  try {
    await fetchImpl(
      `${EPIC_OAUTH_KILL_URL_BASE}${encodeURIComponent(accessToken)}`,
      montarOpcoesTimeout(
        {
          method: 'DELETE',
          headers: {
            Authorization: `${tokenType} ${accessToken}`,
            'User-Agent': EPIC_USER_AGENT,
          },
        },
        timeoutMs
      )
    );
  } catch (_) {
    // Best-effort: token já é descartado da memória local
  }
}

/**
 * Seleciona a melhor imagem de capa a partir de `keyImages` do catálogo da Epic
 * e informa se ela é comprovadamente vertical (`ehVertical: true`).
 */
function extrairCapaDetalhadaCatalogoEpic(keyImages) {
  if (!Array.isArray(keyImages) || keyImages.length === 0) {
    return { url: null, ehVertical: false };
  }

  const validas = [];
  for (const img of keyImages) {
    if (!img || typeof img.url !== 'string') continue;
    const url = img.url.trim();
    if (!/^https?:\/\//i.test(url)) continue;
    const tipo = typeof img.type === 'string' ? img.type.trim() : '';
    const tipoLower = tipo.toLowerCase();
    if (TIPOS_CAPA_IGNORADOS.has(tipoLower)) continue;
    validas.push({ tipo, tipoLower, url });
  }
  if (validas.length === 0) {
    return { url: null, ehVertical: false };
  }

  for (const alvo of TIPOS_CAPA_PRIORIDADE) {
    const alvoLower = alvo.toLowerCase();
    const encontrada = validas.find((v) => v.tipoLower === alvoLower);
    if (encontrada) {
      const ehVertical =
        TIPOS_CAPA_VERTICAIS.has(encontrada.tipoLower) &&
        !URL_DIMENSAO_HORIZONTAL_RE.test(encontrada.url);
      if (ehVertical) registrarUrlCapaVerticalEpic(encontrada.url);
      return { url: encontrada.url, ehVertical };
    }
  }

  return { url: validas[0].url, ehVertical: false };
}

/**
 * Seleciona a melhor URL de capa a partir de `keyImages` do catálogo da Epic:
 * prioriza artes verticais (DieselGameBoxTall / OfferImageTall) e cai para horizontais
 * (DieselGameBox / OfferImageWide), nunca selecionando logos transparentes.
 */
function extrairCapaCatalogoEpic(keyImages) {
  return extrairCapaDetalhadaCatalogoEpic(keyImages).url;
}

/**
 * Decide se um item do catálogo da Epic representa um jogo base (excluindo DLCs/add-ons,
 * trilhas sonoras/artbooks, Unreal Engine, modkits, plugins e audiences internos).
 */
function avaliarItemCatalogoEpic(catalogItem) {
  if (!catalogItem || typeof catalogItem !== 'object') {
    return { ehJogoBase: false, motivo: 'ausente' };
  }

  const titulo = typeof catalogItem.title === 'string' ? catalogItem.title.trim() : '';
  if (!titulo) {
    return { ehJogoBase: false, motivo: 'sem_titulo' };
  }

  // Qualquer item vinculado a um mainGameItem é DLC / expansão / pacote adicional
  if (catalogItem.mainGameItem && typeof catalogItem.mainGameItem === 'object' && catalogItem.mainGameItem.id) {
    return { ehJogoBase: false, motivo: 'dlc_main_game' };
  }

  const categorias = Array.isArray(catalogItem.categories) ? catalogItem.categories : [];
  const paths = categorias
    .map((c) => (c && typeof c.path === 'string' ? c.path.trim().toLowerCase() : ''))
    .filter(Boolean);

  for (const p of paths) {
    if (CATEGORIAS_EXCLUIDAS_EXATAS.has(p)) {
      return { ehJogoBase: false, motivo: 'categoria_excluida' };
    }
    if (CATEGORIAS_EXCLUIDAS_PREFIXOS.some((pref) => p.startsWith(pref))) {
      return { ehJogoBase: false, motivo: 'categoria_excluida' };
    }
  }

  const temCategoriaJogoOuApp = paths.some(
    (p) => p === 'games' || p.startsWith('games/') || p === 'applications' || p.startsWith('applications/')
  );
  if (!temCategoriaJogoOuApp) {
    return { ehJogoBase: false, motivo: 'sem_categoria_jogo' };
  }

  const capaDetalhada = extrairCapaDetalhadaCatalogoEpic(catalogItem.keyImages);

  return {
    ehJogoBase: true,
    titulo,
    capa: capaDetalhada.url,
    capaVertical: capaDetalhada.ehVertical ? capaDetalhada.url : null,
  };
}

async function buscarDatasEntitlementsEpic(
  sessao,
  { fetchImpl, timeoutMs = 8000, maxPaginas = 6, pageSize = 1000 }
) {
  const datasPorCatalogId = new Map();
  let start = 0;

  for (let pagina = 0; pagina < maxPaginas; pagina++) {
    const url = `${EPIC_ENTITLEMENTS_URL_BASE}${encodeURIComponent(sessao.accountId)}/entitlements?start=${start}&count=${pageSize}`;
    let res;
    try {
      res = await fetchImpl(
        url,
        montarOpcoesTimeout(
          {
            method: 'GET',
            headers: {
              Authorization: `${sessao.tokenType || 'bearer'} ${sessao.accessToken}`,
              Accept: 'application/json',
              'User-Agent': EPIC_USER_AGENT,
            },
          },
          timeoutMs
        )
      );
    } catch (_) {
      break;
    }

    if (!res || !res.ok) break;

    let lista;
    try {
      lista = await res.json();
    } catch (_) {
      break;
    }
    if (!Array.isArray(lista) || lista.length === 0) break;

    for (const ent of lista) {
      if (!ent || typeof ent.catalogItemId !== 'string') continue;
      const cid = ent.catalogItemId.trim();
      const dataIso = normalizarDataIsoEpic(ent.grantDate || ent.created);
      if (!cid || !dataIso) continue;
      const anterior = datasPorCatalogId.get(cid);
      if (!anterior || dataIso < anterior) {
        datasPorCatalogId.set(cid, dataIso);
      }
    }

    if (lista.length < pageSize) break;
    start += lista.length;
  }

  return datasPorCatalogId;
}

async function consultarChunkCatalogoNamespace(
  sessao,
  namespace,
  idsChunk,
  { fetchImpl, timeoutMs }
) {
  const params = new URLSearchParams();
  for (const id of idsChunk) {
    params.append('id', id);
  }
  params.set('includeMainGameDetails', 'true');
  params.set('country', 'US');
  params.set('locale', 'en-US');

  const url = `${EPIC_CATALOG_URL_BASE}${encodeURIComponent(namespace)}/bulk/items?${params.toString()}`;
  const res = await fetchImpl(
    url,
    montarOpcoesTimeout(
      {
        method: 'GET',
        headers: {
          Authorization: `${sessao.tokenType || 'bearer'} ${sessao.accessToken}`,
          Accept: 'application/json',
          'User-Agent': EPIC_USER_AGENT,
        },
      },
      timeoutMs
    )
  );

  if (!res || !res.ok) {
    throw new Error(`HTTP ${res ? res.status : 'sem resposta'}`);
  }

  const data = await res.json();
  return data && typeof data === 'object' ? data : {};
}

async function resolverMetadadosCatalogoEpicEmLote(
  sessao,
  itensCandidatos,
  {
    fetchImpl = globalThis.fetch,
    chunkSize = 25,
    concurrency = 6,
    timeoutMs = 10000,
    usarCache = true,
  } = {}
) {
  const resultado = new Map();
  const porNamespace = new Map();
  const agora = Date.now();

  for (const item of itensCandidatos) {
    const chave = `${item.namespace}:${item.catalogItemId}`;
    if (usarCache) {
      const emCache = lerCacheCatalogo(chave, agora);
      if (emCache !== undefined) {
        resultado.set(chave, emCache);
        continue;
      }
    }
    let listaNs = porNamespace.get(item.namespace);
    if (!listaNs) {
      listaNs = [];
      porNamespace.set(item.namespace, listaNs);
    }
    listaNs.push(item.catalogItemId);
  }

  const tarefas = [];
  for (const [namespace, ids] of porNamespace.entries()) {
    for (let i = 0; i < ids.length; i += chunkSize) {
      tarefas.push({ namespace, idsChunk: ids.slice(i, i + chunkSize) });
    }
  }

  if (tarefas.length === 0) return resultado;

  let cursor = 0;
  const numWorkers = Math.min(Math.max(1, concurrency), tarefas.length);
  const workers = Array.from({ length: numWorkers }, async () => {
    while (cursor < tarefas.length) {
      const idx = cursor++;
      const { namespace, idsChunk } = tarefas[idx];
      try {
        const mapaObj = await consultarChunkCatalogoNamespace(sessao, namespace, idsChunk, {
          fetchImpl,
          timeoutMs,
        });
        for (const cid of idsChunk) {
          const chave = `${namespace}:${cid}`;
          const avaliado = avaliarItemCatalogoEpic(mapaObj[cid]);
          resultado.set(chave, avaliado);
          if (usarCache) gravarCacheCatalogo(chave, avaliado);
        }
      } catch (err) {
        // Se um lote multi-item falhar (ex.: 1 item removido), tenta individualmente
        if (idsChunk.length > 1) {
          for (const cid of idsChunk) {
            const chave = `${namespace}:${cid}`;
            try {
              const unitObj = await consultarChunkCatalogoNamespace(sessao, namespace, [cid], {
                fetchImpl,
                timeoutMs,
              });
              const avaliado = avaliarItemCatalogoEpic(unitObj[cid]);
              resultado.set(chave, avaliado);
              if (usarCache) gravarCacheCatalogo(chave, avaliado);
            } catch (_) {
              resultado.set(chave, { ehJogoBase: false, motivo: 'erro_catalogo' });
            }
          }
        } else {
          const chave = `${namespace}:${idsChunk[0]}`;
          resultado.set(chave, { ehJogoBase: false, motivo: 'erro_catalogo' });
        }
      }
    }
  });

  await Promise.all(workers);
  return resultado;
}

/**
 * Consulta toda a biblioteca da conta Epic autenticada (paginando nextCursor),
 * enriquece com datas de aquisição e metadados do catálogo e retorna apenas
 * jogos base + contagem de extras/DLCs/engines descartados.
 */
async function consultarBibliotecaEpic(
  sessao,
  {
    fetchImpl = globalThis.fetch,
    timeoutMs = 10000,
    maxPaginas = 50,
    usarCacheCatalogo = true,
  } = {}
) {
  if (!sessao || !sessao.accessToken) {
    throw criarErroEpic(401, 'Sessão da Epic Games ausente.');
  }

  const registrosBrutos = [];
  const cursoresVistos = new Set();
  let nextCursor = null;

  for (let pagina = 0; pagina < maxPaginas; pagina++) {
    const params = new URLSearchParams({ includeMetadata: 'true' });
    if (nextCursor) params.set('cursor', nextCursor);
    const url = `${EPIC_LIBRARY_ITEMS_URL}?${params.toString()}`;

    let res;
    try {
      res = await fetchImpl(
        url,
        montarOpcoesTimeout(
          {
            method: 'GET',
            headers: {
              Authorization: `${sessao.tokenType || 'bearer'} ${sessao.accessToken}`,
              Accept: 'application/json',
              'User-Agent': EPIC_USER_AGENT,
            },
          },
          timeoutMs
        )
      );
    } catch (_) {
      throw criarErroEpic(502, 'Falha de conexão ao consultar a biblioteca da Epic Games.');
    }

    if (!res || !res.ok) {
      throw criarErroEpic(502, 'A API de biblioteca da Epic Games respondeu com erro. Tente novamente.');
    }

    let data;
    try {
      data = await res.json();
    } catch (_) {
      throw criarErroEpic(502, 'Resposta inválida ao ler a biblioteca da Epic Games.');
    }

    const records = data && Array.isArray(data.records) ? data.records : null;
    if (!records) {
      throw criarErroEpic(502, 'Formato inesperado retornado pela biblioteca da Epic Games.');
    }

    registrosBrutos.push(...records);

    const proximo =
      data.responseMetadata && typeof data.responseMetadata.nextCursor === 'string'
        ? data.responseMetadata.nextCursor.trim()
        : '';
    if (!proximo || cursoresVistos.has(proximo)) break;
    cursoresVistos.add(proximo);
    nextCursor = proximo;
  }

  let itensIgnorados = 0;
  const candidatosPorCatalogId = new Map();

  for (const rec of registrosBrutos) {
    if (!rec || typeof rec !== 'object') continue;
    const namespace = typeof rec.namespace === 'string' ? rec.namespace.trim() : '';
    const catalogItemId = typeof rec.catalogItemId === 'string' ? rec.catalogItemId.trim() : '';
    const appName = typeof rec.appName === 'string' ? rec.appName.trim() : '';
    const sandboxType = typeof rec.sandboxType === 'string' ? rec.sandboxType.trim().toUpperCase() : '';

    if (!namespace || !catalogItemId) {
      itensIgnorados++;
      continue;
    }

    // Filtra Unreal Engine, sandboxes privados de dev/staging e placeholder legado '1'
    if (namespace.toLowerCase() === 'ue' || sandboxType === 'PRIVATE' || appName === '1') {
      itensIgnorados++;
      continue;
    }

    const dataRec = normalizarDataIsoEpic(
      rec.acquisitionDate || rec.grantDate || rec.created || (rec.metadata && rec.metadata.acquisitionDate)
    );

    const existente = candidatosPorCatalogId.get(catalogItemId);
    if (existente) {
      if (dataRec && (!existente.dataAquisicao || dataRec < existente.dataAquisicao)) {
        existente.dataAquisicao = dataRec;
      }
      continue;
    }

    candidatosPorCatalogId.set(catalogItemId, {
      namespace,
      catalogItemId,
      appName,
      dataAquisicao: dataRec,
      metadataInline: rec.metadata && typeof rec.metadata === 'object' ? rec.metadata : null,
    });
  }

  const candidatos = Array.from(candidatosPorCatalogId.values());
  if (candidatos.length === 0) {
    return {
      totalRegistros: registrosBrutos.length,
      itensIgnorados,
      jogosEpic: [],
    };
  }

  // Se houver candidatos sem acquisitionDate direto em library-service, busca grantDate em entitlements (best-effort)
  const faltaData = candidatos.some((c) => !c.dataAquisicao);
  if (faltaData) {
    const datasEntitlements = await buscarDatasEntitlementsEpic(sessao, { fetchImpl, timeoutMs });
    for (const c of candidatos) {
      if (!c.dataAquisicao && datasEntitlements.has(c.catalogItemId)) {
        c.dataAquisicao = datasEntitlements.get(c.catalogItemId);
      }
    }
  }

  const metadadosMapa = await resolverMetadadosCatalogoEpicEmLote(sessao, candidatos, {
    fetchImpl,
    timeoutMs,
    usarCache: usarCacheCatalogo,
  });

  const jogosEpic = [];
  for (const cand of candidatos) {
    const chave = `${cand.namespace}:${cand.catalogItemId}`;
    let avaliado = metadadosMapa.get(chave);

    // Fallback raro se o bulk/items falhou mas library-service trouxe metadata inline completo
    if ((!avaliado || avaliado.motivo === 'erro_catalogo') && cand.metadataInline) {
      avaliado = avaliarItemCatalogoEpic(cand.metadataInline);
    }

    if (!avaliado || !avaliado.ehJogoBase) {
      itensIgnorados++;
      continue;
    }

    jogosEpic.push({
      catalogItemId: cand.catalogItemId,
      namespace: cand.namespace,
      appName: cand.appName || null,
      titulo: avaliado.titulo,
      capa: avaliado.capa || null,
      capaVertical: avaliado.capaVertical || null,
      dataAquisicao: cand.dataAquisicao || null,
    });
  }

  return {
    totalRegistros: registrosBrutos.length,
    itensIgnorados,
    jogosEpic,
  };
}

function sanitizarTituloEpicPendente(titulo, catalogItemId) {
  const bruto = typeof titulo === 'string' && titulo.trim() ? titulo.trim() : `Epic Item ${catalogItemId}`;
  return bruto.length > 255 ? bruto.slice(0, 255) : bruto;
}

function normalizarPosseDataExistente(valor) {
  if (!valor) return null;
  if (valor instanceof Date && !Number.isNaN(valor.getTime())) {
    return valor.toISOString().slice(0, 10);
  }
  return normalizarDataIsoEpic(String(valor));
}

/**
 * Classifica os jogos base da Epic para usuário comum ou admin (curadoria global):
 * - Match seguro: catalogItemId inequívoco -> título normalizado Nível 1 único.
 * - Preenche identificador_externo (quando NULL) e data_aquisicao (somente quando NULL,
 *   preservando datas manuais) nas posses pré-existentes da EPIC.
 */
function classificarJogosEpic({
  jogosEpic = [],
  indice,
  capaAtualPorJogoId = new Map(),
  ehAdmin = false,
  possesUsuarioNaEpic = [],
} = {}) {
  const idsProcessados = new Set();
  const capasCatalogoParaAtualizar = [];
  const jogosComCapaAgendada = new Set();

  const avaliarAutoCuraCapa = (jogoId, capaVerticalEpic) => {
    if (!jogoId || !capaVerticalEpic || jogosComCapaAgendada.has(jogoId)) return;
    const capaAtual = capaAtualPorJogoId instanceof Map ? capaAtualPorJogoId.get(Number(jogoId)) : undefined;
    if (deveSubstituirCapaPorVerticalEpic(capaAtual, capaVerticalEpic)) {
      jogosComCapaAgendada.add(Number(jogoId));
      capasCatalogoParaAtualizar.push({
        jogoId: Number(jogoId),
        capa: capaVerticalEpic,
      });
    }
  };

  if (ehAdmin) {
    let jaNoCatalogo = 0;
    const pendentesParaInserir = [];

    for (const jogo of jogosEpic) {
      if (!jogo || !jogo.catalogItemId) continue;
      const idExt = String(jogo.catalogItemId).trim();
      if (!idExt || idsProcessados.has(idExt)) continue;
      idsProcessados.add(idExt);

      const candidatosId = indice.candidatosPorAppId.get(idExt);
      if (candidatosId && candidatosId.size > 0) {
        if (candidatosId.size === 1) {
          const [unicoJogoId] = candidatosId;
          avaliarAutoCuraCapa(unicoJogoId, jogo.capaVertical);
        }
        jaNoCatalogo++;
        continue;
      }

      const match = resolverMatchCatalogoSteam(indice, idExt, jogo.titulo);
      if (match) {
        avaliarAutoCuraCapa(match.jogo.id, jogo.capaVertical);
        jaNoCatalogo++;
        continue;
      }

      pendentesParaInserir.push({
        identificadorExterno: idExt,
        titulo: sanitizarTituloEpicPendente(jogo.titulo, idExt),
        capa: jogo.capa || null,
        dataAquisicao: normalizarDataIsoEpic(jogo.dataAquisicao),
      });
    }

    return {
      jaPossuidos: 0,
      jaNoCatalogo,
      datasPreenchidas: 0,
      capasCatalogoParaAtualizar,
      possesParaAtualizar: [],
      possesParaCriar: [],
      pendentesParaInserir,
    };
  }

  const possePorIdExterno = new Map();
  const possePorJogoId = new Map();
  for (const p of possesUsuarioNaEpic) {
    if (!p) continue;
    const registro = {
      id: Number(p.id),
      jogo_id: Number(p.jogo_id),
      identificador_externo: p.identificador_externo ? String(p.identificador_externo).trim() : null,
      data_aquisicao: normalizarPosseDataExistente(p.data_aquisicao),
    };
    possePorJogoId.set(registro.jogo_id, registro);
    if (registro.identificador_externo) {
      possePorIdExterno.set(registro.identificador_externo, registro);
    }
  }

  let jaPossuidos = 0;
  let datasPreenchidas = 0;
  const possesParaAtualizar = [];
  const possesAgendadasUpdate = new Set();
  const possesParaCriar = [];
  const jogosAgendadosCriacao = new Set();
  const pendentesParaInserir = [];

  const agendarAtualizacaoPosseExistente = (posseExistente, idExt, dataIso) => {
    if (possesAgendadasUpdate.has(posseExistente.id)) return;
    const precisaVincularId = !posseExistente.identificador_externo && Boolean(idExt);
    const precisaPreencherData = !posseExistente.data_aquisicao && Boolean(dataIso);
    if (!precisaVincularId && !precisaPreencherData) return;

    possesAgendadasUpdate.add(posseExistente.id);
    if (precisaVincularId) {
      posseExistente.identificador_externo = idExt;
      possePorIdExterno.set(idExt, posseExistente);
    }
    if (precisaPreencherData) {
      posseExistente.data_aquisicao = dataIso;
      datasPreenchidas++;
    }

    possesParaAtualizar.push({
      posseId: posseExistente.id,
      jogoId: posseExistente.jogo_id,
      identificadorExterno: precisaVincularId ? idExt : null,
      dataAquisicao: precisaPreencherData ? dataIso : null,
    });
  };

  for (const jogo of jogosEpic) {
    if (!jogo || !jogo.catalogItemId) continue;
    const idExt = String(jogo.catalogItemId).trim();
    if (!idExt || idsProcessados.has(idExt)) continue;
    idsProcessados.add(idExt);

    const dataIso = normalizarDataIsoEpic(jogo.dataAquisicao);

    const posseMesmoIdExt = possePorIdExterno.get(idExt);
    if (posseMesmoIdExt) {
      jaPossuidos++;
      agendarAtualizacaoPosseExistente(posseMesmoIdExt, idExt, dataIso);
      avaliarAutoCuraCapa(posseMesmoIdExt.jogo_id, jogo.capaVertical);
      continue;
    }

    const match = resolverMatchCatalogoSteam(indice, idExt, jogo.titulo);
    if (match) {
      const jogoId = match.jogo.id;
      avaliarAutoCuraCapa(jogoId, jogo.capaVertical);
      const posseExistente = possePorJogoId.get(jogoId);
      if (posseExistente) {
        jaPossuidos++;
        agendarAtualizacaoPosseExistente(posseExistente, idExt, dataIso);
        continue;
      }

      if (jogosAgendadosCriacao.has(jogoId)) {
        jaPossuidos++;
        continue;
      }

      jogosAgendadosCriacao.add(jogoId);
      possesParaCriar.push({
        jogoId,
        titulo: match.jogo.titulo,
        identificadorExterno: idExt,
        dataAquisicao: dataIso,
        origem: match.origem,
      });
      continue;
    }

    pendentesParaInserir.push({
      identificadorExterno: idExt,
      titulo: sanitizarTituloEpicPendente(jogo.titulo, idExt),
      capa: jogo.capa || null,
      dataAquisicao: dataIso,
    });
  }

  return {
    jaPossuidos,
    jaNoCatalogo: 0,
    datasPreenchidas,
    capasCatalogoParaAtualizar,
    possesParaAtualizar,
    possesParaCriar,
    pendentesParaInserir,
  };
}

module.exports = {
  EPIC_AUTH_REDIRECT_URL,
  EPIC_OAUTH_TOKEN_URL,
  EPIC_LIBRARY_ITEMS_URL,
  EPIC_CATALOG_URL_BASE,
  limparCacheCatalogoEpic,
  extrairAuthorizationCodeEpic,
  normalizarDataIsoEpic,
  autenticarCodigoEpic,
  encerrarSessaoEpic,
  extrairCapaCatalogoEpic,
  extrairCapaDetalhadaCatalogoEpic,
  registrarUrlCapaVerticalEpic,
  ehUrlCapaVerticalEpicConfirmada,
  deveSubstituirCapaPorVerticalEpic,
  avaliarItemCatalogoEpic,
  consultarBibliotecaEpic,
  construirIndiceCatalogoEpic: construirIndiceCatalogoSteam,
  classificarJogosEpic,
};
