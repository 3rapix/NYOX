export type MediaType = 'movie' | 'series' | 'anime' | 'cartoon';
export type SourceType = 'video' | 'embed';
export type WatchStatus = 'unwatched' | 'watching' | 'completed';

export interface EpisodeItem {
  number: number;
  title: string;
  durationSeconds: number;
  streamUrl: string;
  embedUrl: string;
  subtitleUrl: string;
  sourceType: SourceType;
  airDate: string;
  summary?: string;
  thumbnail?: string;
  streamSeason?: number;
  streamEpisode?: number;
  imdbId?: string;
  tmdbId?: string;
  anilistId?: number;
  anilistEpisode?: number;
  isFiller?: boolean;
}

export type SeasonCategory = 'canon' | 'movie' | 'special';

export interface SeasonData {
  id: string;
  seasonNumber: number;
  title: string;
  year: number;
  episodeCount: number;
  subtitleStatus: string;
  episodes: EpisodeItem[];
}

export interface LibraryMedia {
  id: string;
  ownerId: string;
  title: string;
  originalTitle?: string;
  mediaType: MediaType;
  year: number;
  totalEpisodes: number;
  totalSeasons: number;
  loadedSeasonsCount: number;
  subtitleLanguage: string;
  posterUrl?: string;
  backdropUrl?: string;
  logoUrl?: string;
  synopsis?: string;
  rating?: string;
  genres?: string[];
  externalId?: string;
  imdbId?: string;
  tmdbId?: string;
  provider?: string;
  originalLanguage?: string;
  hasMoreSeasons: boolean;
  lastWatchedSeason: number;
  lastWatchedEpisode: number;
  lastWatchedEpisodeTitle?: string;
  lastPositionSeconds: number;
  lastDurationSeconds: number;
  watchStatus?: WatchStatus;
  order?: number;
  runtimeSeconds?: number;
  addedAt?: unknown;
  finishedAt?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface WebSourceLink {
  title: string;
  url: string;
  sourceType: SourceType;
  subtitleLabel: string;
  providerName: string;
  isBackup?: boolean;
  qualities?: string[];
  supportsSubtitles?: boolean;
  latencyMs?: number;
}

export interface SubtitleTrackOption {
  id: string;
  lang: string;
  label: string;
  rawUrl: string;
  vttUrl: string;
  releaseName: string;
  downloads?: number;
  sourceName?: string;
  author?: string;
  cueCount?: number;
  isPopular?: boolean;
  isNaturalAlt?: boolean;
  syncStatus?: string;
}

export interface RelatedMediaItem {
  anilistId: number;
  malId?: number | null;
  title: string;
  mediaType: MediaType;
  format: string;
  relationType: 'SEQUEL' | 'PREQUEL' | 'SIDE_STORY' | 'MOVIE' | 'OTHER';
  relationLabel: string;
  year: number | null;
  episodes: number | null;
  posterUrl: string;
}

export interface DiscoveredMediaPayload {
  title: string;
  originalTitle: string;
  mediaType: MediaType;
  year: number;
  totalEpisodes: number;
  totalSeasons: number;
  requestedSeason: number | null;
  hasMoreSeasons: boolean;
  remainingSeasonsCount: number;
  subtitleLanguage: string;
  posterUrl: string;
  backdropUrl: string;
  logoUrl?: string;
  synopsis: string;
  rating: string;
  genres: string[];
  externalId: string;
  imdbId: string;
  tmdbId?: string;
  provider: string;
  isArabicOrigin?: boolean;
  originalLanguage?: string;
  seasons: SeasonData[];
  webSources: WebSourceLink[];
  relatedWorks?: RelatedMediaItem[];
}
