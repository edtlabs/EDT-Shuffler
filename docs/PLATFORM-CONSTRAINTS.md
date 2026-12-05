# Platform constraints (verified 2026-11-03)

These are the facts this build is shaped around. They were checked against
primary sources on 2026-11-03; re-check before making product promises, because
Spotify has changed developer access three times in the last two years.

## 1. Spotify: audio features, previews and popularity are gone for new apps

On **2024-11-27** Spotify closed, for new use cases and for apps registered on or
after that date:

- Related Artists, Recommendations, Audio Features, Audio Analysis
- 30-second preview URLs in multi-get responses
- Featured Playlists, Category playlists, algorithmic/editorial playlists

<https://developer.spotify.com/blog/2024-11-27-changes-to-the-web-api>

`GET /v1/audio-features` is marked **Deprecated** and has **no replacement**:

- <https://developer.spotify.com/documentation/web-api/reference/get-audio-features>

In **February 2026** development-mode apps also lost `popularity` (tracks,
albums, artists) and artist `followers`:

- <https://developer.spotify.com/documentation/web-api/references/changes/february-2026>

**Consequences for EDT-Shuffler:**

1. Party mode cannot read `tempo` from Spotify. `src/bpm/resolver.mjs` therefore
   uses, in order: manual/CSV tags → cached BPM → optional third-party provider
   (`BPM_PROVIDER=reccobeats`, off by default). Tracks with no tempo are reported
   as missing, never guessed.
2. "Most popular" cannot mean Spotify `popularity`. In this product it means
   **most played in your own account**, which is what the brief actually asked
   for ("most played on their current personal list"). That signal comes from
   `play_events`, filled by this app's playback telemetry plus
   `/me/player/recently-played` backfill.
3. Genre comes from artist genres (still present, best-effort) plus imported
   tags. It is incomplete by nature, and the UI says so when it is.

## 2. Spotify access tiers: 5 users, then a wall

- New apps start in **development mode**: **5 authenticated users**, each on the
  allowlist, owner must hold Premium. Since **2026-02-06/11**, one development
  Client ID per developer, Premium owner required.
  — <https://developer.spotify.com/documentation/web-api/concepts/quota-modes>
  — <https://developer.spotify.com/blog/2026-02-06-update-on-developer-access-and-platform-security>
- **Extended quota** = unlimited users, but since **2025-05-15** only
  **organisations** may apply, from a company email, and the requirements include
  an **established business**, a **launched service**, **250k+ MAU**, commercial
  viability, and a review of **up to six weeks**.
  — <https://developer.spotify.com/documentation/web-api/concepts/quota-modes>
  — <https://developer.spotify.com/blog/2025-04-15-updating-the-criteria-for-web-api-extended-access>
- Spotify's own blog notes roughly **95%** of applications fell short of their
  standards, which is why the bar moved.

This is the hard ceiling on "100,000 members", and it is not a server problem.
See `CAPACITY.md`.

## 3. Playback rules that shape the product

- **No mixing.** Developer Policy III: "Do not permit any device or system to
  segue, mix, re-mix, or overlap any Spotify Content with any other audio
  content (including other Spotify Content)." Compliance tips list "DJ/Mixes" as
  disallowed. — <https://developer.spotify.com/policy>
  → EDT-Shuffler **orders** tracks and hands the list to Spotify. It never
  crossfades, beat-matches audio, or plays two things at once. It is not a DJ
  mixer; the Party feature is a tempo-based *selection*, not a mix.
- **No paid streaming service.** Streaming SDAs are Premium-only, and selling a
  Streaming SDA or access to one is prohibited. The Web Playback SDK "must not be
  used in commercial projects without Spotify's prior written approval".
  — <https://developer.spotify.com/terms>
  → This build does not stream audio and does not embed the Web Playback SDK. The
  $1 Party plan pays for *scheduling and selection*; playback stays inside the
  user's own Spotify client, which they already pay Spotify for. Do not market it
  as a streaming service.
- **Storage is limited.** Do not "store, aggregate or create compilations or
  databases of Spotify Content, other than as strictly necessary to operate your
  SDA"; delete stale data. → metadata rows carry `meta_updated_at` and
  `purgeOldMetadata()` drops unreferenced rows after 30 days. No audio is ever
  stored.
- **Attribution** is required for metadata and cover art; the UI shows artist and
  album per row.
- **Ordered playback** works by setting shuffle **off**, then `PUT /me/player/play`
  with explicit `uris`. `context_uri` playback obeys the *user's* shuffle
  setting, so it cannot be used for a custom order.
  — <https://developer.spotify.com/documentation/web-api/reference/start-a-users-playback>
  — <https://developer.spotify.com/documentation/web-api/reference/toggle-shuffle-for-users-playback>

## 4. What this means for the brief

| Request | Status | Why |
| --- | --- | --- |
| Shuffle users' own playlists | **Built** | `src/shuffle/engine.mjs` |
| Most popular / most played | **Built**, from own telemetry | Spotify `popularity` is gone |
| Trending | **Built** | 14d vs prior 14d momentum |
| Least played | **Built** | inverse play weight |
| Even shuffle by play count | **Built** | windowed deficit round-robin |
| Party: genre at 70–175 BPM | **Built**, needs BPM data | tempo no longer from Spotify |
| $1/month Party | **Built** (Stripe Checkout) | fee problem in `CAPACITY.md` |
| Google login + linked accounts | **Built** (Google identity, Spotify link) | Spotify is the only linked provider |
| Email only for expiry reminder | **Built** (`src/jobs/reminders.mjs`) | one email, one period |
| 100k members on one box | **No** | see `CAPACITY.md` |
