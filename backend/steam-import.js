// Utilitários de importação da Steam:
// - Parsing e resolução de SteamID64 / URL de perfil (/profiles/...) / URL personalizada (/id/... via ResolveVanityURL)
// - Indexação do catálogo global e match automático seguro (AppID inequívoco -> título normalizado Nível 1 único)

const { normalizarBasico } = require('./busca-titulo');

const STEAM_RESOLVE_VANITY_URL = 'https://api.steampowered.com/ISteamUser/ResolveVanityURL/v1/';
const STEAM_ID64_RE = /^\d{17}$/;
const VANITY_SLUG_RE = /^[a-zA-Z0-9_-]{2,64}$/;
const PROFILE_URL_RE = /^(?:https?:\/\/)?(?:www\.)?steamcommunity\.com\/profiles\/([^/?#\s]+)(?:[/?#].*)?$/i;
const VANITY_URL_RE = /^(?:https?:\/\/)?(?:www\.)?steamcommunity\.com\/id\/([^/?#\s]+)(?:[/?#].*)?$/i;

function criarErroSteam(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/**
 * Analisa a entrada do usuário para conta Steam.
 * Aceita:
 * - SteamID64 numérico (17 dígitos)
 * - URL de perfil `steamcommunity.com/profiles/<SteamID64>`
 * - URL personalizada `steamcommunity.com/id/<apelido>`
 * - Apelido personalizado avulso (`<apelido>`)
 */
function extrairIdentificadorSteam(entrada) {
  if (typeof entrada !== 'string' || !entrada.trim()) {
    return {
      tipo: 'invalido',
      motivo: 'Informe seu SteamID64 ou o link do seu perfil Steam.',
    };
  }

  const valor = entrada.trim();

  if (STEAM_ID64_RE.test(valor)) {
    return { tipo: 'steamid64', valor };
  }

  const matchProfile = valor.match(PROFILE_URL_RE);
  if (matchProfile) {
    const idExtraido = matchProfile[1].trim();
    if (STEAM_ID64_RE.test(idExtraido)) {
      return { tipo: 'steamid64', valor: idExtraido };
    }
    return {
      tipo: 'invalido',
      motivo: 'Link /profiles/ da Steam inválido. O SteamID64 deve ter 17 dígitos.',
    };
  }

  const matchVanity = valor.match(VANITY_URL_RE);
  if (matchVanity) {
    let slug = matchVanity[1].trim();
    try {
      slug = decodeURIComponent(slug).trim();
    } catch (_) {
      return {
        tipo: 'invalido',
        motivo: 'URL personalizada (/id/...) da Steam inválida.',
      };
    }
    if (VANITY_SLUG_RE.test(slug)) {
      return { tipo: 'vanity', valor: slug };
    }
    return {
      tipo: 'invalido',
      motivo: 'URL personalizada (/id/...) da Steam inválida.',
    };
  }

  if (valor.includes('://') || valor.includes('/') || /\s/.test(valor)) {
    return {
      tipo: 'invalido',
      motivo: 'Formato inválido. Informe seu SteamID64 (17 dígitos) ou o link do perfil (steamcommunity.com/profiles/... ou steamcommunity.com/id/...).',
    };
  }

  if (/^\d+$/.test(valor)) {
    return {
      tipo: 'invalido',
      motivo: 'SteamID64 inválido (deve ter 17 dígitos). Você também pode colar o link do seu perfil Steam (/profiles/... ou /id/...).',
    };
  }

  if (VANITY_SLUG_RE.test(valor)) {
    return { tipo: 'vanity', valor };
  }

  return {
    tipo: 'invalido',
    motivo: 'Formato inválido. Informe seu SteamID64 (17 dígitos) ou o link do perfil (steamcommunity.com/profiles/... ou steamcommunity.com/id/...).',
  };
}

/**
 * Converte a entrada do usuário (SteamID64, link `/profiles/...`, link `/id/...` ou apelido)
 * para um SteamID64 de 17 dígitos. Só consulta `ResolveVanityURL` quando necessário.
 */
async function resolverSteamId64(
  entrada,
  { steamApiKey, fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}
) {
  const parsed = extrairIdentificadorSteam(entrada);
  if (parsed.tipo === 'invalido') {
    throw criarErroSteam(400, parsed.motivo);
  }
  if (parsed.tipo === 'steamid64') {
    return parsed.valor;
  }

  if (!steamApiKey) {
    throw criarErroSteam(500, 'Importador da Steam não configurado (falta STEAM_API_KEY) para resolver URL personalizada.');
  }
  if (typeof fetchImpl !== 'function') {
    throw criarErroSteam(500, 'Cliente HTTP indisponível para consultar a Steam.');
  }

  const url = `${STEAM_RESOLVE_VANITY_URL}?key=${encodeURIComponent(steamApiKey)}&vanityurl=${encodeURIComponent(parsed.valor)}&format=json`;
  const options = {};
  if (timeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    options.signal = AbortSignal.timeout(timeoutMs);
  }

  let res;
  try {
    res = await fetchImpl(url, options);
  } catch (err) {
    throw criarErroSteam(502, 'Não foi possível consultar a Steam para resolver o link do perfil. Tente novamente ou informe o SteamID64.');
  }

  if (!res || !res.ok) {
    throw criarErroSteam(502, 'A API da Steam respondeu com erro ao resolver o link do perfil. Tente novamente ou informe o SteamID64.');
  }

  let data;
  try {
    data = await res.json();
  } catch (_) {
    throw criarErroSteam(502, 'Resposta inválida da Steam ao resolver o link do perfil.');
  }

  const response = data && data.response;
  const steamid = response && response.steamid ? String(response.steamid).trim() : '';
  if (response && response.success === 1 && STEAM_ID64_RE.test(steamid)) {
    return steamid;
  }

  throw criarErroSteam(
    422,
    'Perfil Steam não encontrado para esse link/apelido. Confira a URL personalizada (/id/...) ou informe seu SteamID64 (17 dígitos).'
  );
}

/**
 * Monta índices em memória do catálogo global e dos vínculos `appid -> jogo_id`
 * já confirmados em `posses` e `importacoes_pendentes` (resolvidas).
 */
function construirIndiceCatalogoSteam({ jogos = [], vinculosAppId = [] } = {}) {
  const jogoPorId = new Map();
  const jogosPorTituloN1 = new Map();

  for (const jogo of jogos) {
    if (!jogo || jogo.id == null) continue;
    const item = { id: Number(jogo.id), titulo: jogo.titulo || '' };
    jogoPorId.set(item.id, item);

    const n1 = normalizarBasico(item.titulo);
    if (!n1) continue;
    const lista = jogosPorTituloN1.get(n1);
    if (lista) {
      lista.push(item);
    } else {
      jogosPorTituloN1.set(n1, [item]);
    }
  }

  const candidatosPorAppId = new Map();
  for (const v of vinculosAppId) {
    if (!v || v.identificador_externo == null || v.jogo_id == null) continue;
    const appid = String(v.identificador_externo).trim();
    const jogoId = Number(v.jogo_id);
    if (!appid || !jogoPorId.has(jogoId)) continue;
    let set = candidatosPorAppId.get(appid);
    if (!set) {
      set = new Set();
      candidatosPorAppId.set(appid, set);
    }
    set.add(jogoId);
  }

  return { jogoPorId, jogosPorTituloN1, candidatosPorAppId };
}

/**
 * Tenta casar um item da Steam com um único jogo do catálogo global:
 * 1) AppID já conhecido de forma inequívoca (exatamente 1 jogo_id vinculado);
 *    se o mesmo AppID estiver ligado a >1 jogo_id, é tratado como ambíguo (vai pra pendentes).
 * 2) Título exato normalizado Nível 1 (`normalizarBasico`) com candidato único no catálogo;
 *    se houver >1 jogo com o mesmo título normalizado (ex.: remakes), vai pra pendentes.
 */
function resolverMatchCatalogoSteam(indice, appid, tituloSteam) {
  const appIdStr = String(appid).trim();
  const candidatosApp = indice.candidatosPorAppId.get(appIdStr);
  if (candidatosApp && candidatosApp.size > 0) {
    if (candidatosApp.size === 1) {
      const [jogoId] = candidatosApp;
      const jogo = indice.jogoPorId.get(jogoId);
      if (jogo) {
        return { jogo, origem: 'appid' };
      }
    }
    // Conflito de AppID vinculado a múltiplos jogos: exige revisão humana.
    return null;
  }

  const n1 = normalizarBasico(tituloSteam);
  if (!n1) return null;
  const candidatosTitulo = indice.jogosPorTituloN1.get(n1);
  if (candidatosTitulo && candidatosTitulo.length === 1) {
    return { jogo: candidatosTitulo[0], origem: 'titulo_n1' };
  }

  return null;
}

function sanitizarTituloPendente(nomeSteam, appid) {
  const bruto = typeof nomeSteam === 'string' && nomeSteam.trim() ? nomeSteam : `Steam App ${appid}`;
  return bruto.length > 255 ? bruto.slice(0, 255) : bruto;
}

/**
 * Classifica os jogos retornados por `IPlayerService/GetOwnedGames` para
 * usuário comum (com auto-criação de posses e backfill de posse manual)
 * ou para conta admin (curadoria global, sem criar posses).
 */
function classificarJogosSteam({
  jogosSteam = [],
  indice,
  ehAdmin = false,
  possesUsuarioNaSteam = [],
} = {}) {
  const appIdsProcessados = new Set();

  if (ehAdmin) {
    let jaNoCatalogo = 0;
    const pendentesParaInserir = [];

    for (const jogo of jogosSteam) {
      if (!jogo || jogo.appid == null) continue;
      const appid = String(jogo.appid).trim();
      if (!appid || appIdsProcessados.has(appid)) continue;
      appIdsProcessados.add(appid);

      // Admin pula qualquer appid já associado anteriormente (posses ou curadoria)
      const candidatosApp = indice.candidatosPorAppId.get(appid);
      if (candidatosApp && candidatosApp.size > 0) {
        jaNoCatalogo++;
        continue;
      }

      // E também pula títulos já presentes no catálogo por match Nível 1 inequívoco
      const match = resolverMatchCatalogoSteam(indice, appid, jogo.name);
      if (match) {
        jaNoCatalogo++;
        continue;
      }

      pendentesParaInserir.push({
        appid,
        titulo: sanitizarTituloPendente(jogo.name, appid),
      });
    }

    return {
      jaPossuidos: 0,
      jaNoCatalogo,
      possesParaVincularAppId: [],
      possesParaCriar: [],
      pendentesParaInserir,
    };
  }

  const appIdsDoUsuario = new Set();
  const possePorJogoId = new Map();
  for (const p of possesUsuarioNaSteam) {
    if (!p) continue;
    if (p.identificador_externo != null && String(p.identificador_externo).trim()) {
      appIdsDoUsuario.add(String(p.identificador_externo).trim());
    }
    possePorJogoId.set(Number(p.jogo_id), {
      id: Number(p.id),
      jogo_id: Number(p.jogo_id),
      identificador_externo: p.identificador_externo ? String(p.identificador_externo).trim() : null,
    });
  }

  let jaPossuidos = 0;
  const possesParaVincularAppId = [];
  const possesParaCriar = [];
  const pendentesParaInserir = [];
  const jogosAgendadosNoLote = new Set();

  for (const jogo of jogosSteam) {
    if (!jogo || jogo.appid == null) continue;
    const appid = String(jogo.appid).trim();
    if (!appid || appIdsProcessados.has(appid)) continue;
    appIdsProcessados.add(appid);

    if (appIdsDoUsuario.has(appid)) {
      jaPossuidos++;
      continue;
    }

    const match = resolverMatchCatalogoSteam(indice, appid, jogo.name);
    if (match) {
      const jogoId = match.jogo.id;
      const posseExistente = possePorJogoId.get(jogoId);
      if (posseExistente) {
        jaPossuidos++;
        if (!posseExistente.identificador_externo) {
          possesParaVincularAppId.push({
            posseId: posseExistente.id,
            jogoId,
            appid,
          });
          posseExistente.identificador_externo = appid;
        }
        continue;
      }

      if (jogosAgendadosNoLote.has(jogoId)) {
        jaPossuidos++;
        continue;
      }

      jogosAgendadosNoLote.add(jogoId);
      possesParaCriar.push({
        jogoId,
        titulo: match.jogo.titulo,
        appid,
        origem: match.origem,
      });
      continue;
    }

    pendentesParaInserir.push({
      appid,
      titulo: sanitizarTituloPendente(jogo.name, appid),
    });
  }

  return {
    jaPossuidos,
    jaNoCatalogo: 0,
    possesParaVincularAppId,
    possesParaCriar,
    pendentesParaInserir,
  };
}

module.exports = {
  STEAM_RESOLVE_VANITY_URL,
  extrairIdentificadorSteam,
  resolverSteamId64,
  construirIndiceCatalogoSteam,
  resolverMatchCatalogoSteam,
  classificarJogosSteam,
};
