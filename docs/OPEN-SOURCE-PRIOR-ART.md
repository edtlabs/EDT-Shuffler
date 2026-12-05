# Open-source prior art

Projects worth reading before extending EDT-Shuffler. Verification is honest about
what was actually fetched on **2026-11-03**:

- ✅ = repository and licence file fetched during this build's research.
- ◐ = repository fetched, licence not confirmed.
- ○ = well known, not re-verified today — check before relying on it.

Nothing here is vendored into this repo. EDT-Shuffler is dependency-free (Node
built-ins only), so these are references and swap-in options, not build inputs.
Licences matter if you copy code: **GPL-3.0** and **AGPL-3.0** are copyleft and
will infect a distributed or hosted product.

## 1. Spotify API clients (what to use if you outgrow hand-rolled fetch)

| Project | Lang | Licence | Why it matters here |
| --- | --- | --- | --- |
| [spotipy-dev/spotipy](https://github.com/spotipy-dev/spotipy) | Python | ✅ MIT | The reference for every OAuth flow and paging quirk; good for scripts and backfills. |
| [zmb3/spotify](https://github.com/zmb3/spotify) | Go | ✅ Apache-2.0 | Complete endpoint coverage, built-in authenticator and throttling. |
| [ramsayleung/rspotify](https://github.com/ramsayleung/rspotify) | Rust | ✅ MIT | Async/sync clients; README says maintenance mode. |
| [spotify/web-api-examples](https://github.com/spotify/web-api-examples) | JS | ✅ Apache-2.0 | Spotify's own auth/playlist samples — the canonical redirect-URI setup. |
| [JMPerez/spotify-dedup](https://github.com/JMPerez/spotify-dedup) | JS | ✅ MIT | Best small example of rate-limit-safe library traversal (promise queue). |

## 2. Playback clients (Spotify Connect / local playback)

| Project | Lang | Licence | Notes |
| --- | --- | --- | --- |
| [librespot-org/librespot](https://github.com/librespot-org/librespot) | Rust | ✅ MIT | Spotify Connect receiver library; Premium only. |
| [spotifyd/spotifyd](https://github.com/spotifyd/spotifyd) | Rust | ✅ **GPL-3.0** | Lightweight Connect daemon; copyleft. |
| [hrkfdn/ncspot](https://github.com/hrkfdn/ncspot) | Rust | ✅ BSD-2-Clause | TUI client with an IPC socket — a good "headless device" for a party rig. |
| [aome510/spotify-player](https://github.com/aome510/spotify-player) | Rust | ✅ MIT | Connect remote + direct streaming + daemon mode. |
| [jpochyla/psst](https://github.com/jpochyla/psst) | Rust | ✅ MIT | Native GUI; since 2026 needs your own Client ID. |
| [mopidy/mopidy](https://github.com/mopidy/mopidy) | Python | ✅ Apache-2.0 | Music server; natural host for a custom shuffle backend. |
| [mopidy/mopidy-spotify](https://github.com/mopidy/mopidy-spotify) | Python | ✅ Apache-2.0 | Degraded in 2026: needs librespot-issued credentials, no Connect/seek/gapless. |

**Why EDT-Shuffler does not embed these:** each is a *player*. This app is a
*sequencer* that hands an order to the user's existing client. That keeps it out
of the streaming-SDA licensing problem entirely (see `PLATFORM-CONSTRAINTS.md`).

## 3. Shuffle / reordering — the thin category

There is **no mature open-source library** implementing weighted or
least-recently-played shuffle for a music library. That gap is why
`src/shuffle/engine.mjs` exists. The closest prior art:

| Project | Lang | Licence | Idea worth stealing |
| --- | --- | --- | --- |
| [danielchen115/smart-shuffle](https://github.com/danielchen115/smart-shuffle) | Python | ◐ licence not stated | k-means on audio features, then re-score the queue from skip behaviour. The best "learns as you listen" skeleton. |
| [SarthakMishra/spotify-playlist-sorter](https://github.com/SarthakMishra/spotify-playlist-sorter) | Python/React | ✅ MIT | Reorders an existing playlist and verifies the write-back; listenable transitions. Uses librosa for tempo. |
| [kartikk221/spotify-true-shuffle](https://github.com/kartikk221/spotify-true-shuffle) | JS | ✅ MIT | Client-side random + spacing ("sufficient sparseness") — the simple baseline we beat. |
| [mariuskilian/sortify](https://github.com/mariuskilian/sortify) | web | ◐ licence 404 | Library cleanup / snapshot playlists; product ideas, not algorithms. |

EDT-Shuffler's own additions relative to all of the above:

1. **Windowed deficit round-robin** — a rolling window of the last `2n` plays,
   not a lifetime count. A lifetime deficit starves any track that was ever
   over-played, because the mean keeps moving away from it.
2. **Weights from observed plays only**, which is the only play-count data a
   third-party Spotify app can legally hold.
3. **Tempo normalisation** across half/double time, with BPM coverage reported
   rather than guessed.

## 4. BPM / tempo detection (Party mode)

Spotify's audio-features endpoint is closed to new apps, so tempo has to come
from somewhere else.

| Project | Licence | Runs on a cheap CPU VPS? | Notes |
| --- | --- | --- | --- |
| [librosa](https://github.com/librosa/librosa) | ✅ ISC | Yes, ~1–3 s per 30 s clip | `beat_track(tempo_min, tempo_max)`; permissive, commercial-safe. |
| [MTG/essentia](https://github.com/MTG/essentia) | ✅ AGPL-3.0; **models CC BY-NC-SA 4.0** | Yes, CPU | The only OSS path with real genre models (Discogs400, MAEST, TempoCNN). Non-commercial weights. |
| [aubio](https://github.com/aubio/aubio) | ✅ **GPL-3.0** | Yes, fast | Onset/tempo; copyleft. |
| [CPJKU/madmom](https://github.com/CPJKU/madmom) | ✅ BSD code, **NC models** | Yes, slowest | DBN beat tracker, RNN tempo. |
| [tornqvist/bpm-detective](https://github.com/tornqvist/bpm-detective) | ✅ MIT | Instant (JS) | Assumes dance music, searches 90–180 BPM. |
| [killercrush/music-tempo](https://github.com/killercrush/music-tempo) | ✅ MIT | Instant (JS) | Beatroot port; unmaintained since 2017, 2× errors possible. |
| [chrisguttandin/web-audio-beat-detector](https://github.com/chrisguttandin/web-audio-beat-detector) | ✅ MIT | Instant (JS) | Maintained replacement for the dead JS options. |

Hosted/catalogue options:

- **ReccoBeats** — free, keyed by Spotify ID or a 5 MB / 30 s audio upload; same
  field vocabulary as the old audio-features endpoint. No genre.
  <https://reccobeats.com> — third-party mirror, off by default here for that
  reason.
- **GetSongBPM** — free with a mandatory backlink; catalogue lookup.
- **AcousticBrainz** — **frozen since 2022**, CC0, ~7.56M recordings, still a
  valid CC0 dump for pre-2022 tracks. <https://acousticbrainz.org>
- **TuneBat** now redirects its API to Songstats (paid).

EDT-Shuffler deliberately never downloads or analyses audio: doing so needs
licensed files. BPM arrives as a tag (CSV/manual) or from an opt-in provider.

## 5. Export / migration

| Project | Licence | Use |
| --- | --- | --- |
| [watsonbox/exportify](https://github.com/watsonbox/exportify) | ✅ MIT | Browser CSV export of playlists and Liked Songs. |
| [caseychu/spotify-backup](https://github.com/caseychu/spotify-backup) | ✅ MIT | Single-file full-library dump to TSV/JSON. |

## 6. Adjacent infrastructure worth knowing

| Area | Project | Licence | Note |
| --- | --- | --- | --- |
| Self-hosted music | [navidrome/navidrome](https://github.com/navidrome/navidrome) | ○ GPL-3.0 | If EDT-Shuffler ever needs to own the library instead of renting Spotify's. |
| Self-hosted music | [funkwhale/funkwhale](https://github.com/funkwhale/funkwhale) | ○ AGPL-3.0 | Federated; activity-pub based. |
| Media server | [jellyfin/jellyfin](https://github.com/jellyfin/jellyfin) | ○ GPL-2.0 | Has its own smart-shuffle discussions. |
| Payments | [hyperswitch-io/hyperswitch](https://github.com/hyperswitch-io/hyperswitch) | ○ Apache-2.0 | Multi-PSP routing if card fees at $1 become the binding constraint. |
| Billing | [getlago/lago](https://github.com/getlago/lago) | ○ AGPL-3.0 | Usage/metered billing; overkill for one $1 plan. |
| Email | [knadh/listmonk](https://github.com/knadh/listmonk) | ○ AGPL-3.0 | Self-hosted mail; wire it through `MAIL_TRANSPORT=webhook`. |
| Identity | [ory/kratos](https://github.com/ory/kratos) | ○ Apache-2.0 | If you need more than Google sign-in. |
| Identity | [better-auth/better-auth](https://github.com/better-auth/better-auth) | ○ MIT | TS auth framework; replaces the hand-rolled session code. |
| Git hosting | [go-gitea/gitea](https://github.com/go-gitea/gitea) | ○ MIT | The Gitea side of "GitHub and Gitea projects"; self-host this repo there. |

## 7. Gaps in the ecosystem (verified, not assumed)

1. **No OSS weighted/least-played shuffle library** for music libraries. Search
   results are playlist *sorters*, not schedulers. Hence `engine.mjs`.
2. **No maintained open audio-features replacement.** ReccoBeats is a closed
   service; AcousticBrainz is frozen; Essentia's good models are non-commercial.
3. **No Gitea/Codeberg-hosted Spotify shuffle projects were found** during this
   research (Codeberg's search returns anti-bot junk). The Gitea entry above is
   the platform itself, which is the realistic use of "Gitea projects" here:
   host this repo on your own Gitea.
