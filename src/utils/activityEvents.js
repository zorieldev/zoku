import { getFolderKind } from "./folderIdentity";
import i18n from "../i18n";
/**
* Motor de detección de novedades y eventos de biblioteca.
* Compara instantáneas previas y frescas de animes (sin llamadas de API extra)
* y genera InboxItems con IDs deterministas para evitar duplicados.
*/

import { getAnimeTotalEpisodes } from './airingStatus';
import { normalizeFolderIdentity, normalizeLibraryRoot } from './folderIdentity';

const RELEVANT_RELATION_TYPES = new Set([
  'SEQUEL',
  'PREQUEL',
  'SIDE_STORY',
  'SPIN_OFF',
  'ALTERNATIVE',
]);

const DELAY_MIN_SHIFT_MS = 6 * 60 * 60 * 1000; // 6 horas para evitar falsos positivos por ajustes menores de horario
const LIBRARY_EVENT_TYPES = new Set([
  'unlinked_media',
  'missing_linked_folder',
  'library_unavailable',
]);
const RETIRED_PENDING_TYPES = new Set(['review_session', 'rating_session', 'series_review']);

function getLocalDateKey(ms) {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '';
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function formatDelayShiftDuration(shiftMs) {
  const safeMs = Number(shiftMs);
  if (!Number.isFinite(safeMs) || safeMs <= 0) return '';
  const totalMinutes = Math.max(1, Math.round(safeMs / 60000));
  if (totalMinutes < 60) return i18n.t('pages.notifications.duration.minutes', { count: totalMinutes });
  const totalHours = Math.round(safeMs / 3600000);
  if (totalHours < 24) return i18n.t('pages.notifications.duration.hours', { count: totalHours });
  const totalDays = Math.round(safeMs / (24 * 3600000));
  if (totalDays % 7 === 0) {
    const weeks = totalDays / 7;
    return i18n.t('pages.notifications.duration.week', { count: weeks });
  }
  return i18n.t('pages.notifications.duration.day', { count: totalDays });
}

function formatDelayedAirDate(targetMs, nowMs = Date.now()) {
  const target = new Date(targetMs);
  if (!Number.isFinite(target.getTime())) return i18n.t('pages.notifications.events.confirmedDateFallback');
  const now = new Date(nowMs);
  const sameYear = Number.isFinite(now.getTime()) && target.getFullYear() === now.getFullYear();

  try {
    const parts = new Intl.DateTimeFormat(i18n.language || 'es', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      ...(sameYear ? {} : { year: 'numeric' }),
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(target);

    const getPart = (type) =>
      parts.find((p) => p.type === type)?.value?.replace(/\.$/, '').trim() || '';
    const rawWeekday = getPart('weekday');
    const weekday = rawWeekday
      ? rawWeekday.charAt(0).toUpperCase() + rawWeekday.slice(1).toLowerCase()
      : '';
    const day = getPart('day');
    const month = getPart('month').toLowerCase();
    const year = sameYear ? '' : ` ${getPart('year')}`;
    const hour = getPart('hour').padStart(2, '0');
    const minute = getPart('minute').padStart(2, '0');

    return `${weekday} ${day} ${month}${year}, ${hour}:${minute}`.trim();
  } catch {
    return getLocalDateKey(targetMs);
  }
}

export function formatDelayedEpisodeMessage({
  episode,
  previousAiringAt,
  newAiringAt,
  nowMs = Date.now(),
}) {
  const epNum = Number(episode);
  const prevMs = Number(previousAiringAt) * 1000;
  const freshMs = Number(newAiringAt) * 1000;
  const shiftLabel =
    Number.isFinite(prevMs) && Number.isFinite(freshMs) && freshMs > prevMs
      ? formatDelayShiftDuration(freshMs - prevMs)
      : '';
  const dateLabel = formatDelayedAirDate(freshMs, nowMs);
  return shiftLabel
    ? i18n.t('pages.notifications.events.delayedWithShift', { ep: epNum, shift: shiftLabel, date: dateLabel })
    : i18n.t('pages.notifications.events.delayedNoShift', { ep: epNum, date: dateLabel });
}

function isRetiredPendingRatingItem(item) {
  if (!item || typeof item !== 'object') return false;
  return item.status === 'pending' || RETIRED_PENDING_TYPES.has(item.type);
}

function getRelationId(rel) {
  if (!rel) return null;
  const rawId = rel.mal_id ?? rel.malId ?? rel.anilistId ?? rel.id;
  const num = Number(rawId);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function getCoverImage(anime) {
  return (
    anime?.coverImage ||
    anime?.images?.jpg?.large_image_url ||
    anime?.images?.jpg?.small_image_url ||
    ''
  );
}

/**
 * Detecta eventos comparando el estado almacenado localmente con los metadatos frescos de AniList.
 *
 * @param {Object} prevAnime - Estado actual almacenado en myAnimes
 * @param {Object} freshAnime - Metadatos frescos devueltos por getAnimeDetailsBatch
 * @param {Object} options
 * @param {Set<string>} [options.existingEventIds] - Set de IDs de eventos que ya existen en inboxItems
 * @param {string} [options.nowIso] - Timestamp ISO actual
 * @returns {Array<Object>} Lista de nuevos InboxItems informativos detectados
 */
export function detectAnimeMetadataEvents(
  prevAnime,
  freshAnime,
  { existingEventIds = new Set(), nowIso = new Date().toISOString(), allMyAnimes = {} } = {},
) {
  if (!prevAnime || !freshAnime) return [];

  // Guardia Anti-Spam: Solo generar novedades si el anime ya tenía una sincronización previa.
  // Evita ráfagas de 50 eventos al importar o añadir series por primera vez.
  if (!prevAnime.lastMetadataFetch) return [];

  const userStatus = String(prevAnime.userStatus || 'WATCHING').toUpperCase();
  if (userStatus === 'DROPPED') return [];

  const animeId = String(
    prevAnime.malId ?? prevAnime.mal_id ?? freshAnime.malId ?? freshAnime.mal_id ?? '',
  );
  if (!animeId) return [];

  const animeTitle = freshAnime.title || prevAnime.title || 'Serie';
  const coverImage = getCoverImage(freshAnime) || getCoverImage(prevAnime);
  const events = [];

  // 1. Confirmación de episodios totales (De desconocido o 0 a un número fijo)
  const prevEpisodes = getAnimeTotalEpisodes(prevAnime);
  const freshEpisodes = getAnimeTotalEpisodes(freshAnime);

  if (prevEpisodes <= 0 && freshEpisodes > 0) {
    const eventId = `news_episodes_${animeId}_${freshEpisodes}`;
    if (!existingEventIds.has(eventId)) {
      events.push({
        id: eventId,
        status: 'info',
        type: 'episodes_confirmed',
        animeId,
        title: animeTitle,
        message: i18n.t('pages.notifications.events.episodesConfirmed', { count: freshEpisodes }),
        meta: { episodes: freshEpisodes },
        coverImage,
        createdAt: nowIso,
        readAt: null,
      });
    }
  }

  // 2. Nuevas relaciones / secuelas anunciadas
  // Solo relevante para animes activos o completados (DROPPED ya se excluyó al inicio).
  // Si relationsBaseline es false (creada offline o sin relaciones), este sync establece el baseline sin emitir secuelas pasadas.
  const prevRelationsKnown = Array.isArray(prevAnime.relations);

  if (prevRelationsKnown && prevAnime.relationsBaseline !== false) {
    const prevRelationIds = new Set(prevAnime.relations.map(getRelationId).filter(Boolean));

    const freshRelations = Array.isArray(freshAnime.relations) ? freshAnime.relations : [];
    for (const rel of freshRelations) {
      const relId = getRelationId(rel);
      const relType = String(rel.relationType || '').toUpperCase();

      if (!relId || !RELEVANT_RELATION_TYPES.has(relType)) continue;

      if (prevRelationIds.has(relId)) continue;

      if (allMyAnimes && (allMyAnimes[String(relId)] || allMyAnimes[Number(relId)])) continue;

      const eventId = `news_relation_${animeId}_${relId}_${relType}`;
      if (!existingEventIds.has(eventId)) {
        const relationLabel = i18n.t(`pages.notifications.relationLabels.${relType}`, {
          defaultValue: i18n.t('pages.notifications.relationLabels.DEFAULT'),
        });
        const rawRelTitle = rel.title || i18n.t('common.untitled');
        const relTitle =
          rawRelTitle.replace(/^["'“”«»\s]+|["'“”».\s]+$/g, '').trim() || i18n.t('common.untitled');
        const relCover = rel.coverImage || coverImage;

        events.push({
          id: eventId,
          status: 'info',
          type: 'new_relation',
          animeId,
          relatedAnimeId: String(relId),
          title: relTitle,
          message: i18n.t('pages.notifications.relationAddedMessage', { type: relationLabel }),
          coverImage: relCover,
          meta: {
            relationType: relType,
            relatedTitle: relTitle,
            parentTitle: animeTitle,
            parentAnimeId: animeId,
          },
          createdAt: nowIso,
          readAt: null,
        });
      }
    }
  }

  // 3. Inicio de emisión ("Próximamente" -> "En emisión")
  const prevStatus = String(prevAnime.status || '').toLowerCase();
  const freshStatus = String(freshAnime.status || '').toLowerCase();
  const wasUpcoming = prevStatus === 'proximamente' || prevStatus === 'not_yet_released';
  const isNowReleasing = freshStatus === 'en emision' || freshStatus === 'releasing';

  if (wasUpcoming && isNowReleasing) {
    const eventId = `news_airing_${animeId}_releasing`;
    if (!existingEventIds.has(eventId)) {
      events.push({
        id: eventId,
        status: 'info',
        type: 'airing_started',
        animeId,
        title: animeTitle,
        message: i18n.t('pages.notifications.events.airingStarted'),
        coverImage,
        createdAt: nowIso,
        readAt: null,
      });
    }
  }

  // 4. Fecha de estreno fijada (Pasó de N/A o solo año a fecha completa con día/mes)
  const prevAired = prevAnime.airedDate || prevAnime.startDate;
  const freshAired = freshAnime.airedDate;
  const hadNoExactDate =
    !prevAired || prevAired === 'N/A' || !/\d{1,2}\/\d{1,2}\/\d{4}/.test(String(prevAired));
  const hasExactDate = Boolean(
    freshAired && freshAired !== 'N/A' && /\d{1,2}\/\d{1,2}\/\d{4}/.test(String(freshAired)),
  );

  if (
    hadNoExactDate &&
    hasExactDate &&
    isNowReleasing === false &&
    freshStatus !== 'finalizado' &&
    freshStatus !== 'finished'
  ) {
    const eventId = `news_airdate_${animeId}_${freshAired.replace(/[^\w]/g, '_')}`;
    if (!existingEventIds.has(eventId)) {
      events.push({
        id: eventId,
        status: 'info',
        type: 'air_date_confirmed',
        animeId,
        title: animeTitle,
        message: i18n.t('pages.notifications.events.airDateConfirmed', { date: freshAired }),
        meta: { airedDate: freshAired },
        coverImage,
        createdAt: nowIso,
        readAt: null,
      });
    }
  }

  // 5. Episodio atrasado (mismo número de episodio reprogramado a una fecha posterior real)
  if (userStatus !== 'COMPLETED') {
    const prevNext = prevAnime.nextAiringEpisode;
    const freshNext = freshAnime.nextAiringEpisode;
    const prevEp = Number(prevNext?.episode);
    const freshEp = Number(freshNext?.episode);
    const prevAiringAtSec = Number(prevNext?.airingAt);
    const freshAiringAtSec = Number(freshNext?.airingAt);

    if (
      Number.isFinite(prevEp) &&
      prevEp > 0 &&
      prevEp === freshEp &&
      Number.isFinite(prevAiringAtSec) &&
      prevAiringAtSec > 0 &&
      Number.isFinite(freshAiringAtSec) &&
      freshAiringAtSec > prevAiringAtSec
    ) {
      const prevMs = prevAiringAtSec * 1000;
      const freshMs = freshAiringAtSec * 1000;
      const shiftMs = freshMs - prevMs;
      const prevDateKey = getLocalDateKey(prevMs);
      const newDateKey = getLocalDateKey(freshMs);
      const shiftedEnough = shiftMs >= DELAY_MIN_SHIFT_MS || (Boolean(prevDateKey) && prevDateKey !== newDateKey);

      if (shiftedEnough && newDateKey) {
        const eventId = `news_delayed_${animeId}_ep${freshEp}_${newDateKey}`;
        if (!existingEventIds.has(eventId)) {
          const parsedNowMs = Date.parse(nowIso);
          const refNowMs = Number.isFinite(parsedNowMs) ? parsedNowMs : Date.now();
          const message = formatDelayedEpisodeMessage({
            episode: freshEp,
            previousAiringAt: prevAiringAtSec,
            newAiringAt: freshAiringAtSec,
            nowMs: refNowMs,
          });

          events.push({
            id: eventId,
            status: 'info',
            type: 'episode_delayed',
            animeId,
            title: animeTitle,
            message,
            coverImage,
            meta: {
              episode: freshEp,
              previousAiringAt: prevAiringAtSec,
              newAiringAt: freshAiringAtSec,
              previousDateKey: prevDateKey,
              newDateKey,
            },
            createdAt: nowIso,
            readAt: null,
          });
        }
      }
    }
  }

  return events;
}

/**
 * Construye una notificación determinista y consistente cuando una serie se auto-completa.
 */
export function createAutoCompletedEvent({
  animeId,
  title,
  totalEpisodes = 0,
  coverImage = '',
  nowIso = new Date().toISOString(),
}) {
  const normalizedId = String(animeId || '');
  const cleanTitle = String(title || i18n.t('common.seriesFallback')).trim() || i18n.t('common.seriesFallback');
  const count = Number(totalEpisodes);
  const message =
    Number.isFinite(count) && count > 0
      ? i18n.t('pages.notifications.events.autoCompletedWithCount', { count })
      : i18n.t('pages.notifications.events.autoCompleted');

  return {
    id: `news_auto_completed_${normalizedId}`,
    status: 'info',
    type: 'auto_completed',
    animeId: normalizedId,
    title: cleanTitle,
    message,
    meta: Number.isFinite(count) && count > 0 ? { totalEpisodes: count } : undefined,
    coverImage: coverImage || '',
    createdAt: nowIso,
    readAt: null,
  };
}

/**
 * Genera un ID canónico y determinista para una carpeta desvinculada.
 * La identidad depende exclusivamente de la carpeta, NUNCA del conteo de archivos.
 *
 * @param {string} folderKey
 * @returns {string}
 */
export function getUnlinkedFolderEventId(folderKey) {
  if (/^(root|directory):/.test(String(folderKey))) return `news_unlinked_${encodeURIComponent(folderKey)}`;
  const sanitized = String(folderKey || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/[^\w-]/g, '_')
    .slice(0, 60);
  return `news_unlinked_${sanitized}`;
}

/**
 * Determina si una carpeta de disco carece de vinculación legítima con algún anime de la biblioteca.
 *
 * @param {Object} folder
 * @param {string} folderKey
 * @param {Object} [myAnimes={}]
 * @returns {boolean}
 */
export function isFolderUnlinked(folder, folderKey, myAnimes = {}) {
  if (!folder || typeof folder !== 'object') return false;
  if (folder.linkConflict) return true;

  if (folder.resolvedMalId || folder.malId || folder.isUnlinked === false) {
    return false;
  }

  const normalizedKey = String(folderKey || '').trim().toLowerCase();
  const folderName = String(folder.folderName || folderKey || '').trim().toLowerCase();

  const isClaimedByAnime = Object.values(myAnimes || {}).some((anime) => {
    if (!anime?.folderName || anime.autoLinkDisabled) return false;
    if (folder.groupId && (!anime.linkedFolderKind || anime.linkedFolderKind !== getFolderKind(folder))) return false;
    const animeFolder = String(anime.folderName).trim().toLowerCase();
    return animeFolder === normalizedKey || animeFolder === folderName;
  });

  if (isClaimedByAnime) {
    return false;
  }

  return Boolean(
    folder.isUnlinked || (!folder.resolvedMalId && !folder.malId && !folder.suggestedMalId),
  );
}

/**
 * Comprueba si un ítem de inbox corresponde a un evento unlinked_media de una carpeta concreta
 * (soporta tanto el formato canónico nuevo como los formatos legacy con sufijo numérico).
 */
function matchesFolderEvent(item, folderKey, canonicalId) {
  if (!item || item.type !== 'unlinked_media') return false;
  if (item.id === canonicalId) return true;
  if (item.meta?.folderKey && item.meta.folderKey === folderKey) return true;

  const sanitized = String(folderKey || '')
    .trim()
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/[^\w-]/g, '_')
    .slice(0, 40);

  if (
    item.id &&
    (item.id.startsWith(`news_unlinked_${sanitized}_`) ||
      item.id === `news_unlinked_${sanitized}`)
  ) {
    return true;
  }

  const normalizedTitle = String(item.title || '').trim().toLowerCase();
  const normalizedKey = String(folderKey || '').trim().toLowerCase();
  if (normalizedTitle && normalizedTitle === normalizedKey) {
    return true;
  }

  return false;
}

/**
 * Reconcilia de forma declarativa e idempotente el estado de notificaciones de biblioteca
 * contra el estado real de disco (localFiles) y las series existentes (myAnimes).
 *
 * Principios:
 * 1. Identidad estable: 1 única notificación por carpeta, sin mutar el ID por conteo.
 * 2. In-place updates: Si el número de archivos cambia, se actualiza el mensaje y meta sin resetear readAt ni createdAt.
 * 3. Auto-evicción: Si la carpeta ya fue vinculada a un anime, eliminada del disco o sus archivos cayeron bajo el umbral, se purga automáticamente.
 * 4. Colapso de duplicados: Si existían múltiples eventos para la misma carpeta (p. ej. legacy con conteos decrecientes), se colapsan a 1 solo.
 *
 * @param {Array<Object>} currentInbox
 * @param {Object} localFiles
 * @param {Object} [myAnimes={}]
 * @param {Object} [options={}]
 * @returns {Array<Object>} Inbox reconciliado y libre de duplicados/zombies
 */
export function reconcileUnlinkedLibraryEvents(
  currentInbox = [],
  localFiles = {},
  myAnimes = {},
  { minFileThreshold = 3, nowIso = new Date().toISOString(), dismissedFolders = {} } = {},
) {
  const safeInbox = Array.isArray(currentInbox) ? currentInbox : [];
  const safeLocalFiles = localFiles && typeof localFiles === 'object' ? localFiles : {};
  const safeMyAnimes = myAnimes && typeof myAnimes === 'object' ? myAnimes : {};

  const currentUnlinkedFolders = new Map();

  for (const [folderKey, folder] of Object.entries(safeLocalFiles)) {
    if (!isFolderUnlinked(folder, folderKey, safeMyAnimes)) continue;

    // Si tiene descargas activas o archivos temporales, no alertar todavía
    const hasTemp = Boolean(folder?.files?.some((f) => f.isDownloading));
    if (hasTemp) continue;

    const files = Array.isArray(folder?.files) ? folder.files : [];
    if (files.length >= minFileThreshold) {
      currentUnlinkedFolders.set(folderKey, {
        folder,
        filesCount: files.length,
        folderName: folder.folderName || folderKey,
        canonicalId: getUnlinkedFolderEventId(folderKey),
      });
    }
  }

  const nameCounts = new Map();
  for (const data of currentUnlinkedFolders.values()) {
    const name = normalizeFolderIdentity(data.folderName);
    nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
  }

  const updatedInbox = [];
  const processedFolderKeys = new Set();
  const seenCanonicalIds = new Set();

  for (const item of safeInbox) {
    if (item?.type !== 'unlinked_media') {
      updatedInbox.push(item);
      continue;
    }

    let matchedFolderKey = null;
    let folderData = null;

    for (const [fKey, data] of currentUnlinkedFolders.entries()) {
      const sameNameCount = nameCounts.get(normalizeFolderIdentity(data.folderName));
      const legacyMatch = sameNameCount === 1 && !/^(root|directory):/.test(item.meta?.folderKey || '') && matchesFolderEvent(item, data.folderName, getUnlinkedFolderEventId(data.folderName));
      if (matchesFolderEvent(item, fKey, data.canonicalId) || legacyMatch) {
        matchedFolderKey = fKey;
        folderData = data;
        break;
      }
    }

    // Si la carpeta ya NO está desvinculada (fue vinculada, borrada, o < 3 archivos):
    // Se purga automáticamente este evento (Auto-evicción).
    if (!matchedFolderKey || !folderData) {
      continue;
    }

    // Si ya procesamos un evento para esta carpeta (caso de duplicados acumulados):
    // Se descarta el duplicado (Colapso de duplicados).
    if (processedFolderKeys.has(matchedFolderKey) || seenCanonicalIds.has(folderData.canonicalId)) {
      continue;
    }

    processedFolderKeys.add(matchedFolderKey);
    seenCanonicalIds.add(folderData.canonicalId);

    // In-place update: actualizar conteo, mensaje y asegurar ID canónico
    const message = i18n.t('pages.notifications.events.unlinkedMedia', { count: folderData.filesCount });
    const needsUpdate =
      item.id !== folderData.canonicalId ||
      item.meta?.fileCount !== folderData.filesCount ||
      item.message !== message ||
      item.title !== folderData.folderName;

    if (needsUpdate) {
      updatedInbox.push({
        ...item,
        id: folderData.canonicalId,
        title: folderData.folderName,
        message,
        meta: {
          ...(item.meta || {}),
          folderKey: matchedFolderKey,
          fileCount: folderData.filesCount,
        },
      });
    } else {
      updatedInbox.push(item);
    }
  }

  const newEvents = [];
  for (const [folderKey, data] of currentUnlinkedFolders.entries()) {
    if (processedFolderKeys.has(folderKey) || seenCanonicalIds.has(data.canonicalId)) {
      continue;
    }

    // Si el usuario ya descartó esta carpeta con esta misma o mayor cantidad de archivos, no resucitar
    const sameNameCount = nameCounts.get(normalizeFolderIdentity(data.folderName));
    const dismissedCount = dismissedFolders?.[folderKey] ?? (sameNameCount === 1 ? dismissedFolders?.[data.folderName] : undefined);
    if (Number.isFinite(dismissedCount) && data.filesCount <= dismissedCount) {
      continue;
    }

    newEvents.push({
      id: data.canonicalId,
      status: 'info',
      type: 'unlinked_media',
      title: data.folderName,
      message: i18n.t('pages.notifications.events.unlinkedMedia', { count: data.filesCount }),
      meta: {
        folderKey,
        fileCount: data.filesCount,
      },
      createdAt: nowIso,
      readAt: null,
    });
  }

  return [...newEvents, ...updatedInbox];
}

/**
 * Detecta carpetas locales de biblioteca con episodios/archivos sin vincular usando ID canónico estable.
 *
 * @param {Object} localFiles - Estructura localFiles devuelta por scanLibrary
 * @param {Set<string>} existingEventIds - Set de IDs de eventos existentes
 * @param {number} [minFileThreshold=3] - Cantidad mínima de archivos para evitar avisos por un solo archivo aislado
 * @param {string} [nowIso]
 * @returns {Array<Object>} Lista de InboxItems informativos para Library
 */
export function detectUnlinkedLibraryEvents(
  localFiles,
  existingEventIds = new Set(),
  minFileThreshold = 3,
  nowIso = new Date().toISOString(),
) {
  if (!localFiles || typeof localFiles !== 'object') return [];

  const events = [];

  for (const [folderKey, folder] of Object.entries(localFiles)) {
    const isUnlinked = Boolean(
      folder?.isUnlinked || (!folder?.resolvedMalId && !folder?.malId && !folder?.suggestedMalId),
    );

    if (!isUnlinked) continue;

    const files = Array.isArray(folder?.files) ? folder.files : [];
    if (files.length >= minFileThreshold) {
      const eventId = getUnlinkedFolderEventId(folderKey);

      const isAlreadyExisting =
        existingEventIds.has(eventId) ||
        existingEventIds.has(`${eventId}_${files.length}`) ||
        Array.from(existingEventIds).some(
          (id) => typeof id === 'string' && (id === eventId || id.startsWith(`${eventId}_`)),
        );

      if (!isAlreadyExisting) {
        const folderName = folder.folderName || folderKey;
        events.push({
          id: eventId,
          status: 'info',
          type: 'unlinked_media',
          title: folderName,
          message: i18n.t('pages.notifications.events.unlinkedMedia', { count: files.length }),
          meta: {
            folderKey,
            fileCount: files.length,
          },
          createdAt: nowIso,
          readAt: null,
        });
      }
    }
  }

  return events;
}

export const isLibraryIncident = (item) => item?.type === 'missing_linked_folder' || item?.type === 'library_unavailable';

export function isVisibleInboxItem(item, root) {
  return !isLibraryIncident(item) || (!item.dismissedAt && item.meta?.rootKey === normalizeLibraryRoot(root));
}

export function dedupeLibraryIncidents(items = []) {
  const result = [];
  const positions = new Map();
  for (const item of items) {
    if (!isLibraryIncident(item) || !item.meta?.incidentKey) { result.push(item); continue; }
    const key = item.meta.incidentKey;
    if (!positions.has(key)) { positions.set(key, result.length); result.push(item); continue; }
    const index = positions.get(key);
    const previous = result[index];
    const itemTime = Date.parse(item.createdAt || '') || Number.POSITIVE_INFINITY;
    const previousTime = Date.parse(previous.createdAt || '') || Number.POSITIVE_INFINITY;
    const earliest = itemTime < previousTime || (itemTime === previousTime && String(item.id) < String(previous.id)) ? item : previous;
    result[index] = { ...earliest, readAt: previous.readAt || item.readAt || null, dismissedAt: previous.dismissedAt || item.dismissedAt || null };
  }
  return result;
}

export function removeInvalidLibraryIncidents(items, myAnimes = {}) {
  return (items || []).filter((item) => {
    if (item?.type !== 'missing_linked_folder') return true;
    const anime = myAnimes?.[item.animeId];
    return Boolean(anime && !anime.autoLinkDisabled && normalizeFolderIdentity(anime.folderName) &&
      normalizeFolderIdentity(anime.folderName) === item.meta?.folderKey &&
      (!item.meta?.linkedFolderKind || item.meta.linkedFolderKind === anime.linkedFolderKind));
  });
}

export function reconcileLibraryIncidents(items, root, myAnimes, localFiles, { available, nowIso = new Date().toISOString() } = {}) {
  const rootKey = normalizeLibraryRoot(root);
  if (!rootKey) return items || [];
  let next = dedupeLibraryIncidents(removeInvalidLibraryIncidents(items || [], myAnimes));
  const desired = new Map();
  const add = (type, animeId = null, folderName = null, title = null, linkedFolderKind = null) => {
    const folderKey = normalizeFolderIdentity(folderName);
    const identity = [rootKey, type, animeId == null ? null : String(animeId), folderKey || null];
    if (linkedFolderKind) identity.push(linkedFolderKind);
    const incidentKey = JSON.stringify(identity);
    desired.set(incidentKey, { type, animeId, folderName, folderKey, title, linkedFolderKind, incidentKey });
  };
  if (available) {
    for (const [id, anime] of Object.entries(myAnimes || {})) {
      const folderKey = normalizeFolderIdentity(anime?.folderName);
      if (!folderKey || anime.autoLinkDisabled) continue;
      const missing = Object.values(localFiles || {}).some((folder) => folder?.isMissing &&
        String(folder.malId ?? folder.resolvedMalId ?? '') === String(id) && normalizeFolderIdentity(folder.folderName) === folderKey && (!anime.linkedFolderKind || getFolderKind(folder) === anime.linkedFolderKind));
      if (missing) add('missing_linked_folder', id, anime.folderName, anime.title || i18n.t('common.seriesFallback'), anime.linkedFolderKind || null);
    }
    next = next.map(item => {
      if (item.type !== 'missing_linked_folder' || item.meta?.rootKey !== rootKey || item.meta?.linkedFolderKind) return item;
      const matches = [...desired.values()].filter(record => record.type === item.type && String(record.animeId) === String(item.animeId) && record.folderKey === item.meta?.folderKey);
      const folders = Object.values(localFiles || {}).filter(folder => normalizeFolderIdentity(folder.folderName) === item.meta?.folderKey);
      if (matches.length !== 1 || folders.length !== 1 || !matches[0].linkedFolderKind) return item;
      return { ...item, meta: { ...item.meta, incidentKey: matches[0].incidentKey, linkedFolderKind: matches[0].linkedFolderKind } };
    });
    next = next.filter((item) => !isLibraryIncident(item) || item.meta?.rootKey !== rootKey || desired.has(item.meta?.incidentKey));
  } else {
    add('library_unavailable');
  }
  const existing = new Set(next.filter(isLibraryIncident).map((item) => item.meta?.incidentKey));
  for (const record of desired.values()) {
    if (existing.has(record.incidentKey)) continue;
    const uuid = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    next.push({
      id: `library_${uuid}`, type: record.type, status: 'info', animeId: record.animeId,
      title: record.type === 'library_unavailable' ? i18n.t('pages.notifications.events.libraryUnavailableTitle') : record.title,
      message: record.type === 'library_unavailable'
        ? i18n.t('pages.notifications.events.libraryUnavailableMessage')
        : i18n.t('pages.notifications.events.missingLinkedFolderMessage', { folder: record.folderName }),
      createdAt: nowIso, readAt: null, dismissedAt: null,
      meta: { incidentKey: record.incidentKey, rootKey, root, folderKey: record.folderKey, linkedFolderKind: record.linkedFolderKind, folderName: record.folderName },
    });
  }
  return next;
}

/**
 * Sanea el array de inboxItems eliminando duplicados legacy y notificaciones zombie
 * de carpetas que ya no existen o ya están vinculadas.
 *
 * @param {Array<Object>} inboxItems
 * @param {Object} context
 * @param {Object} [context.localFiles]
 * @param {Object} [context.myAnimes]
 * @returns {Array<Object>}
 */
export function sanitizeInboxItems(inboxItems, { localFiles = {}, myAnimes = {} } = {}) {
  if (!Array.isArray(inboxItems)) return [];
  inboxItems = dedupeLibraryIncidents(inboxItems.filter((item) => !isRetiredPendingRatingItem(item)));

  // Si localFiles no está cargado todavía, deduplicar unlinked_media por carpeta para limpiar duplicados inmediatos
  if (!localFiles || Object.keys(localFiles).length === 0) {
    const seen = new Set();
    return inboxItems.filter((item) => {
      if (item?.type !== 'unlinked_media') return true;

      const folderKey = item?.meta?.folderKey || item?.title || item?.id;
      const canonical = getUnlinkedFolderEventId(folderKey);

      if (seen.has(canonical)) {
        return false;
      }
      seen.add(canonical);
      return true;
    });
  }

  return reconcileUnlinkedLibraryEvents(inboxItems, localFiles, myAnimes);
}

/**
 * Fusiona eventos recién detectados en el inbox de forma idempotente:
 * - Evita duplicados por ID.
 * - Reemplaza avisos previos de retraso (episode_delayed) del mismo anime y episodio cuando
 *   llega una nueva reprogramación posterior.
 * - Aplica limpieza de expiración (TTL).
 */
export function mergeDetectedInboxEvents(currentInbox, newEvents = [], { nowMs = Date.now() } = {}) {
  const safeCurrent = Array.isArray(currentInbox) ? currentInbox : [];
  const safeNew = Array.isArray(newEvents) ? newEvents : [];
  if (safeNew.length === 0) {
    return cleanupExpiredEvents(safeCurrent, { nowMs });
  }

  const existingIds = new Set(safeCurrent.map((item) => item?.id).filter(Boolean));
  const acceptedNew = [];
  const seenNewIds = new Set();
  const supersededDelayKeys = new Set();

  for (const event of safeNew) {
    if (!event?.id || existingIds.has(event.id) || seenNewIds.has(event.id)) continue;
    seenNewIds.add(event.id);
    acceptedNew.push(event);
    if (event.type === 'episode_delayed' && event.animeId && Number.isFinite(Number(event.meta?.episode))) {
      supersededDelayKeys.add(`${String(event.animeId)}:${Number(event.meta.episode)}`);
    }
  }

  const filteredCurrent =
    supersededDelayKeys.size > 0
      ? safeCurrent.filter((item) => {
          if (item?.type !== 'episode_delayed') return true;
          const key = `${String(item.animeId)}:${Number(item.meta?.episode)}`;
          return !supersededDelayKeys.has(key);
        })
      : safeCurrent;

  return cleanupExpiredEvents([...acceptedNew, ...filteredCurrent], { nowMs });
}

export function getNotificationCategory(item) {
  return LIBRARY_EVENT_TYPES.has(item?.type) ? 'library' : 'airing';
}

export function getNotificationPresentation(item) {
  const type = item?.type;
  if (type === 'episode_delayed') {
    return { category: 'airing', tone: 'warning', chipLabel: i18n.t('pages.notifications.chips.episode_delayed') };
  }
  if (type === 'airing_started') {
    return { category: 'airing', tone: 'success', chipLabel: i18n.t('pages.notifications.chips.airing_started') };
  }
  if (type === 'auto_completed') {
    return { category: 'airing', tone: 'success', chipLabel: i18n.t('pages.notifications.chips.auto_completed') };
  }
  if (type === 'episodes_confirmed') {
    return { category: 'airing', tone: 'info', chipLabel: i18n.t('pages.notifications.chips.episodes_confirmed') };
  }
  if (type === 'air_date_confirmed') {
    return { category: 'airing', tone: 'info', chipLabel: i18n.t('pages.notifications.chips.air_date_confirmed') };
  }
  if (type === 'new_relation') {
    const rel = String(item?.meta?.relationType || item?.relationType || '').toUpperCase();
    const msg = String(item?.message || '');
    if (rel === 'PREQUEL' || /precuela/i.test(msg)) {
      return { category: 'airing', tone: 'info', chipLabel: i18n.t('pages.notifications.chips.prequel') };
    }
    if (rel === 'SEQUEL' || /secuela/i.test(msg)) {
      return { category: 'airing', tone: 'info', chipLabel: i18n.t('pages.notifications.chips.sequel') };
    }
    if (rel === 'SPIN_OFF' || /spin-?off/i.test(msg)) {
      return { category: 'airing', tone: 'info', chipLabel: i18n.t('pages.notifications.chips.spin_off') };
    }
    if (rel === 'SIDE_STORY' || /historia paralela/i.test(msg)) {
      return { category: 'airing', tone: 'info', chipLabel: i18n.t('pages.notifications.chips.side_story') };
    }
    if (rel === 'ALTERNATIVE' || /versi[oó]n alternativa/i.test(msg)) {
      return { category: 'airing', tone: 'info', chipLabel: i18n.t('pages.notifications.chips.alternative') };
    }
    return { category: 'airing', tone: 'info', chipLabel: i18n.t('pages.notifications.chips.new_relation') };
  }
  if (type === 'library_unavailable') {
    return { category: 'library', tone: 'danger', chipLabel: i18n.t('pages.notifications.chips.library_unavailable') };
  }
  if (type === 'missing_linked_folder') {
    return { category: 'library', tone: 'danger', chipLabel: i18n.t('pages.notifications.chips.missing_linked_folder') };
  }
  if (type === 'unlinked_media') {
    return { category: 'library', tone: 'warning', chipLabel: i18n.t('pages.notifications.chips.unlinked_media') };
  }
  return { category: 'airing', tone: 'info', chipLabel: i18n.t('pages.notifications.chips.default') };
}

export function groupNotificationsByTime(items = [], nowMs = Date.now()) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const DAY_MS = 24 * 60 * 60 * 1000;
  const startOfYesterday = startOfToday - DAY_MS;
  const startOfWeek = startOfToday - 6 * DAY_MS;

  const buckets = {
    today: [],
    yesterday: [],
    this_week: [],
    older: [],
  };

  for (const item of items) {
    const ts = item?.createdAt ? Date.parse(item.createdAt) : NaN;
    if (!Number.isFinite(ts) || ts >= startOfToday) {
      buckets.today.push(item);
    } else if (ts >= startOfYesterday) {
      buckets.yesterday.push(item);
    } else if (ts >= startOfWeek) {
      buckets.this_week.push(item);
    } else {
      buckets.older.push(item);
    }
  }

  return [
    { key: 'today', label: i18n.t('pages.notifications.groups.today'), items: buckets.today },
    { key: 'yesterday', label: i18n.t('pages.notifications.groups.yesterday'), items: buckets.yesterday },
    { key: 'this_week', label: i18n.t('pages.notifications.groups.this_week'), items: buckets.this_week },
    { key: 'older', label: i18n.t('pages.notifications.groups.older'), items: buckets.older },
  ].filter((group) => group.items.length > 0);
}

export function formatRelativeNotificationTime(dateString, nowMs = Date.now()) {
  if (!dateString) return '';
  const ts = Date.parse(dateString);
  if (!Number.isFinite(ts)) return '';
  const diffMs = Math.max(0, nowMs - ts);
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (diffMins < 1) return i18n.t('pages.notifications.relative.justNow');
  if (diffMins < 60) return i18n.t('pages.notifications.relative.minutesAgo', { count: diffMins });
  if (diffHours < 24) return i18n.t('pages.notifications.relative.hoursAgo', { count: diffHours });
  if (diffDays === 1) return i18n.t('pages.notifications.relative.yesterday');
  return i18n.t('pages.notifications.relative.daysAgo', { count: diffDays });
}

export function formatAbsoluteNotificationDate(dateString) {
  if (!dateString) return '';
  const date = new Date(dateString);
  if (!Number.isFinite(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(i18n.language || 'es', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
  } catch {
    return dateString;
  }
}

/**
 * Purga eventos informativos obsoletos para evitar saturar el almacenamiento de zoku-data.json.
 *
 * Reglas de TTL:
 * - Items leídos (readAt != null): Se eliminan tras 14 días.
 * - Items no leídos (readAt == null): Se eliminan tras 30 días.
 * - Los items de valoración pendiente (status: "pending") NUNCA se purgan automáticamente.
 *
 * @param {Array<Object>} inboxItems
 * @param {Object} options
 * @param {number} [options.maxAgeDays=30]
 * @param {number} [options.readMaxAgeDays=14]
 * @param {number} [options.nowMs]
 * @returns {Array<Object>} Array filtrado de inboxItems
 */
export function cleanupExpiredEvents(
  inboxItems,
  { maxAgeDays = 30, readMaxAgeDays = 14, nowMs = Date.now() } = {},
) {
  if (!Array.isArray(inboxItems)) return [];

  const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
  const readMaxAgeMs = readMaxAgeDays * 24 * 60 * 60 * 1000;

  return inboxItems.filter((item) => {
    // Nunca purgar tareas obligatorias o pendientes
    if (item.status === 'pending' || isLibraryIncident(item)) return true;

    const createdAtMs = item.createdAt ? new Date(item.createdAt).getTime() : 0;
    if (!Number.isFinite(createdAtMs) || createdAtMs <= 0) return true;

    const age = nowMs - createdAtMs;

    if (item.readAt) {
      const readAtMs = new Date(item.readAt).getTime();
      const readAge = Number.isFinite(readAtMs) && readAtMs > 0 ? nowMs - readAtMs : age;
      return readAge < readMaxAgeMs;
    }

    return age < maxAgeMs;
  });
}

