/**
 * Serviço de Metadados Ricos e Carregamento Consolidado de Animes
 * Utiliza o "Super-Pacote Único" do AniList GraphQL (1 requisição traz 90% dos dados:
 * banner, trailer, streamers oficiais e os 25 personagens com dubladores japoneses).
 * Chamada paralela dedicada ao AnimeThemes para as músicas com áudio.
 * Camada híbrida:
 *   1. Cache local (localStorage) para abertura instantânea em 0ms.
 *   2. Catálogo automático persistente no Cloud Firestore (/anime_metadata/{metaKey})
 *      para que nenhum dado suma ao trocar de celular ou limpar o navegador.
 *   3. Revalidação automática em segundo plano nas APIs após 12h ou se algo estiver incompleto,
 *      atualizando tanto o Firestore quanto o cache local.
 */

import type { Anime } from '../types';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { auth, db } from '../lib/firebase';
import { handleFirestoreError, OperationType } from '../lib/firestoreErrors';
import { getAggregatedStreamingLinks, getAggregatedCharacters } from './multiApiAggregatorService';
import {
  getAnimeRecommendations,
  type AnimeStreamingLink,
  type AnimeCharacterItem,
  type AnimeRecommendationItem,
} from './jikanService';
import { fetchAnimeThemesMedia, type AnimeThemeMedia } from './animeThemesService';
import { fetchFreshAnimeDetails, fetchOfficialAnimeTrailer } from './animeSyncService';
import { updateAnime, sanitizeForFirestore } from './animeService';
import { isDeveloperEmail } from './profileService';

export interface DynamicAnimeRichData {
  streamingLinks: AnimeStreamingLink[];
  characters: AnimeCharacterItem[];
  themes: AnimeThemeMedia[];
  recommendations?: AnimeRecommendationItem[];
  trailerUrl?: string | null;
  bannerUrl?: string | null;
  mal_id?: number | null;
  synopsis?: string | null;
  cachedAt?: number;
}

const METADATA_COLLECTION = 'anime_metadata';
const STORAGE_PREFIX = 'wanime_rich_meta_v2_';
const RICH_DATA_TTL = 7 * 24 * 60 * 60 * 1000; // 7 dias no cache local antes de expirar
export const STALE_REVALIDATE_TTL = 12 * 60 * 60 * 1000; // 12 horas para frescor (após 12h, revalida em segundo plano sem travar 0ms)

/**
 * Normaliza chave de identificação do anime para armazenamento local seguro
 */
export function getAnimeStorageKey(animeIdOrTitle: number | string): string {
  const clean = String(animeIdOrTitle).trim().toLowerCase().replace(/[^a-z0-9]/g, '_');
  return `${STORAGE_PREFIX}${clean}`;
}

/**
 * Gera chave determinística válida para documento no Firestore (/anime_metadata/{metaKey})
 */
export function getAnimeMetadataDocKey(malId?: number | null, title?: string | null): string | null {
  if (typeof malId === 'number' && Number.isFinite(malId) && malId > 0) {
    return `mal_${Math.trunc(malId)}`;
  }
  const cleanTitle = (title || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120);
  return cleanTitle ? `title_${cleanTitle}` : null;
}

/**
 * Verifica se os dados em cache são elegíveis para revalidação suave em segundo plano
 */
export function isAnimeRichDataStale(data: DynamicAnimeRichData | null): boolean {
  if (!data || !data.cachedAt) return true;
  return Date.now() - data.cachedAt > STALE_REVALIDATE_TTL;
}

function hasAnyRichContent(data: DynamicAnimeRichData | null | undefined): boolean {
  if (!data) return false;
  const hasCharacters = Array.isArray(data.characters) && data.characters.length > 0;
  const hasThemes = Array.isArray(data.themes) && data.themes.length > 0;
  const hasStreaming = Array.isArray(data.streamingLinks) && data.streamingLinks.length > 0;
  const hasRecs = Array.isArray(data.recommendations) && data.recommendations.length > 0;
  return hasCharacters || hasThemes || hasStreaming || hasRecs;
}

/**
 * Lê metadados ricos salvos no armazenamento persistente local com verificação de integridade real.
 * Se o cache estiver vazio (sem personagens, streamers ou músicas), invalida e retorna null.
 */
export function getPersistedAnimeRichData(anime: {
  mal_id?: number | null;
  id?: string;
  title: string;
  originalTitle?: string;
}): DynamicAnimeRichData | null {
  if (typeof window === 'undefined' || !anime) return null;

  try {
    let raw: string | null = null;
    let usedKey: string | null = null;

    if (anime.mal_id) {
      usedKey = getAnimeStorageKey(anime.mal_id);
      raw = localStorage.getItem(usedKey);
    }

    if (!raw && anime.originalTitle) {
      usedKey = getAnimeStorageKey(anime.originalTitle);
      raw = localStorage.getItem(usedKey);
    }

    if (!raw && anime.title) {
      usedKey = getAnimeStorageKey(anime.title);
      raw = localStorage.getItem(usedKey);
    }

    if (raw && usedKey) {
      const parsed: DynamicAnimeRichData = JSON.parse(raw);
      if (parsed) {
        if (!hasAnyRichContent(parsed)) {
          localStorage.removeItem(usedKey);
          return null;
        }

        const cachedTime = parsed.cachedAt || 0;
        const age = Date.now() - cachedTime;

        // Se o cache local tiver mais de 7 dias, expira para consultar nuvem/APIs
        if (age > RICH_DATA_TTL) {
          return null;
        }

        return parsed;
      }
    }
  } catch (err) {
    console.debug('Erro ao ler cache persistente do anime:', err);
  }

  return null;
}

/**
 * Salva os metadados ricos no armazenamento local persistente (acelerador de 0ms).
 * REGRA DE OURO: NUNCA salva no localStorage se não tiver conteúdo real.
 */
export function savePersistedAnimeRichData(
  anime: { mal_id?: number | null; id?: string; title: string; originalTitle?: string },
  data: DynamicAnimeRichData,
  overrideCachedAt?: number
): void {
  if (typeof window === 'undefined' || !anime || !data) return;
  if (!hasAnyRichContent(data)) return;

  const toSave: DynamicAnimeRichData = {
    ...data,
    cachedAt: overrideCachedAt ?? data.cachedAt ?? Date.now(),
  };

  try {
    const raw = JSON.stringify(toSave);
    if (anime.mal_id) {
      localStorage.setItem(getAnimeStorageKey(anime.mal_id), raw);
    }
    if (anime.originalTitle) {
      localStorage.setItem(getAnimeStorageKey(anime.originalTitle), raw);
    }
    if (anime.title) {
      localStorage.setItem(getAnimeStorageKey(anime.title), raw);
    }
  } catch (err) {
    console.debug('Erro ao persistir metadados do anime:', err);
  }
}

/**
 * Busca os metadados ricos persistidos no Cloud Firestore (/anime_metadata/{metaKey})
 */
export async function getCloudAnimeMetadata(anime: {
  mal_id?: number | null;
  title?: string;
  originalTitle?: string;
}): Promise<DynamicAnimeRichData | null> {
  if (!db || !anime) return null;

  const candidateKeys: string[] = [];
  const malKey = getAnimeMetadataDocKey(anime.mal_id, null);
  const origKey = getAnimeMetadataDocKey(null, anime.originalTitle);
  const titleKey = getAnimeMetadataDocKey(null, anime.title);

  if (malKey) candidateKeys.push(malKey);
  if (origKey && !candidateKeys.includes(origKey)) candidateKeys.push(origKey);
  if (titleKey && !candidateKeys.includes(titleKey)) candidateKeys.push(titleKey);

  for (const key of candidateKeys) {
    try {
      const snap = await getDoc(doc(db, METADATA_COLLECTION, key));
      if (!snap.exists()) continue;

      const d = snap.data();
      const updatedMs = d.updatedAt ? new Date(d.updatedAt).getTime() : 0;
      const rich: DynamicAnimeRichData = {
        characters: Array.isArray(d.characters) ? d.characters : [],
        themes: Array.isArray(d.themes) ? d.themes : [],
        streamingLinks: Array.isArray(d.streamingLinks) ? d.streamingLinks : [],
        recommendations: Array.isArray(d.recommendations) ? d.recommendations : [],
        bannerUrl: d.bannerUrl || null,
        trailerUrl: d.trailerUrl || null,
        mal_id: typeof d.mal_id === 'number' ? d.mal_id : null,
        synopsis: d.synopsis || null,
        cachedAt: updatedMs || Date.now(),
      };

      if (hasAnyRichContent(rich)) {
        return rich;
      }
    } catch (err: any) {
      const msg = err?.message || String(err);
      if (msg.toLowerCase().includes('permission') || err?.code === 'permission-denied') {
        try {
          handleFirestoreError(err, OperationType.GET, `${METADATA_COLLECTION}/${key}`);
        } catch {
          // Segue fallback silencioso para API se leitura falhar
        }
      }
    }
  }

  return null;
}

/**
 * Grava os metadados ricos vindos das APIs no Cloud Firestore (/anime_metadata/{metaKey})
 * respeitando limites de schema, tipos e tamanho para nunca falhar.
 */
export async function saveCloudAnimeMetadata(
  anime: { mal_id?: number | null; title?: string; originalTitle?: string },
  data: DynamicAnimeRichData
): Promise<void> {
  if (!db || !auth.currentUser || !hasAnyRichContent(data)) return;

  const effectiveMalId = data.mal_id || anime.mal_id || null;
  const effectiveTitle = (anime.originalTitle || anime.title || '').trim();
  const metaKey = getAnimeMetadataDocKey(effectiveMalId, effectiveTitle);
  if (!metaKey) return;

  const safePayload = sanitizeForFirestore({
    metaKey,
    mal_id: typeof effectiveMalId === 'number' && effectiveMalId > 0 ? Math.trunc(effectiveMalId) : null,
    titleKey: effectiveTitle ? effectiveTitle.slice(0, 280) : null,
    characters: Array.isArray(data.characters) ? data.characters.slice(0, 35) : [],
    themes: Array.isArray(data.themes) ? data.themes.slice(0, 50) : [],
    streamingLinks: Array.isArray(data.streamingLinks) ? data.streamingLinks.slice(0, 25) : [],
    recommendations: Array.isArray(data.recommendations) ? data.recommendations.slice(0, 20) : [],
    bannerUrl: data.bannerUrl ? String(data.bannerUrl).slice(0, 950) : null,
    trailerUrl: data.trailerUrl ? String(data.trailerUrl).slice(0, 950) : null,
    synopsis: data.synopsis ? String(data.synopsis).slice(0, 7500) : null,
    updatedAt: new Date().toISOString(),
  });

  try {
    await setDoc(doc(db, METADATA_COLLECTION, metaKey), safePayload, { merge: true });
  } catch (err: any) {
    const msg = err?.message || String(err);
    if (msg.toLowerCase().includes('permission') || err?.code === 'permission-denied') {
      try {
        handleFirestoreError(err, OperationType.WRITE, `${METADATA_COLLECTION}/${metaKey}`);
      } catch (formatted) {
        console.warn('Aviso ao salvar metadados na nuvem:', formatted);
      }
    } else {
      console.debug('Falha silenciosa ao gravar anime_metadata:', msg);
    }
  }
}

/**
 * Verifica se os metadados ricos estão incompletos ou precisam de busca na API.
 */
export function isAnimeRichDataIncomplete(data: DynamicAnimeRichData | null): boolean {
  if (!data) return true;
  const hasCharacters = Array.isArray(data.characters) && data.characters.length > 0;
  const hasThemes = Array.isArray(data.themes) && data.themes.length > 0;
  const hasPlayableThemes = hasThemes && data.themes.some((t) => Boolean(t.videoUrl || t.audioUrl || t.youtubeVideoId));
  const hasStreaming = Array.isArray(data.streamingLinks) && data.streamingLinks.length > 0;

  if (!hasCharacters && !hasThemes && !hasStreaming) {
    return true;
  }

  // Se não tem personagens ainda ou se as músicas vieram sem nenhum link reproduzível, marca como incompleto
  if (!hasCharacters) {
    return true;
  }
  if (hasThemes && !hasPlayableThemes) {
    return true;
  }

  if (data.cachedAt && Date.now() - data.cachedAt > RICH_DATA_TTL) {
    return true;
  }

  return false;
}

/**
 * 1. O "SUPER-PACOTE ÚNICO" VIA ANILIST GRAPHQL
 */
async function fetchConsolidatedAniListAnimeData(
  malId: number | null,
  title: string
): Promise<{
  characters: AnimeCharacterItem[];
  streamingLinks: AnimeStreamingLink[];
  trailerUrl: string | null;
  bannerUrl: string | null;
  mal_id: number | null;
} | null> {
  const query = `
    query ($idMal: Int, $search: String) {
      Media(idMal: $idMal, search: $search, type: ANIME) {
        id
        idMal
        bannerImage
        trailer { id site }
        studios(isMain: true) { nodes { name } }
        externalLinks { site url icon }
        characters(sort: [ROLE, ID], perPage: 25) {
          edges {
            role
            node {
              id
              name { full native }
              image { large }
            }
            voiceActors(language: JAPANESE) {
              id
              name { full }
              image { large }
            }
          }
        }
      }
    }
  `;

  const variables: Record<string, unknown> = {};
  if (malId && malId > 0) {
    variables.idMal = malId;
  } else if (title && title.trim()) {
    variables.search = title.trim();
  } else {
    return null;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 9000);

  try {
    const res = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!res.ok) {
      return null;
    }

    const json = await res.json();
    const media = json.data?.Media;
    if (!media) return null;

    const characters: AnimeCharacterItem[] = (media.characters?.edges || []).map((edge: any) => {
      const va = edge.voiceActors?.[0];
      return {
        id: edge.node?.id || Math.random(),
        name: edge.node?.name?.full || edge.node?.name?.native || 'Personagem',
        role: edge.role === 'MAIN' ? 'Principal' : 'Coadjuvante',
        imageUrl: edge.node?.image?.large || '',
        voiceActor: va
          ? {
              id: va.id || 0,
              name: va.name?.full || 'Dublador Oficial',
              language: 'Japonês',
              imageUrl: va.image?.large || undefined,
            }
          : undefined,
      };
    });

    const streamingLinks: AnimeStreamingLink[] = [];
    const validPlatforms = [
      { key: 'crunchyroll', name: 'Crunchyroll', icon: 'https://www.crunchyroll.com/favicon.ico' },
      { key: 'netflix', name: 'Netflix', icon: 'https://assets.nflxext.com/us/ffe/siteui/common/icons/nficon2016.ico' },
      { key: 'prime', name: 'Prime Video', icon: 'https://m.media-amazon.com/images/G/01/digital/video/web/favicon-32x32.png' },
      { key: 'amazon', name: 'Prime Video', icon: 'https://m.media-amazon.com/images/G/01/digital/video/web/favicon-32x32.png' },
      { key: 'disney', name: 'Disney+', icon: 'https://static-assets.bamgrid.com/product/disneyplus/favicons/favicon.ico' },
      { key: 'max', name: 'Max', icon: 'https://www.max.com/favicon.ico' },
      { key: 'hbo', name: 'Max', icon: 'https://www.max.com/favicon.ico' },
      { key: 'hidive', name: 'HIDIVE', icon: 'https://www.hidive.com/favicon.ico' },
      { key: 'bilibili', name: 'Bilibili', icon: 'https://www.bilibili.tv/favicon.ico' },
    ];

    const seenSites = new Set<string>();
    for (const link of media.externalLinks || []) {
      const siteLower = (link.site || '').toLowerCase();
      const urlLower = (link.url || '').toLowerCase();

      if (siteLower.includes('twitter') || siteLower.includes('youtube') || siteLower.includes('tiktok') || siteLower.includes('official site')) {
        continue;
      }

      for (const plat of validPlatforms) {
        if ((siteLower.includes(plat.key) || urlLower.includes(plat.key)) && !seenSites.has(plat.name)) {
          streamingLinks.push({
            name: plat.name,
            url: link.url,
          });
          seenSites.add(plat.name);
          break;
        }
      }
    }

    let trailerUrl: string | null = null;
    if (media.trailer?.id && media.trailer?.site === 'youtube') {
      trailerUrl = `https://www.youtube.com/watch?v=${media.trailer.id}`;
    }

    return {
      characters,
      streamingLinks,
      trailerUrl,
      bannerUrl: media.bannerImage || null,
      mal_id: media.idMal || null,
    };
  } catch {
    clearTimeout(timeoutId);
    return null;
  }
}

const pendingRevalidations = new Set<string>();
const inFlightFetches = new Map<string, Promise<DynamicAnimeRichData>>();
const cloudVerifiedKeys = new Set<string>();

function syncExistingLocalToCloudOnce(
  anime: { mal_id?: number | null; title: string; originalTitle?: string },
  localData: DynamicAnimeRichData
): void {
  if (!db || !auth.currentUser) return;
  const metaKey = getAnimeMetadataDocKey(localData.mal_id || anime.mal_id, anime.originalTitle || anime.title);
  if (!metaKey || cloudVerifiedKeys.has(metaKey)) return;
  cloudVerifiedKeys.add(metaKey);

  getDoc(doc(db, METADATA_COLLECTION, metaKey))
    .then((snap) => {
      if (!snap.exists()) {
        saveCloudAnimeMetadata(anime, localData).catch(() => {});
      }
    })
    .catch(() => {});
}

function triggerBackgroundRichDataRevalidation(anime: {
  mal_id?: number | null;
  id?: string;
  title: string;
  originalTitle?: string;
  trailerUrl?: string | null;
  bannerUrl?: string | null;
  userId?: string;
}): void {
  const key = String(anime.mal_id || anime.originalTitle || anime.title || '').trim().toLowerCase();
  if (!key || pendingRevalidations.has(key)) return;

  pendingRevalidations.add(key);

  setTimeout(async () => {
    try {
      await getOrFetchAnimeRichData(anime, true);
    } catch (e) {
      console.debug('Revalidação em segundo plano ignorada:', e);
    } finally {
      pendingRevalidations.delete(key);
    }
  }, 150);
}

/**
 * Obtém e persiste os metadados ricos de um anime:
 * 1. Cache local válido (<12h) -> entrega imediato em 0ms (e garante cópia no Firestore se ainda não existir).
 * 2. Firestore (/anime_metadata) -> se o usuário trocou de celular/limpou navegador, restaura instantaneamente da nuvem.
 * 3. APIs agregadas (AniList + AnimeThemes + Jikan) -> busca se novo/incompleto/desatualizado (>12h) e grava tanto no Firestore quanto no cache local.
 */
export async function getOrFetchAnimeRichData(
  anime: {
    mal_id?: number | null;
    id?: string;
    title: string;
    originalTitle?: string;
    trailerUrl?: string | null;
    bannerUrl?: string | null;
    userId?: string;
  },
  forceRefresh = false
): Promise<DynamicAnimeRichData> {
  const dedupeKey = String(anime.mal_id || anime.originalTitle || anime.title || '').trim().toLowerCase();
  if (!forceRefresh && dedupeKey && inFlightFetches.has(dedupeKey)) {
    return inFlightFetches.get(dedupeKey)!;
  }

  const run = async (): Promise<DynamicAnimeRichData> => {
    const existingLocal = getPersistedAnimeRichData(anime);

    // 1. Cache local completo e fresco -> 0ms (e garante espelhamento único na nuvem)
    if (!forceRefresh && existingLocal && !isAnimeRichDataIncomplete(existingLocal)) {
      syncExistingLocalToCloudOnce(anime, existingLocal);
      if (isAnimeRichDataStale(existingLocal)) {
        triggerBackgroundRichDataRevalidation(anime);
      }
      return existingLocal;
    }

    // 2. Consulta o Catálogo Automático no Firestore (protege troca de aparelho / limpeza de cache)
    let existingCloud: DynamicAnimeRichData | null = null;
    if (!forceRefresh) {
      existingCloud = await getCloudAnimeMetadata(anime);
      if (existingCloud) {
        // Hidrata o cache local para próximas aberturas em 0ms
        savePersistedAnimeRichData(anime, existingCloud, existingCloud.cachedAt || Date.now());

        if (!isAnimeRichDataIncomplete(existingCloud)) {
          if (isAnimeRichDataStale(existingCloud)) {
            triggerBackgroundRichDataRevalidation(anime);
          }
          return existingCloud;
        }
      }
    }

    const baseline = existingLocal || existingCloud || null;
    let malId = anime.mal_id || (baseline?.mal_id ?? 0);
    const searchTitle = (anime.originalTitle || anime.title || '').trim();
    let resolvedTrailerUrl: string | null = anime.trailerUrl || baseline?.trailerUrl || null;
    let resolvedBannerUrl: string | null = anime.bannerUrl || baseline?.bannerUrl || null;

    // 3. Busca nas APIs externas em paralelo
    const [aniListResult, themesMediaResult, recommendationsResult] = await Promise.allSettled([
      fetchConsolidatedAniListAnimeData(malId || null, searchTitle),
      searchTitle || malId ? fetchAnimeThemesMedia(searchTitle, malId || undefined) : Promise.resolve([]),
      malId || searchTitle ? getAnimeRecommendations(malId, searchTitle) : Promise.resolve([]),
    ]);

    let finalCharacters: AnimeCharacterItem[] = [];
    let finalStreaming: AnimeStreamingLink[] = [];

    const aniData = aniListResult.status === 'fulfilled' ? aniListResult.value : null;

    if (aniData) {
      if (aniData.characters.length > 0) finalCharacters = aniData.characters;
      if (aniData.streamingLinks.length > 0) finalStreaming = aniData.streamingLinks;
      if (!resolvedTrailerUrl && aniData.trailerUrl) resolvedTrailerUrl = aniData.trailerUrl;
      if (!resolvedBannerUrl && aniData.bannerUrl) resolvedBannerUrl = aniData.bannerUrl;
      if (!malId && aniData.mal_id) malId = aniData.mal_id;
    }

    const fetchedThemes = themesMediaResult.status === 'fulfilled' ? themesMediaResult.value : [];
    const fetchedRecs = recommendationsResult.status === 'fulfilled' ? recommendationsResult.value : [];
    let finalThemes = fetchedThemes;

    if (malId && (finalThemes.length === 0 || finalThemes.some((t) => !t.videoUrl && !t.youtubeVideoId))) {
      try {
        const enriched = await fetchAnimeThemesMedia(searchTitle, malId);
        if (enriched.length > 0) {
          finalThemes = enriched;
        }
      } catch {
        // silencioso
      }
    }

    // 4. Fallback em cascata apenas para o que faltar
    if (finalCharacters.length === 0 || finalStreaming.length === 0) {
      try {
        const fallbackTasks: Promise<any>[] = [];
        if (finalCharacters.length === 0 && (malId || searchTitle)) {
          fallbackTasks.push(getAggregatedCharacters(malId, searchTitle).catch(() => []));
        } else {
          fallbackTasks.push(Promise.resolve([]));
        }

        if (finalStreaming.length === 0 && (malId || searchTitle)) {
          fallbackTasks.push(getAggregatedStreamingLinks(malId, searchTitle).catch(() => []));
        } else {
          fallbackTasks.push(Promise.resolve([]));
        }

        const [fallbackChars, fallbackStreams] = await Promise.all(fallbackTasks);

        if (finalCharacters.length === 0 && Array.isArray(fallbackChars) && fallbackChars.length > 0) {
          finalCharacters = fallbackChars;
        }
        if (finalStreaming.length === 0 && Array.isArray(fallbackStreams) && fallbackStreams.length > 0) {
          finalStreaming = fallbackStreams.filter(
            (l) => !l.name.toLowerCase().includes('youtube') && !l.url.toLowerCase().includes('youtube')
          );
        }
      } catch (e) {
        console.debug('Fallback em cascata silencioso:', e);
      }
    }

    // 5. Auto-cura de trailer e banner
    if (!resolvedTrailerUrl && (malId || searchTitle)) {
      try {
        const foundTrailer = await fetchOfficialAnimeTrailer(searchTitle, malId || null);
        if (foundTrailer) resolvedTrailerUrl = foundTrailer;
      } catch {
        // silencioso
      }
    }

    if (!resolvedBannerUrl && (malId || searchTitle)) {
      try {
        const fresh = await fetchFreshAnimeDetails(searchTitle, malId || null);
        if (fresh) {
          if (!malId && fresh.mal_id) malId = fresh.mal_id;
          if (!resolvedTrailerUrl && fresh.trailerUrl) resolvedTrailerUrl = fresh.trailerUrl;
          if (fresh.bannerUrl) resolvedBannerUrl = fresh.bannerUrl;
        }
      } catch {
        // silencioso
      }
    }

    const richData: DynamicAnimeRichData = {
      streamingLinks: finalStreaming.length > 0 ? finalStreaming : baseline?.streamingLinks || [],
      characters: finalCharacters.length > 0 ? finalCharacters : baseline?.characters || [],
      themes: finalThemes.length > 0 ? finalThemes : baseline?.themes || [],
      recommendations: fetchedRecs.length > 0 ? fetchedRecs : baseline?.recommendations || [],
      trailerUrl: resolvedTrailerUrl,
      bannerUrl: resolvedBannerUrl,
      mal_id: malId || null,
      cachedAt: Date.now(),
    };

    // Salva tanto no cache local (acelerador) quanto no Cloud Firestore (persistência definitiva)
    const targetRef = {
      mal_id: malId || anime.mal_id,
      id: anime.id,
      title: anime.title,
      originalTitle: anime.originalTitle,
    };
    savePersistedAnimeRichData(targetRef, richData);
    saveCloudAnimeMetadata(targetRef, richData).catch(() => {});

    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('wanime_rich_data_updated', {
          detail: {
            mal_id: malId || anime.mal_id,
            title: anime.title,
            data: richData,
          },
        })
      );
    }

    // Sincroniza campos essenciais no card pessoal caso faltem
    if (anime.id) {
      const currentUid = auth.currentUser?.uid;
      const currentEmail = auth.currentUser?.email;
      const isOwner =
        !anime.userId ||
        (currentUid && anime.userId === currentUid) ||
        (currentEmail && isDeveloperEmail(currentEmail));

      if (isOwner) {
        const updates: Record<string, unknown> = {};
        if (!anime.mal_id && malId) updates.mal_id = malId;
        if (!anime.trailerUrl && resolvedTrailerUrl) updates.trailerUrl = resolvedTrailerUrl;
        if (!anime.bannerUrl && resolvedBannerUrl) updates.bannerUrl = resolvedBannerUrl;
        if (Object.keys(updates).length > 0) {
          updateAnime(anime.id, {
            ...updates,
            preserveUpdatedAt: true,
            isBackgroundSync: true,
          } as any).catch((err) => {
            console.debug('Atualização de metadados em segundo plano ignorada:', err);
          });
        }
      }
    }

    return richData;
  };

  const promise = run().finally(() => {
    if (dedupeKey) inFlightFetches.delete(dedupeKey);
  });

  if (dedupeKey) {
    inFlightFetches.set(dedupeKey, promise);
  }

  return promise;
}

let isPrefetching = false;

/**
 * Pré-carregador silencioso em segundo plano para a coleção do usuário:
 * restaura primeiro da nuvem e busca nas APIs apenas o que ainda não estiver completo no Firestore/cache.
 */
export async function prefetchUserCollectionMetadata(animes: Anime[]): Promise<void> {
  if (isPrefetching || !animes || animes.length === 0) return;
  isPrefetching = true;

  try {
    const missingMetadataList = animes.filter((a) => {
      const hasCached = getPersistedAnimeRichData(a);
      return !hasCached;
    });

    if (missingMetadataList.length === 0) {
      return;
    }

    const queue = missingMetadataList.slice(0, 25);

    for (const anime of queue) {
      try {
        await getOrFetchAnimeRichData(anime, false);
      } catch (err) {
        console.debug('Prefetch silencioso individual falhou:', err);
      }

      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  } finally {
    isPrefetching = false;
  }
}
