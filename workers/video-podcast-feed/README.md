# Video podcast feed

Builds an RSS video podcast from public sources. The official audio feed provides
title, description, date and cover. The publisher's video sitemap provides new video
IDs, and MP4 files come straight from the video CDN. The Worker transfers no video.

- `config.json` holds title, feed path, source URLs and the maximum resolution.
- `src/sources.ts` reads both feeds and resolves MP4 sources.
- `src/episode-policy.ts` selects full conversations and matches audio to video episodes.
- `src/rss.ts` renders the feed.
- `src/index.ts` serves the feed and refreshes the KV cache.

An hourly cron run looks for new episodes and resolves up to 20 videos. Both sources
are read again once a day. Known older videos stay in the cache.

`GET /spitzengespraech-video.xml` returns the feed. `POST /refresh` needs the
`REFRESH_TOKEN` secret as a bearer token.
