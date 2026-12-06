import { findTorrentMatches, findTorrentMatchesForEpisodes, findTorrentMatchesPrecomputed } from "./torrentMatch";
import { buildTorrentMatchCandidates } from "./titleIdentity";
import { extractEpisodeNumber } from "./fileParsing";

function hasPreferredFansubMatch(matches, preferredFansub) {
  if (!preferredFansub) return false;

  const normalizedPreferredFansub = preferredFansub.toLowerCase();
  const extractedFansubs = matches
    .map((match) => {
      if (typeof match?.fansub === "string" && match.fansub.trim()) {
        return match.fansub.trim();
      }

      const title = typeof match?.title === "string" ? match.title : typeof match?.item?.title === "string" ? match.item.title : "";
      const bracketMatches = [...String(title).matchAll(/\[([^\]]+)\]/g)];
      return bracketMatches.length > 0 ? bracketMatches[bracketMatches.length - 1][1].trim() : "";
    })
    .filter(Boolean);

  if (extractedFansubs.length === 0) {
    return matches.length > 0;
  }

  return extractedFansubs.some((fansub) => fansub.toLowerCase() === normalizedPreferredFansub);
}

export function getEpisodeTorrentAvailability(
  animeTitle,
  animeTitleEnglish,
  episodeNumber,
  torrentItems,
  principalFansub,
  torrentAlias = null,
  torrentSearchTerm = null,
  torrentTitle = null,
  synonyms = [],
) {
  const matches = findTorrentMatches(
    animeTitle,
    animeTitleEnglish,
    episodeNumber,
    torrentItems,
    torrentAlias,
    torrentSearchTerm,
    torrentTitle,
    synonyms,
  );
  const hasPrincipalMatch = hasPreferredFansubMatch(matches, principalFansub);

  return {
    matches,
    hasPrincipalMatch,
    status: matches.length === 0 ? "missing" : hasPrincipalMatch ? "principal" : "alternative",
  };
}

export function getEpisodeTorrentAvailabilityMap({ episodes = [], anime, torrentItems, preferredFansub }) {
  const results = {};
  if (!anime || !torrentItems?.length || episodes.length === 0) return results;

  const candidates = buildTorrentMatchCandidates({
    torrentSearchTerm: anime.torrentSearchTerm,
    torrentAlias: anime.torrentAlias,
    torrentTitle: anime.torrentTitle,
    animeTitleRomaji: anime.title,
    animeTitleEnglish: anime.title_english,
    synonyms: anime.synonyms || [],
  });
  const matchesByEpisode = findTorrentMatchesForEpisodes(episodes, torrentItems, candidates);
  episodes.forEach((episode) => {
    const matches = matchesByEpisode.get(episode) || [];
    const hasPrincipalMatch = hasPreferredFansubMatch(matches, preferredFansub);
    results[episode] = {
      matches,
      hasPrincipalMatch,
      status: matches.length === 0 ? "missing" : hasPrincipalMatch ? "principal" : "alternative",
    };
  });
  return results;
}

const availabilityCache = new Map();
const MAX_AVAILABILITY_CACHE_SIZE = 1000;
const feedIndexCache = new WeakMap();

function getIndexedTorrentFeed(safeItems) {
  if (safeItems.length > 0) {
    const cached = feedIndexCache.get(safeItems);
    if (
      cached &&
      cached.length === safeItems.length &&
      cached.first === safeItems[0] &&
      cached.last === safeItems[safeItems.length - 1]
    ) {
      return cached.entry;
    }
  }

  const torrentsByEp = new Map();
  const feedSigParts = [];
  safeItems.forEach((item) => {
    feedSigParts.push(item.title || item.guid || item.link || '');
    const detectedEp = extractEpisodeNumber(item.title, []);
    if (detectedEp === null) return;
    if (!torrentsByEp.has(detectedEp)) torrentsByEp.set(detectedEp, []);
    torrentsByEp.get(detectedEp).push(item);
  });

  const entry = {
    torrentsByEp,
    itemsForFeed: safeItems,
    feedSig: feedSigParts.join('||'),
  };

  if (safeItems.length > 0) {
    feedIndexCache.set(safeItems, {
      length: safeItems.length,
      first: safeItems[0],
      last: safeItems[safeItems.length - 1],
      entry,
    });
  }

  return entry;
}

export function getBatchEpisodeTorrentAvailability(
  episodes,
  torrentItems,
  principalFansub,
  getItemsForFansub = null,
) {
  // 1. Pre-indexar candidatos por anime: O(A) llamadas
  const candidatesByAnime = new Map();
  const indexedTorrentsByFeed = new Map();
  episodes.forEach(({ anime, stored }) => {
    const animeId = anime.malId || anime.mal_id;
    if (!candidatesByAnime.has(animeId)) {
      const combinedSynonyms = Array.from(
        new Set(
          [
            ...(Array.isArray(stored?.synonyms) ? stored.synonyms : []),
            ...(Array.isArray(anime.synonyms) ? anime.synonyms : []),
          ].filter(Boolean),
        ),
      );
      candidatesByAnime.set(animeId, buildTorrentMatchCandidates({
        torrentSearchTerm: stored?.torrentSearchTerm,
        torrentAlias: stored?.torrentAlias,
        torrentTitle: stored?.torrentTitle,
        animeTitleRomaji: anime.title || stored?.title || null,
        animeTitleEnglish: anime.title_english || stored?.title_english || null,
        synonyms: combinedSynonyms,
      }));
    }
  });

  // 2. Matching directo: O(E × T_por_ep) en vez de O(E × T_total) con caché O(1)
  const results = {};
  episodes.forEach(({ anime, ep, key, torrentItems: episodeTorrentItems, assignedFansub }) => {
    const animeId = anime.malId || anime.mal_id;
    const feedKey = assignedFansub || "__fallback__";
    if (!indexedTorrentsByFeed.has(feedKey)) {
      const itemsForFeed = typeof getItemsForFansub === 'function'
        ? getItemsForFansub(assignedFansub)
        : (Array.isArray(episodeTorrentItems) ? episodeTorrentItems : torrentItems);
      const safeItems = Array.isArray(itemsForFeed) ? itemsForFeed : [];
      indexedTorrentsByFeed.set(feedKey, getIndexedTorrentFeed(safeItems));
    }

    const feedEntry = indexedTorrentsByFeed.get(feedKey);
    const relevantTorrents = feedEntry?.torrentsByEp.get(ep) || [];
    const candidates = candidatesByAnime.get(animeId) || [];
    const hasDigitCandidate = candidates.some((candidate) => /\d/.test(String(candidate || "")));

    if (
      candidates.length === 0 ||
      (relevantTorrents.length === 0 && (!hasDigitCandidate || !feedEntry?.itemsForFeed?.length))
    ) {
      results[key] = { matches: [], hasPrincipalMatch: false, status: "missing" };
      return;
    }

    const effectiveFansub = assignedFansub || principalFansub || '';
    const candidatesSig = candidates.join('||');
    const torrentsSig = hasDigitCandidate
      ? `full:${feedEntry.feedSig}`
      : relevantTorrents
          .map((t) => t.title || t.guid || t.link || '')
          .join('||');
    const cacheKey = `${key}:${effectiveFansub}::${candidatesSig}::${torrentsSig}`;

    const cached = availabilityCache.get(cacheKey);
    if (cached) {
      results[key] = cached;
      return;
    }

    const matches =
      hasDigitCandidate && feedEntry?.itemsForFeed?.length > 0
        ? findTorrentMatchesPrecomputed(ep, feedEntry.itemsForFeed, candidates)
        : relevantTorrents.length > 0
          ? findTorrentMatchesPrecomputed(ep, relevantTorrents, candidates)
          : [];
    const hasPrincipalMatch = hasPreferredFansubMatch(matches, effectiveFansub);

    const result = {
      matches,
      hasPrincipalMatch,
      status: matches.length === 0 ? "missing" : hasPrincipalMatch ? "principal" : "alternative",
    };

    if (availabilityCache.size >= MAX_AVAILABILITY_CACHE_SIZE) {
      const oldestKey = availabilityCache.keys().next().value;
      if (oldestKey !== undefined) availabilityCache.delete(oldestKey);
    }
    availabilityCache.set(cacheKey, result);

    results[key] = result;
  });

  return results;
}
