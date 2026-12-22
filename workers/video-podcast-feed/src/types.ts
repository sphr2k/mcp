export type Episode = {
  id: string;
  article: string;
  title: string;
  description: string;
  published: number;
  duration: number;
  media: string;
  size: number;
};

export type AudioEpisode = {
  guid: string;
  title: string;
  description: string;
  published: number;
  duration: number;
  link: string;
  image?: string;
};

export type PodcastMetadata = {
  description: string;
  link: string;
  author: string;
  copyright: string;
  language: string;
  image: string;
  category: string;
  subcategory: string;
  explicit: string;
};

export type FeedState = {
  episodes: Record<string, Episode>;
  audioEpisodes: Record<string, AudioEpisode>;
  index: Record<string, string>;
  metadata: PodcastMetadata | null;
  indexUpdatedAt: string;
  metadataUpdatedAt: string;
  audioUpdatedAt: string;
  updatedAt: string;
};

export type Env = {
  REFRESH_TOKEN: string;
  FEED_STATE: {
    get(key: string): Promise<string | null>;
    put(key: string, value: string): Promise<void>;
  };
};
