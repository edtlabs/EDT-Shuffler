# Can 100,000 members run on the VPS? (short answer: no — and the server is not the wall)

Verified limits as of 2026-11-03. Every number below is an estimate with its
assumptions stated; none of it is a load test of this codebase.

## 1. The two boxes you asked about

| | RackNerd VPS (current) | Oracle Always Free A1 |
| --- | --- | --- |
| CPU / RAM | 2 vCPU / **2 GB** | **2 OCPU / 12 GB** (halved from 4/24 in June 2026) |
| Disk | 35 GB | 200 GB block |
| Egress | 1–3 TB typical | 10 TB/month |
| Cost | ~$20–30/yr promo | $0 |
| Catch | RAM is the binding limit | Idle reclamation; capacity lottery; 2026 downsize enforcement |

Oracle's own docs now state the Always Free A1 allowance as "first 1,500 OCPU-hours
and 9,000 GB-hours per month… equivalent to 2 OCPUs and 12 GB of RAM"
(<https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm>).
The 4/24 configuration people still run is grandfathered and being shut down; a
4/24 box is effectively a ~$25–28/month paid instance.

**So: yes, move development and early production to the Oracle box.** It has 6×
the RAM and 5× the disk of the VPS, which matters because Node workers plus
Postgres page cache are what actually fall over at 2 GB.

## 2. What 100,000 members would actually cost in traffic

Assumptions (change them and the answer moves):

- 20% DAU → **20,000 daily actives**
- 2 sessions/day × 30 min → **1 hour with the app open per active user**
- 10 HTTP requests/minute while open (player poll + occasional queue build)
- peak is **3×** the daily average

```
requests/day   = 20,000 × 60 × 10            = 12,000,000
average rps    = 12,000,000 / 86,400         ≈ 139 req/s
peak rps       = 139 × 3                     ≈ 420 req/s
response size  ≈ 8 KB average (queue JSON is the big one)
egress/day     = 12,000,000 × 8 KB           ≈ 96 GB/day  ≈ 2.9 TB/month
play events    = 20,000 × 2 × 40 tracks      = 1.6M/day    ≈ 48M/month
```

Shuffle itself is not the cost: ordering 500 tracks is an `O(n log n)` pass plus
a bounded spacing repair — **1–3 ms of CPU**. Serialisation and database round
trips dominate.

## 3. What each box can serve

Published Node + Postgres figures put a 2 vCPU box at roughly **100–200 req/s**
sustained for JSON CRUD, and a 4 OCPU / 24 GB A1 at **400–1,500 req/s**. Ampere
cores are ~0.8–0.9× an x86 core per thread, so 2 OCPU ≈ 1.6–1.8 vCPU.

| Tier | Sustained | Comfortable for | 100k members? |
| --- | --- | --- | --- |
| VPS 2 vCPU / 2 GB | ~100–200 req/s | ~1,000–2,000 registered users | **No** (peak needs ~420 req/s) |
| Oracle 2 OCPU / 12 GB | ~200–400 req/s | ~5,000–10,000 registered users | **No**, but close on CPU; disk and Postgres writes become the issue |
| 3 × 2 vCPU app nodes + managed Postgres 8 GB + Redis | ~600–1,200 req/s | 100k members | Yes, ~$120–300/month |
| Same, with Spotify access sorted | — | — | That last part does not exist yet (§4) |

At 48M play events/month the append-only table grows ~10–15 GB/month with
indexes. SQLite on one disk stops being comfortable in the low millions of rows;
partition `play_events` by month in Postgres and keep 12 months hot.

## 4. The wall is Spotify, not the server

- New Spotify apps are capped at **5 authenticated users** in development mode.
- Extended quota (unlimited users) is **organisations only** since 2025-05-15,
  requires an **established business with 250k+ MAU**, and reviews take up to six
  weeks. Spotify says ~95% of applicants fell short.
- Rate limits are per *app*, on a rolling ~30-second window (commonly measured
  around 180 requests). Even if EDT-Shuffler made only **2 playback handoffs per
  user per day**, 100k users is ~2.3 req/s average and ~7 req/s at peak — that
  alone saturates a single Client ID. Library syncs (a 500-track playlist is 6
  calls) make it far worse.

There is no configuration of the Oracle box that fixes a 5-user API cap. The
honest options are:

1. **Bring-your-own Client ID** (this build's default posture): every self-hoster
   registers their own app, so each deployment has its own 5-user dev quota.
   Perfect for a personal instance or a DJ, not for a 100k service.
2. **Own the library**: run Navidrome/Funkwhale (or another provider) and shuffle
   files you are licensed to serve. Then the only wall is bandwidth — and 100k
   members on Oracle's 10 TB is plausible.
3. **A partnership**: a written agreement with Spotify that permits commercial
   streaming/reordering at scale. That is a business conversation, not a deploy.

## 5. The $1/month problem

Stripe's standard card fee is 2.9% + $0.30. On $1.00 that is **33%**:

| Price | Fee | Net | Effective |
| --- | --- | --- | --- |
| $1.00/mo | $0.33 | $0.67 | 33.0% |
| $2.00/mo | $0.36 | $1.64 | 18.0% |
| $3.00/mo | $0.39 | $2.61 | 13.0% |
| $24/yr | $1.00 | $23.00 | 4.1% |

At 100k members and a 3% conversion rate you get 3,000 subscribers →
**$2,010/month net**. Infrastructure at that scale is $120–300, so it works —
but support, refunds and chargebacks eat a $0.67 margin quickly, and a single
dispute costs $15. At 1% conversion it is $670/month, which does not pay for a
real 100k deployment.

**Recommendation:** keep $1 as the sticker price if it is a marketing decision,
but offer **$24/year** prominently (4.1% fee instead of 33%) and consider $2–3
monthly. This build reads the price from `PRICE_CENTS`, so it is a config change,
not a code change.

## 6. Verdict

- **Today / development:** Oracle Always Free (2 OCPU, 12 GB) is the better host.
  Keep the VPS as the public-facing box only if you need its IP or its uptime.
- **Up to ~5,000 members:** Oracle free is comfortable. Add Postgres the moment
  play history passes a few million rows, keep `RUN_JOBS=1`, and put Caddy in
  front for TLS.
- **100,000 members:** no single free box is comfortable. You need 3+ app nodes, a
  managed Postgres, Redis for rate limits/sessions, and a queue for library
  syncs — roughly **$120–300/month**. And you need a Spotify access strategy
  that Spotify has not been granting to new companies. Solve that first; the
  servers are the easy part.
