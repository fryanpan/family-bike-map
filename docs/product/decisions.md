# Architecture & Product Decisions

## 2026-07-11: Enriched tiles expanded from SF Bay to statewide California

**Context**: The enriched-tiles activation (2026-07-11, SF Bay core, `2026-07-11-seq2776`) covered rows 371–386 only — Marin was in, Santa Cruz/SLO/Sacramento/LA/San Diego/Tahoe were not, so most of the state fell to the slower runtime overlay path. Bryan asked to extend coverage to the whole state, capped at <$5.

**Decision**: Bake all of California (Geofabrik `california-latest.osm.pbf`, ~1.2 GB) and cut the manifest over to the statewide tileset.

- **Cost**: effectively $0 — DEM is open AWS Terrain Tiles, R2 storage (997 MB / 4,397 tiles) and put ops are within the free tier. Only cost is local Mac-mini compute (~9 min per half + ~4 min upload). Well under the $5 cap.
- **Two-half bake (memory constraint)**: `enrich-region.ts` holds every bike-relevant node coordinate for the whole input PBF in one in-memory `Map`; a single-pass statewide bake OOMs the ~4 GB JS heap. Bake in two latitude halves split at the lat-35.0 tile-row boundary (north 35.0–42.05, south 32.4–35.0), then merge by row seam with the new `merge-tile-halves.ts` (row ≥ 350 → north, else south; complete-ways spillover taken from the authoritative side only). Merge reported `spillover-fallback 0` — clean seam, no gaps or double-counts.
- **Upload resilience**: added 5× exponential-backoff retry per put to `upload-tiles.ts` — a single transient `wrangler` "fetch failed" among 4,397 puts previously aborted the whole batch before cutover. Manifest still written strictly last (atomic cutover preserved).
- **Verification**: HTTP falsification pass on prod — San Diego, LA, SLO, Santa Cruz, Fresno, Sacramento, Truckee, CA-side South Lake Tahoe, Redding, and Marin all serve enriched geometry (HTTP 200 from R2); the lon −120.0 Nevada-line tile correctly falls open (no CA ways there); Berlin still fails open to the Overpass proxy.

**Live version**: `2026-07-11-seq4844`. Rollback: `bun scripts/pipeline/upload-tiles.ts --rollback-to 2026-07-11-seq2776` (previous SF-Bay tileset), within the Worker's 60 s manifest cache TTL.

**Follow-up**: The daily-diff updater (`update-region.sh`) still points at a NorCal PBF and rebuilds dirty tiles from a single file. It needs repointing at `data/california.osm.pbf`; incremental diffs are per-tile and fine, but any full-rebuild path must use the two-half split above to avoid the OOM.

---

## 2026-07-11: Render-check harness serves via `wrangler dev`, not `vite preview`

**Context**: The render-check harness (`scripts/render-checks/`, the automated counterpart of `.claude/rules/rendering-changes.md`) needs to serve the built app locally for Playwright to drive. `vite preview` serves `dist/` but has no `/api/*` proxy — the bike-infra overlay under test would have zero real data to paint, making every check trivially pass/fail on an empty map regardless of the actual change being verified.

**Decision**: Serve via `bun run build` then `wrangler dev`. `wrangler.toml`'s `[assets]` block already points at `./dist` with SPA fallback, so a single `wrangler dev` process serves the built app AND the live Worker `/api/*` routes (the Overpass proxy) on one port — the closest local approximation to production topology, and the only option where the overlay actually has real data. Falls back to `vite dev` + a separate `wrangler dev --port 8791` (matching `vite.config.ts`'s existing documented local-dev pattern) only if `bun run build` fails on an environment-only issue.

**Side findings that shaped the harness** (see `docs/process/learnings.md` "Render-check harness" for detail): `wrangler dev` persists R2/D1/cache state to `.wrangler/state/` across restarts, so budgets must be calibrated against a deliberately-cleared cold cache, not whatever a repeatedly-poked local server reports; this machine runs other local services on wrangler's conventional default port (8787), so the harness verifies response *content*, not just "got an HTTP response," and defaults to port 8793 instead.

**Status**: Implemented, PR adding `scripts/render-checks/`.

---

## 2026-07-11: ALWAYS-VISIBLE check uses a non-empty floor at Outer Sunset

**Context**: The ALWAYS-VISIBLE render check needs a viewport where "the overlay paints something at citywide zoom" is a meaningful guarantee. Downtown SF (Market/Valencia/JFK Promenade corridor) has enough dense preferred (1a/1b) infrastructure that it paints comfortably at z11-z12 even with no such guarantee coded anywhere — testing there would pass for the wrong reason.

**Decision**: Target Outer Sunset (37.7520, -122.4950, z12) — an ordinary residential SF neighborhood with sparse preferred infra — and assert a **non-empty floor of 150 painted px**, not an absolute density target. The check's job is only "the overlay is non-empty at citywide zoom, so a plain neighborhood doesn't read as a dead zone." History-independence — the actual guarantee `feat/always-visible-overlay` provides — is verified separately by the DETERMINISM check. An earlier draft used a 500px floor recorded as a known-fail expected to flip when the overlay PR landed; that was wrong: the overlay paints native density (~360px cold) at z12 Outer Sunset by design (it fetches at every zoom now, but applies overview simplification only below z12), so 500px conflated "non-empty" with "dense" and would never flip there. Recalibrated to 150px (well under the ~360px real density, so it isn't viewport-fragile) and removed the `known-fails.ts` entry.

**Status**: Implemented; ships passing (not a known-fail).

---

## 2026-05-25: Split "Protected bike lane on major road" from "Elevated sidewalk path"

**Context**: SF streets like 17th and Folsom (curb-separated cycle tracks on tertiary/secondary roads) were being labelled "Elevated sidewalk path" — same legend item as a separated track on a quiet residential street. In OSM both share `cycleway=track` / `cycleway:right=track` tags, so `classifyOsmTagsToItem` lumped them together. The lived experience is different: a separated track next to a 50 km/h secondary road is loud, fume-y, and stressful for younger kids, while the same tagging on a residential street is genuinely calm. Bryan's framing: *not appropriate for kid-confident, but fine for kid-traffic-savvy.*

**Decision**:
- Differentiate by `trafficDensity` of the host road (already computed in `classifyEdge` from `highway`):
  - `low` (residential, living-street, unclassified) → keep "Elevated sidewalk path"
  - `moderate` / `high` (tertiary/secondary/primary/trunk) → new item **"Protected bike lane on major road"**
- Both stay at `pathLevel='1a'` — physical car-separation is real, the routing graph doesn't reject. The legend item flips between preferred and non-preferred per mode, and `clientRouter`'s existing "light user-preference nudge" drops non-preferred items to `slowSpeedKmh` so the router prefers alternatives when one exists, without bridge-walking.
- Preferred per mode (mirrors Bryan's framing):
  - kid-starting-out / kid-confident: **not preferred** (orange on route, ~2× cost, hidden from overlay)
  - kid-traffic-savvy / carrying-kid / training: **preferred** (green, normal cost, visible on overlay)
- `BikeMapOverlay` visibility check moves from level-level to item-level. Previously the overlay highlighted any way at a preferred LEVEL even when the specific item was opted-out for the mode — so e.g. `carrying-kid` saw Elevated sidewalk paths painted as preferred 1a-green despite being in the non-preferred legend group. Now the overlay respects per-item membership, which both fixes that pre-existing inconsistency and gives the new item the correct visual treatment for kid-confident.

**Result**: The OSM-tag → legend-item layer now expresses "separated track + busy host road" as a distinct condition. Kid-confident routes through SF will downgrade Folsom/17th, prefer parallel quiet streets when available, and keep using protected lanes when no alternative exists. Carrying-kid and training (which previously routed via "Elevated sidewalk path" as non-preferred / rejected) now treat Protected-on-major as preferred — closer to how an adult cyclist actually rides those corridors.

**Status**: Implemented. Benchmark: [docs/research/2026-05-25-routing-benchmark-results.md](../research/2026-05-25-routing-benchmark-results.md).

---

## 2026-05-10: Gradient gate via MapTiler terrain-RGB

**Context**: Family-bike routing had per-mode `gradientCapPct` field scaffolded in `ModeRule` and `RegionRule` (from the 2026-04-13 three-layer plan) but no elevation pipeline and no consumer. SF and Mexico City profiles call out gradient as load-bearing; Berlin is mostly flat so the gap had been invisible there.

**Decision**:
- Elevation source: **MapTiler terrain-RGB tiles at z=12**. We already pay MapTiler for the basemap, so no new vendor; `~9–25 tiles/request` for a typical urban corridor. Decoded once per session and cached in `src/services/elevation.ts`.
- Thresholds keyed off AASHTO/CROW shared-use-path guidance (5% sustained, 8% short burst):
  - kid-starting-out / kid-confident: **5%** (≈2.9°)
  - kid-traffic-savvy / carrying-kid: **7%**
  - training: **8%**
- Over-cap behavior: **bridge-walk** at `walkingSpeedKmh`, not hard-reject. Mirrors the existing "rejected edges become bridge-walks" pattern from `learnings.md` — kids dismount on steep hills naturally; the graph stays connected, and A* only chooses the walk when there's no flatter alternative.
- Per-way gradient (`end-to-end Δele / wayLength * 100`), not per-segment. Per-segment is noise-dominated at terrain-RGB pixel resolution. Ways under 30 m bypass the gate entirely (signal-to-noise too low).
- Fails soft: if MapTiler is unreachable, tiles 404, or the key is missing, `lookupElevation` returns null and the gate is skipped. Routes still compute; gradient just isn't enforced.

**Result**: A previously-fictional config field is now real. Hilly SF routes that previously chased the steepest direct path now route via shallower contours or convert the climb to a bridge-walk segment. Berlin routes are largely unchanged (mostly flat). Benchmark results: [docs/research/2026-05-10-routing-benchmark-results.md](../research/2026-05-10-routing-benchmark-results.md).

**Status**: Implemented.

---

## 2026-05-05: Plausible for analytics; Sentry stays for errors; PostHog removed

**Context**: Bryan greenlit a fleet-wide standardization on personal sites: Plausible (cookieless aggregate analytics, EU-hosted, no consent banner) for usage stats, Sentry for error tracking. Bike-map already had Sentry but was also running PostHog with autocapture. PostHog overlapped with Plausible's scope (pageviews) and added ~60 KB plus an ad-blocker target, with no custom `posthog.capture()` calls anywhere in the codebase to justify keeping it.

**Decision**:
- Remove PostHog entirely (`src/posthog.ts`, `posthog-js` dep, GitHub secret env vars). No event-level or session-replay use case currently exists.
- Add Plausible script to `index.html`, gated to `bike-map.fryanpan.com` so localhost / Tailscale dev doesn't pollute the property. Standard `plausible.io` script for now; the ad-blocker-resistant CF Worker proxy variant (per <https://plausible.io/docs/proxy/introduction>) is a follow-up if data quality drops.
- Sentry config tightened to fleet defaults: `sendDefaultPii: false`, `tracesSampleRate: 0.1` (Core Web Vitals coverage), `replaysOnErrorSampleRate: 0`, `replaysSessionSampleRate: 0`.
- Bryan adds `bike-map.fryanpan.com` as a site at <https://plausible.io/sites> separately — script is a no-op until then.

**Result**: Lighter prod bundle, single privacy-preserving analytics surface, error tracking unchanged. No build-time secrets needed for Plausible (script loaded statically); only `VITE_SENTRY_DSN` remains in deploy env.

**Status**: Implemented. Tests pass.

---

## 2026-04-05: Classification audit tool with per-region rules

**Context**: OSM cycling tags vary in meaning across cities — the same `cycleway=track` tag represents world-class infrastructure in Copenhagen but often a narrow bumpy sidewalk in Berlin. Our hardcoded classifier can't handle regional variations.

**Decision**: Build an admin audit tool with server-side classification rules.
- Audit panel scans cities via Overpass, groups ways by tag pattern, shows Mapillary imagery
- Reviewers can override classifications per region
- Rules stored in Cloudflare KV, fetched on app load, checked before hardcoded logic
- Entry point: subtle gear icon on the map (admin-only by obscurity)

**Result**: Regional classification quality can improve without code deploys.

---

## 2026-04-04: Profile-independent Overpass tile cache

**Context**: The Overpass query is identical for all rider profiles — `buildQuery()` has no profile-specific logic. But the tile cache key included `profileKey` (e.g. `525:134:toddler`), and `classifyOsmTagsToItem()` baked profile-specific `itemName` values into stored `OsmWay` objects at fetch time. Switching travel modes discarded all cached tiles and re-fetched everything.

**Decision**: Make the tile cache profile-independent.
- `tileKey(row, col)` — no profileKey in the key
- `fetchBikeInfraForTile(row, col)` — no profileKey param; stores `itemName: null`
- `classifyOsmTagsToItem(tags, profileKey)` — exported; called at render time in `BikeMapOverlay`
- `OverlayController` — `useEffect` deps reduced to `[enabled]`; no reset on profile change
- Cloudflare edge cache key drops profile too — one entry per tile shared across all travel modes and users

**Result**: Travel mode switching is instant (just a re-render). Cloudflare cache is 3× more efficient (one entry per tile instead of one per tile-per-profile).

**Status**: Implemented. 89 tests pass.

---

## 2026-04-02: Tile-based bike map caching (BC-249)

**Context**: The bike infrastructure overlay fetched the entire visible viewport as a single Overpass request on every pan/zoom. This caused visible blank areas during the 1–2s Overpass round-trip. Cache key used exact bbox coordinates so any pan produced a cache miss.

**Decision**: Replace single-viewport fetching with fixed-size tile grid (0.1° × 0.1° tiles, ~74 km² each). Tiles are cached individually in memory.
- **Panning**: already-loaded tiles stay visible instantly; only new tiles fetch
- **Zooming**: all tiles for the new view pre-populate from cache if available; uncached tiles load in parallel
- **Profile change**: tile cache in overpass.ts (keyed by profile) is retained; component tracking resets and re-populates from cache instantly

**Error handling**: Added 1-retry-with-1.5s-delay on Overpass failures. "Could not load" error only shown if all visible tiles failed — partial failures silently succeed since other tiles are still shown.

**Data source**: Stays as overpass-api.de. Self-hosted Overpass could improve latency but adds operational complexity. Tile caching greatly reduces request volume, making the public API viable.

**Tile size rationale**: 0.1° → 2–4 tiles per typical viewport (zoom 13–14). Small enough for fast parallel fetches; large enough that panning a half-screen reuses 50%+ of loaded tiles.

**Status**: Implemented. 74 tests pass.

---

## 2026-04-01: Three-color status indicator system (BC-243)

**Context**: The map overlay and route polylines were showing 4 distinct colors (green, blue, amber, red) for the 4 internal SafetyClass levels, while the route quality bar and profile editor badges were already using a consistent 3-color system (green/amber/red).

**Decision**: Consolidate to a three-color display palette: green (good/great), amber (ok), red (bad). The 4-level `SafetyClass` type (`great`, `good`, `ok`, `avoid`) is preserved internally for routing logic, but `great` and `good` now share the same green color for display.

**Rationale**:
- `great` and `good` already mapped to the same `LegendLevel='great'` and `RouteQuality.great` — making them the same color on the map eliminates the visual inconsistency
- Simpler 3-color system is easier to understand at a glance (green = safe, amber = caution, red = avoid)
- A named `STATUS_COLOR` constant is exported from `classify.ts` as the single source of truth for all three colors

**Status**: Implemented. All 65 tests pass.

---

## 2026-04-01: avoid_bad_surfaces calibration (Engeldam / Fahrradstraße routing)

**Context**: Route from Dresdener Straße 112 → Schillingbrücke was not using the Fahrradstraße or the dirt path through the Engeldam park. Investigation confirmed this is a routing weight issue, not missing OSM data (Berlin OSM coverage for bike infra and park paths is excellent).

**Root cause**: `avoid_bad_surfaces = 1.0` (toddler) and `0.9` (trailer) caused Valhalla to heavily penalise any surface that isn't smooth pavement — including compacted/dirt park paths like Engeldam (surface quality ~0.7–0.9 in Valhalla's model). The parameter was intended to avoid cobblestones (quality ~0.3), but it was too aggressive.

**Decision**: Lower `avoid_bad_surfaces` to `0.5` for both toddler and trailer profiles.
- `0.5` still strongly penalises cobblestones/sett (quality ~0.3) — effectively avoided
- `0.5` allows compacted/dirt park paths (quality ~0.7–0.9) — unlocks Engeldam and similar
- The `gravel` entry in our display `BAD_SURFACES` set is separate and unchanged (display only)

**Status**: Implemented. Tests added for `classifyEdge` covering this scenario.

---

## 2026-03-31: Multi-City Vision

**Context**: Long-term product direction clarification from user.

**Decision**: Design architecture from day one to support multiple cities, with Berlin as initial launch city.

**Vision**:
- Today: Help learn bike routes around Berlin quickly
- Future: Expand to San Francisco and any city visited with bikes
- Ultimate: Worldwide crowdsourced kid-friendly bike infrastructure map

**Architectural Implications**:
- ✅ Valhalla supports multi-region routing (can load multiple OSM extracts)
- ✅ OSM data is worldwide and consistent
- Database schema needs city/region field
- UI needs city selector
- Feedback aggregation needs to be city-aware
- Quality may vary by OSM data completeness per city

**Implementation Path**:
1. Phase 1: Single-city (Berlin) to validate routing logic
2. Phase 2: Add 2nd city (e.g., SF) to validate multi-city architecture
3. Phase 3: Open up to community contributions for any city

**Trade-offs**:
- ✅ Future-proofed architecture
- ✅ Bigger addressable market
- ❌ More complex data management
- ❌ Quality consistency challenges across cities

**Status**: Approved. Architecture designed for multi-city from start.

---

## 2026-03-31: Initial Architecture

**Context**: Setting up project and choosing technical approach for bike routing.

**Decision**: Use Valhalla as routing engine with custom costing profiles.

**Rationale**:
- **Dynamic Costing**: Can adjust preference weights at query time without rebuilding graph — critical for iterating on safety preference model
- **Bike-Specific Features**: Built-in support for bike infrastructure types, surface quality, hill penalties
- **Production Ready**: Battle-tested by Mapbox and Komoot
- **OSM Native**: Works directly with OpenStreetMap data
- **Multi-Region Support**: Can load multiple city/region datasets
- **Flexible**: Can implement custom costing functions for our specific safety model

**Alternatives Considered**:
- **GraphHopper**: Strong alternative, but less flexible dynamic costing (requires graph rebuild for profile changes)
- **OSRM**: Very fast but limited bike-specific customization
- **BRouter**: Excellent bike routing but GPL license and less flexible than Valhalla
- **Pyroutelib3**: Good for prototyping but not production-ready

**Trade-offs**:
- ✅ Flexibility to iterate on routing logic
- ✅ Comprehensive bike features
- ✅ Multi-city support
- ❌ Higher resource requirements (~4GB RAM per major city)
- ❌ C++ means harder to modify core routing logic (vs pure Python)

**Status**: Approved for MVP. Will validate with proof-of-concept.

---

## 2026-03-31: API Server Language

**Context**: Choosing language for API server that wraps Valhalla.

**Decision**: Recommend Go, but keep Node.js and Python as acceptable alternatives.

**Rationale**:
- **Go**: Fast, efficient concurrency, single binary deployment, good Valhalla clients
- **Node.js**: Fast iteration, familiar to many developers, good for MVP
- **Python**: Excellent GIS ecosystem (GeoPandas, Shapely), but slower

**Trade-offs**:
- Go: Learning curve if team unfamiliar, but best for production
- Node.js: Fastest to MVP, but potentially higher resource usage
- Python: Great for geospatial work, but performance considerations

**Status**: Soft recommendation for Go. Final decision during implementation based on team preference.

---

## 2026-03-31: Data Source

**Decision**: Use OpenStreetMap extracts from Geofabrik.

**Rationale**:
- Comprehensive and up-to-date
- Free and open
- Community-maintained (including Berlin cyclists, SF bike advocates, etc.)
- Has all tags we need (bicycle_road, cycleway types, surfaces)
- **Worldwide coverage** — critical for multi-city vision

**Update Frequency**: Monthly initially, can increase if needed.

**Multi-City Approach**: Download separate extracts per city/region, load into Valhalla.

**Status**: Approved.

---

## 2026-03-31: MVP Scope

**Decision**: Focus MVP on core routing with 2-3 preset profiles for Berlin. Defer feedback system to Phase 2.

**In Scope (MVP)**:
- Route between two points in Berlin
- 2-3 rider profiles (family with trailer, confident solo, child riding)
- Route preview with safety segment colors
- Basic route metadata (distance, time, safety score)

**Out of Scope (Phase 2)**:
- Segment feedback and crowdsourced quality ratings
- Route tweaking (avoid/prefer)
- Route saving and sharing
- Custom profile creation
- Additional cities (SF, etc.)

**Rationale**: Validate core routing logic and preference model in one city before building feedback infrastructure and expanding.

**Status**: Approved.

---

## 2026-03-31: No User Accounts for MVP

**Decision**: Start with anonymous usage for MVP.

**Rationale**:
- Lower barrier to entry
- Faster MVP development
- Can add authentication later when we add saved routes (Phase 2)

**Trade-offs**:
- ✅ Faster to market
- ✅ No GDPR/privacy compliance burden initially
- ❌ Can't attribute feedback to users
- ❌ No saved routes

**Multi-City Implication**: When we add auth, users can save routes across cities.

**Status**: Approved for MVP. Revisit for Phase 2.

---

## 2026-03-31: Crowdsourced Data Model (Future)

**Context**: Long-term vision includes worldwide crowdsourced kid-friendly infrastructure data.

**Decision**: Phase 3 feature. Design feedback schema to be city-agnostic and aggregatable.

**Approach**:
- Segment feedback includes geolocation (works anywhere)
- Tag system language-agnostic where possible
- Quality scores normalized across cities
- Community moderation needed for scale

**Open Questions**:
- How to bootstrap new cities? (Cold start problem)
- Moderation model as we scale?
- Language localization for feedback tags?

**Status**: Deferred to Phase 3. Document for future reference.

---

## 2026-04-13: Region model — defer sub-municipal and cross-boundary handling

**Context**: Family bike routing profiles need to attach to *something* — a city, a metro area, a borough? Governance structures vary by country (German Gemeinde, US city, London borough, Tokyo ku, Barcelona district) and bike infrastructure quality tracks governance. No single OSM admin_level captures "the right unit" globally.

**Decision**: V1 uses one profile per route, keyed by the origin's reverse-geocoded city name. Assume most family trips are <15 km and stay within one administrative region. Defer sub-municipal profiles (Waltham Forest, Setagaya), cross-boundary route splitting (Berlin → Potsdam), and Wikidata-keyed filenames until real user complaints surface.

**See**: [`region-model.md`](./region-model.md) for full thinking, governance table, and triggers to revisit.

**Status**: Deferred. Documented and punted until v2.

---

## 2026-04-13: 5-mode picker, drop Valhalla and BRouter from main app

**Context**: Mode rebuild + router consolidation, executed in one pass against the three-layer scoring plan ([`plans/2026-04-13-three-layer-scoring-plan.md`](./plans/2026-04-13-three-layer-scoring-plan.md)).

**Decisions**:

1. **Five top-level modes** (was three): `kid-starting-out` (default), `kid-confident`, `kid-traffic-savvy`, `carrying-kid`, `training`. The previous `toddler` → `kid-starting-out`, `trailer` → `carrying-kid`, `training` unchanged. Two new kid modes capture the developmental progression from "needs car-free paths" → "can handle painted lanes." Geller / Mekuria labels added to `LTS_LABELS` for tooltips.

2. **Default mode = kid-starting-out** on first launch, to surface the product's most-protective routing immediately.

3. **Single source of truth for `DEFAULT_PROFILES`** is now `src/data/profiles.ts`; `src/utils/format.ts` holds the format helpers. Both are imported by the main app and re-exported from `src/services/benchmark/valhalla.ts` for benchmark consumers.

4. **Valhalla and BRouter removed from the main web app routing path.** The main app now routes through `clientRouter` only, with multi-leg waypoint chaining done inline. Both Valhalla (`src/services/benchmark/valhalla.ts`) and BRouter (`src/services/benchmark/brouter.ts`) are retained for benchmark and audit-eval comparisons via `routerBenchmark.ts` and `AuditEvalTab.tsx`.

5. **`useRoads` removed.** The Valhalla-specific `useRoads` field on `LegendItem` and the `getCostingFromPreferences` helper are gone. Mode → routing behavior is now fully expressed by `PROFILE_LEGEND` defaults + per-mode tables in `clientRouter.ts`.

6. **Sidewalk bridge-walk fallback** is implemented for all kid modes (`KID_MODES` set in `clientRouter.ts`) at 3 km/h, heavily penalized so the router only uses it as a last resort to bridge unavoidable bad-infra gaps. `kid-traffic-savvy` is more permissive about tertiary roads with sidewalks than the stricter kid modes.

**Verification**: 204/204 tests pass; `bunx tsc --noEmit` clean; production build succeeds.

**Status**: Shipped.

---

## 2026-04-22: Surface roughness — single binary classifier

**Context**: We had two parallel surface lists: `BAD_SURFACES` for the display overlay and a separate routing penalty knob via Valhalla's `avoid_bad_surfaces`. They drifted — the display flagged paving_stones as rough but the router still picked routes through them, frustrating the "what you see is what you ride" invariant.

**Decision**: One binary `isRoughSurface(tags, profileKey)` function in `overpass.ts` answers both questions. `paving_stones` is OK for slow kid modes (kid-starting-out, kid-confident), rough for higher-speed modes. `cobblestone`/`gravel`/`dirt`/`sand` are universally rough. `smoothness=horrible|very_bad|bad` rejects regardless of `surface=*`. Router applies a 5× cost multiplier to rough edges; overlay greys them out for higher-speed modes.

**Status**: Shipped. Single source of truth.

---

## 2026-04-23: Width / est_width tags too sparsely tagged to filter on

**Context**: Bryan asked whether kid-starting-out should reject narrow cycleways via OSM `width` / `est_width` tags. Spot-checks of Berlin's cycleway corpus showed single-digit percent of ways with a `width=*` tag.

**Decision**: Keep width unread by the router. A filter would only catch the small minority of narrow ways that *are* tagged narrow, create visible "this unmarked one is fine but that 1.2m one is rejected?" inconsistency, and drive very little routing change. Revisit only if OSM coverage materially improves.

**Status**: Deferred. See `docs/process/learnings.md` ("OSM tag coverage").

---

## 2026-04-24: Versioning, frozen benchmarks, /version.json

**Context**: Pre-launch we needed (a) Sentry source-map releases to line up across both stacks, (b) benchmark folders traceable to the exact bundle that produced them, (c) blog-post screenshots that don't drift when the live app keeps getting deployed.

**Decisions**:

1. **Version semantics**: CI builds tag with `0.1.<github_run_number>` via `VITE_APP_VERSION`. Local dev gets `0.1.0-dev-<sha>[-dirty]`. Same constant `APP_VERSION` exported from `src/version.ts`, threaded into Sentry release tags, PostHog `app_version` superproperty, Userback `custom_data.app_version`.
2. **`/version.json` emitted at site root** by a Vite plugin, so any tool can ask "what's deployed?" without downloading the main bundle. Benchmark scripts read this to prefix locally-generated folders with the *live prod* version (`<prod-version>-local-<sha>`) instead of a dev sha — less confusing.
3. **Benchmark folder = `<YYYY-MM-DD>-<version>`**. Each run writes to its own folder under `public/route-compare/`. Old folders are never overwritten.
4. **Launch reference is frozen**: `2026-04-24-0.1.184-local-5478dd5-dirty/` is pinned to the launch blog post; future runs go to fresh folders. Live-current admin view is fine to drift; the post's screenshots stay in lockstep with the version that produced them. Live "always current" benchmark page is deferred to "if users care" (see `docs/process/learnings.md` → "Frozen artifacts").

**Status**: Shipped.

---

## 2026-04-24: findNearestNode role-aware + reachability-restricted

**Context**: Client router was failing 45/195 benchmark samples (23% — 41% of SF) returning null, even when a viable endpoint sat 20–100 m away. Two bugs: (i) end-snap could land on the upstream terminus of a one-way (1 outgoing, 0 incoming edges); (ii) snap could pick a node on a tiny directed island unreachable from the start.

**Decision**: Make `findNearestNode` role-aware (`role: 'start' | 'end'`) and reachability-restricted. Pre-compute the directed-reachable set from the start node via BFS (O(V+E), ~10 ms) and constrain the end-snap to that set. Cap max snap distance at 1 km (the disconnected-graph test relies on null when the endpoint is genuinely off the network).

**Result**: Client router success rate 77% → 100% (Berlin: 91% → 100%, SF: 59% → 100%). Berlin preferred-% essentially unchanged on previously-passing routes (compositional shift only on newly-successful routes).

**Status**: Shipped (PR #138). Benchmark in `docs/research/2026-04-24-findnearestnode-reachability-fix.md`.

---

## 2026-04-26: Sentry on the Worker — one project, runtime-tagged

**Context**: A "routes broken" episode mid-launch-week produced zero Sentry signal because the Cloudflare Worker had no error reporting. Bryan asked whether Worker errors should land in the same Sentry project as the frontend or a separate one.

**Decision**: **Same Sentry project, distinguished by `tags.runtime: 'worker' | 'browser'`**, not by environment. Wins on: cross-stack correlation (browser + Worker errors under the same release), one DSN to rotate, shared release semantics — both stacks deploy from the same commit so `release: APP_VERSION` lines up.

**Wiring**: `@sentry/cloudflare`'s `withSentry()` wraps the Worker default export; auto-captures uncaught throws. `Sentry.captureException` added to the silent /api/route-log D1 catch. Bundle: 460 KiB (well under the 1 MiB free-tier limit). Existing `VITE_SENTRY_DSN` GitHub secret reused as the Worker's `SENTRY_DSN` (DSNs are public client-keys per Sentry docs); CI passes `--var APP_VERSION:0.1.<run_number>` to wrangler so the Worker's release matches the frontend bundle.

**Status**: Shipped (PR #141).

---

## 2026-04-26: Quality bar — distance-weighted, not coord-count

**Context**: Bryan reported a Berlin route showing mostly green on the polyline but 53% non-preferred in the route panel bar. `computeRouteQuality` was summing per-segment `coordinates.length - 1` as a length proxy. OSM way vertex density varies wildly: straight cycleways often have 4–5 coords for 800 m, while curvy residential streets pack 10+ coords into 200 m. Coord-count weighting systematically over-counted curvy non-preferred segments.

**Decision**: Switch the in-app `computeRouteQuality` to actual on-the-ground haversine distance. The benchmark's `scorePreferred` was already distance-weighted, so the shipped benchmark numbers were always correct; only the in-app bar was biased. After this fix the two methodologies are consistent.

**Status**: Shipped (PR #140).

---

## 2026-04-28: One legend table, one display-tier helper

**Context**: Audit found three sites that drifted on tier display props — CSS rules redefining tier colors a different shade from the JS constants (`.qb-other` was `#fb923c` while the route polyline used `#f97316` for the same "non-preferred" concept); SimpleLegend's `SIMPLE_TIERS` had its own tier titles/descriptions that differed from `PATH_LEVEL_LABELS`'; admin-settings tier defaults inlined the same hex codes a second time.

Worse: four display surfaces (legend, overlay, route polyline, quality bar) used **different sources of truth** for "what tier color does this way render at?" — the legend used `PROFILE_LEGEND[item].level`, while overlay/painter/bar used `classifyEdge.pathLevel`. These two classifiers diverge for the same OSM way in edge cases (residential streets with cycleway lanes, default-speed handling), so the same way could render one color in the legend swatch and a different color on the route polyline.

**Decisions**:

1. **`PATH_LEVEL_LABELS` in `utils/lts.ts` is the single legend table.** Carries `short`, `legendTitle`, `description`, `displayDescription`, `defaultColor`, `defaultWeight` per `PathLevel`. `DEFAULT_SETTINGS.tiers` and `SIMPLE_TIERS` derive from it. CSS rules that redefined tier colors were removed; DirectionsPanel inlines colors from constants.
2. **`getDisplayPathLevel(itemName, mode, fallback)` is the single display-tier helper.** When an OSM way maps to a known legend item, the legend's level is canonical; else fall back to `classifyEdge`. Used by `clientRouter` (when setting `seg.pathLevel`) and `BikeMapOverlay` (when computing per-way color).
3. **`classifyEdge` (LTS-tier) is now strictly the routing classifier.** `applyModeRule` reads it for accept/reject + cost decisions. Display surfaces never call it directly except via `getDisplayPathLevel`'s fallback.
4. **`PREFERRED_COLOR` / `OTHER_COLOR` / `WALKING_COLOR`** in `classify.ts` are the source of truth for non-tier categorization colors.

After this: same way renders the same color in legend, overlay, route polyline, and bar. The architectural rule from `learnings.md` ("one classifier drives both display and routing") is restored — display ⇒ `getDisplayPathLevel`; routing ⇒ `classifyEdge` + `applyModeRule`; bridging ⇒ `getDisplayPathLevel`'s legend lookup.

**Status**: Shipped (PRs #145, #150). Architecture documented in `architecture.md`.

---

## 2026-04-28: Mode-switch state hygiene — sync clear + async generation guard

**Context**: After the 2026-04-28 single-display-tier refactor, Bryan still saw stale colors when switching travel modes while a route was on screen. Two distinct bugs.

**Decisions**:

1. **Synchronous fix**: `handleProfileChange` clears `routes` and `selectedRouteIndex` immediately, before calling `computeRoute`. Even when start/end are unset (so `computeRoute` is skipped), the old route's segments don't linger with the new mode's `preferredItemNames`.
2. **Async fix (generation guard)**: `routeRequestRef` is a monotonic counter. Each `computeRoute` bumps the ref at start and captures its own id. Before each setState that mutates shared route state (`setRoutes`, `setError`, `setIsLoading`), check the ref hasn't moved past — bail silently if a newer request is in flight. Suppresses superseded request's error toasts and loading spinner too.

The async race only fires when two computes overlap (mode-switch while previous still running). PR #151 covered the sync case; PR #153 closes the async case.

**Status**: Shipped (PRs #151, #153).

---

## 2026-04-28: Userback hostname gate — drop in favor of dashboard

**Context**: Userback widget had a parallel hostname allowlist in client code (only `bike-map.fryanpan.com` would init the SDK), redundant with Userback's dashboard `allowed-domains` setting. Bryan asked why both — the answer was "no reason."

**Decision**: Drop the client gate. Single source of truth = Userback's dashboard. The `VITE_USERBACK_TOKEN` unset check still acts as a kill switch (matches the Sentry / PostHog gate pattern). Bonus: localhost / Tailscale dev hosts now load the widget too, useful for testing without a deploy.

**Status**: Shipped (PR #147).

---

## 2026-06-02: Elevation-aware overlay (gradient gate + crossing hide)

**Context**: Bryan browsing SF kid-confident saw (a) steep hiking trails on
Mt Davidson / Glen Canyon still painted as preferred green, and (b) "weird
short path segments all over SF." Diagnosed with the real classify/elevation
functions over central-SF OSM. See
[`../research/2026-06-02-overlay-gradient-results.md`](../research/2026-06-02-overlay-gradient-results.md).

**Findings**:

- The BRouter-style ascent cost (PR #192) shipped to **routing only**. The
  browse overlay had **zero** elevation awareness — so 19–26% `highway=path`
  trails rendered as preferred "Bike path."
- "Short segments now" had a clear cause: PR #175 (2026-05-03) removed the
  `OVERLAY_MIN_RENDER_ZOOM = 12` floor, so at city-overview zoom every tiny
  crossing/path stub now paints. ~190 of them in central SF are crossing /
  traffic-island stubs (one per intersection).

**Decisions**:

1. **Hide crossing/traffic-island stubs from the overlay** (`isOverlayCrossing`
   in `overpass.ts`): `footway=crossing`, `cycleway=crossing`,
   `footway=traffic_island`, `highway=crossing`. Display-only; routing keeps
   them (they connect the network).

2. **Per-mode overlay steepness gate** (`getOverlayMaxGradientPct` in
   `classify.ts`; `overlayGradientPct` in `elevation.ts`). A shown way whose
   gross gradient exceeds the mode's threshold is hidden. Thresholds:
   starting-out 6%, confident 8%, carrying-kid 8%, traffic-savvy 10%,
   training 15% — monotonic with capability, preserving the kid-skill
   superset invariant. Fails soft (null gradient → shown) so the overlay is
   never blocked on elevation tiles.

3. **One source of "uphill": `wayAscentMeters` in `elevation.ts`.** Extracted
   from `clientRouter`'s inline ascent sum; the router (A* cost) and the
   overlay (steepness gate) now share it, so display and routing can't drift
   on what counts as a climb. Refactor is behavior-preserving — full
   benchmark reproduces PR #192's SF + Berlin numbers exactly.

4. **Did NOT touch `classifyEdge`'s bare-`highway=path` handling.** Bryan's
   pick was the slope gate, not a classification change. The gate catches the
   *steep* trails; flat no-bike-tag park paths still show. Changing the
   classifier affects routing and would need its own benchmark — deferred.

**Performance** (Bryan asked): prefetch ~300 ms one-time (≈ a dozen z=12
tiles, shared with the router); per-way gradient ~31 ms for 1638 ways.

**Verification**: 320 tests pass (11 new); `bunx tsc --noEmit` clean; build
succeeds; SF + Berlin benchmark match PR #192 to the digit; overlay renders
in-browser (Berlin) without regression; SF effect measured at the data layer
(1638 → 1360 shown, −203 crossings, −75 steep trails).

**Status**: Shipped.

## 2026-06-06: Mapillary fallback when Street View has no coverage

**Context**: The segment popup (routing mode) and the browse-overlay way /
rough-surface popups all showed a single Google Street View static image.
Where Google has no coverage (alleys, paths, newer developments — common in
SF), the Static API returns a generic gray "no imagery" tile (HTTP 200), so
the user just saw a blank. Mapillary infra already existed (`getStreetImage`
+ Worker proxy) but was admin-audit-only.

**Decisions**:

1. **Detect coverage via the Street View *metadata* API**, not the image.
   The Static image can't reveal a gap (gray tile is HTTP 200). The metadata
   endpoint returns `{status: "OK" | "ZERO_RESULTS"}` and is **free** (not
   billed), so the check adds no Google cost. New Worker route
   `/api/streetview/metadata` mirrors the image proxy (server-side key, 30-day
   edge cache, re-serialized to just `{status}` so the key-bearing upstream
   URL never leaks). Same key + same Street View Static API enablement as the
   existing image proxy — no new API to enable.

2. **Fallback order: Street View → Mapillary → nothing.** Pure resolver
   `resolveStreetImagery` (`src/services/streetImagery.ts`): coverage OK →
   Street View; else nearest Mapillary image (already widens 100→250→500 m);
   else a subtle "No street imagery here" note. Any failure (unconfigured
   key → 503, network error, ZERO_RESULTS) degrades to the next source.

3. **Two render surfaces, one resolver.** Routing-mode popup uses a React
   `<StreetImagery>` component; the imperative overlay popups
   (`BikeMapOverlay`) call the same resolver via a `fillPopupImagery` helper
   that re-checks the popup is still active before updating (async coverage
   check; user may have clicked away). Mapillary images get a "via Mapillary"
   attribution caption; Street View carries Google's own baked-in watermark
   so no caption there.

**Cost / latency**: covered points now cost one extra metadata round-trip
(free, edge-cached per location) before the image; popup shows immediately
with a "Loading street view…" placeholder. Not a routing change — no
`clientRouter`/`modes`/`lts`/`classify`/`overpass`-query edits, so no
benchmark gate.

**Status**: Shipped.

## 2026-06-10: Fetch car-free bike-designated pedestrian promenades (JFK Promenade class)

**Context**: A route 118 Hancock St → Hook Fish Co (Outer Sunset) came out
8.4 km / 70% non-preferred and did **not** use the car-free JFK Promenade
through Golden Gate Park, even though that is exactly the kind of segment the
router should prefer. Reported by Bryan.

**Root cause**: The JFK Promenade — the entire car-free spine through Golden
Gate Park — is tagged `highway=pedestrian` + `bicycle=designated`
(+ `motor_vehicle=bus|no`). `buildQuery()` in `overpass.ts` fetched cycleway,
residential/path/track, footway (bike-access), living_street and cycleway-lane
ways, but **never `highway=pedestrian`**. So the promenade never entered the
routing graph and the router couldn't use it — it detoured onto non-preferred
surface streets. Same bug class as the long-standing "streets without bike tags
aren't in the graph at all" note in `learnings.md`. Everything downstream
already handled pedestrian ways correctly: `classifyEdge` marks `highway=
pedestrian` car-free LTS 1, and `isWalkingOnly`/`isBridgeWalkable` in
`clientRouter` ride bike-designated pedestrian ways rather than walking them.

**Decisions**:

1. **Fetch `highway=pedestrian` only with explicit bike access**
   (`bicycle=yes|designated`), mirroring the existing `highway=footway` rule.
   This pulls in shared-use promenades that allow cycling (JFK Promenade) while
   deliberately NOT admitting plain pedestrian zones (shopping streets, plazas)
   where bikes aren't designated — those would over-paint as car-free bike infra
   on the browse overlay. Display: such ways classify as "Shared use path"
   (added `highway=pedestrian` to that branch in `classifyOsmTagsToItem`).
   Note: `classifyEdge` treats `highway=pedestrian` as car-free LTS 1
   regardless of `motor_vehicle=bus`, so a bike-designated transit mall
   (Market-St-class) classifies as preferred. Intentional — the
   `bicycle=designated` fetch gate already excludes plain transit malls, and a
   genuinely bus-heavy corridor is demoted via the per-region overlay
   (`cityProfiles/overlay.ts`), the same escape hatch used for Oranienstraße.
   JFK Promenade is `motor_vehicle=bus|no` with negligible bus presence.

2. **Bump tile-cache versions so the fix reaches existing tiles.** All three
   tile caches (Worker edge cache, client IndexedDB, in-memory) key on row/col
   only — query-independent — so a `buildQuery` change would otherwise serve
   30-day-stale tiles. Bumped the Worker cache key `/v1/`→`/v2/` and the client
   IndexedDB `DB_VERSION` 1→2 (clears the store on upgrade). One-time refetch;
   it's a cache, not a source.

**Evidence** (`docs/research/2026-06-10-routing-benchmark-results.md`): SF
benchmark, all 5 modes still 17/17 routes found; avg-preferred up or flat
(kid-starting-out +8pp, carrying-kid +5pp, kid-traffic-savvy +3pp, others flat).
The Hancock→Hook Fish corridor now runs ~25% on the JFK Promenade across all
modes (was 0%); kid-starting-out walking dropped 78%→27%. Purely additive to the
graph — routes-found cannot decrease.

**Deliberately scoped OUT — Berlin park bare footways**: Bryan also reported
Treptower Park foot paths "no longer marked bike friendly." Investigation
(production overlay pipeline over real OSM + Mapbox elevation) showed this is NOT
the same fix and NOT the elevation/steepness gate (that gate drops only 9 of
9403 ways region-wide, all genuinely steep or `surface=ground`). Treptower's
visible path grid is `highway=footway` with **no bicycle tag** (and ~⅓ tagged
`bicycle=no`, i.e. cycling explicitly forbidden). The bike-access-tagged park
paths already render green. Admitting bare footways is a genuine cross-city
policy decision (SF street sidewalks are the same `highway=footway` tag;
`footway=sidewalk` does not cleanly separate them — SF has 421 standalone
`footway` ways including pedestrian-only and Lands End hiking segments Bryan
wants EXCLUDED). Surfaced to the fleet for a scoped follow-up rather than
greening all footways globally. **Status of this entry: Shipped (JFK pedestrian
fetch). Treptower footway policy: open follow-up.**

## 2026-06-11: Edge-keyed A* with turn & intersection costs

Replaced ngraph.path's node-keyed A* with our own edge-keyed search
(`edgeAStar.ts`) — search states are directed links, the standard fix (OSRM
edge-expansion, Valhalla edge labels) for angle-dependent transition costs.
Decisions: (1) three-component cost per the 2026-06-11 design (maneuver time
→ ETA+cost; junction turn penalty → cost only; expected signal/stop waits →
ETA+cost) with constants in ModeRule; (2) signals fetched as nodes in the
tile query and carried as single-coordinate pseudo-ways so all caches stay
OsmWay[] (`isControlNode`); cache bumps worker v4 + IDB v4; (3) turn
*instructions* counted at junctions OR way changes, but the shaping penalty
only at junctions (a forced corner has no alternative); (4) walking
transitions skip turn costs but pay signal waits; (5) corridor continuation
(same named street straight through its own signal) pays half the through
wait — without it, arterial riding over-paid and SF carrying-kid lost 6pp to
bridge-walk shortcuts. Evidence: docs/research/2026-06-11-routing-benchmark-
results.md. **Status: Shipped.**

## 2026-06-26: Ascent cost on walking edges + car-free preference bonus

Bryan reported two suboptimal routes on the deployed build: kid-confident
summited Buena Vista Park (steep), and carrying-kid/training stopped using the
car-free JFK Promenade. The 2026-06-12 handoff hypothesized turn/stop costs
from PR #200. **Reproduce-before-fixing disproved that**: a cost-component
ablation (zero each term, observe the route) showed turn/signal/stop costs move
neither route — only **ascent cost** does. The turn-cost fix the handoff
specified was built, didn't help, and was reverted.

Root causes and fixes (both cost-only — displayed ETA unaffected):

1. **Buena Vista** — walking (bridge-walk) edges were exempt from ascent cost
   (`useAscentCost = !isWalking`). kid-confident (LTS-1-only) has no rideable
   connection between the Castro/Wiggle network and Golden Gate Park, so it
   bridge-walks — and with zero ascent penalty it took the *steepest, shortest*
   walk straight up the park. Fix: charge walking edges the mode's
   `uphillCostSecPerMeter` like ridden edges. Router now prefers the flatter
   (longer) Wiggle approach; park entry eliminated, route ascent 116 m → 84 m.

2. **JFK Promenade** — carrying-kid/training accept LTS 2–3, so a shorter,
   flatter arterial (Lincoln Way) beats the longer, climbier car-free promenade
   on pure time+ascent. This is partly working-as-intended for time-optimizing
   modes; Bryan's call (2026-06-20) was to nudge them toward car-free. Fix: new
   `ModeRule.carFreeBonus` — a <1 cost multiplier on `classifyEdge.carFree`
   edges (physical separation only; bikePriority-but-shared like Fahrradstraße/
   living-street does NOT qualify). Per-mode: carrying-kid 0.7, training/
   traffic-savvy 0.8, kid-confident 0.85, kid-starting-out 0.9 (stronger pull
   for modes that accept busier streets). Promenade usage: carrying-kid
   10%→17%, training 0%→16%; kid-confident reference unchanged at 31%.

Why a bonus, not a hard rule: families value car-free separation beyond raw
time, but it's a preference, not an absolute — expressed as a tunable bias so a
city showing over-preference can dial it toward 1.0 rather than removing it.

Evidence: `docs/research/2026-06-26-routing-benchmark-results.md`. SF + Berlin,
all 34 mode×pair routes still found, preferred-% up or flat (only −1pp dips,
within the ~3pp band). **Status: Shipped.** Follow-up: `carFreeBonus` has no
admin-override wiring yet (same gap as the turn-cost fields).

## 2026-07-11: Enriched tiles activated in prod (SF Bay core)

**Context**: PR #214 merged the full enriched-tiles stack (offline pipeline, daily OSM
diff support, route server, pluggable DEM) with activation deliberately decoupled from
deploy: the Worker serves baked tiles only when the R2 bucket's `manifest.json` names an
active tileset version.

**Decision / actions** (all same-day, in order):
1. Deployed merged main (Worker version `690b82ab`) — verified zero behavior change
   (no manifest yet → every tile falls through to the Overpass proxy).
2. Uploaded the SF Bay core bake (`data/tiles/bayarea-core`, 213 tiles, 203,501 ways,
   built from OSM replication seq 2776, terrarium DEM) via `upload-tiles.ts` →
   manifest cutover to version **`2026-07-11-seq2776`**.
3. Prod falsification pass (multiple zooms, kid-confident): enriched tile serving
   confirmed end-to-end (`server cache: R2` client logs), Berlin fail-open to Overpass
   confirmed, no white pills / double plotting / console errors. Mid-zoom overlay
   sparseness in the Mission initially looked suspicious — settled by a **manifest
   rollback A/B** (see learnings): identical pre-cutover, i.e. pre-existing display
   behavior, not an enrichment regression.
4. End-to-end route on enriched tiles (client backend, Mission → Conservatory of
   Flowers): found, correct corridor (Wiggle → Page → Panhandle → JFK), tier colors
   consistent with quality bar. New timing telemetry: 2.1 s total = 1.6 s tile fetch +
   0.4 s graph build + 0.1 s A* (97.5k nodes / 186.5k edges).

**Rollback**: `bun scripts/pipeline/upload-tiles.ts --rollback-to <prev-version>`
(manifest-only rewrite, live within the Worker's 60 s manifest cache TTL). Rolling back
to a nonexistent version forces full fail-open to Overpass — the pre-#214 behavior.

**Status**: Live. Follow-ups: full-NorCal bake (current bbox is SF Bay core),
daily diff cron, phone-latency protocol (`server/README.md`) → server-backend decision,
DEM-swap retry behind the benchmark gate.

## 2026-07-12: Baked 1.0° overview tiles — infra-only, simplified, 404-fallback

**Context**: The browse overlay had no zoom pyramid — 0.1° tiles at every zoom, capped
at `MAX_FETCH_TILES = 64` nearest-to-centre. Zooming OUT therefore asked for *more*
full-detail data and still only covered a blob around the cursor: a NorCal-scale view
queued 64 multi-MB tiles and left the rest of the viewport blank by construction
(`docs/product/plans/2026-07-12-overlay-zoom-scale-plan.md`, WP2). Below
`OVERVIEW_MAX_ZOOM` (z12) the client now fetches baked 1.0° cells
(`/api/overview?row=&col=`, budget `MAX_OVERVIEW_TILES = 32`), served from the same R2
bucket, resolved through the same manifest — so `upload-tiles.ts --rollback-to` reverts
both levels in one write.

**Decision 1 — the overview level paints the bike-infrastructure NETWORK only.** Ways
survive the bake when the production `classifyEdge` yields
`carFree || bikePriority || bikeInfra`. Plain quiet residential (LTS 2b, no bike infra)
is dropped. At z10 one pixel is ~150 m; painting every residential street there is a
solid colour wash that answers no question. The overview answers *"where is the good
bike network?"*; z12+ restores full street detail.

This is a **deliberate difference in painted set between overview and detail zoom**, not
a determinism violation: the determinism invariant is "same viewport AND same zoom →
same tiles fetched, same paint." Zoom is an input to that function. It is also not a
routing difference — overview tiles are display-only, the router keeps using 0.1° tiles
via `fetchBikeInfraForTile`, and nothing in `clientRouter.ts` / `routeScorer.ts` can see
them.

**Decision 2 — geometry is simplified, tags are NOT.** Douglas–Peucker at 0.001° (~110 m,
under one z10 pixel) via the same `simplifyToTolerance` the runtime overlay uses, then
drop ways under 200 m post-simplification (sub-pixel). Ways keep their full tags and all
baked enrichment fields, so the client runs the SAME classifier and the SAME visibility
gates on an overview way as on a detail way — no parallel classification path.

Measured (Bay Area bake): 277,764 distinct ways → 21,941 kept (7.9%); densest SF cell
2.7 MB raw / 428 KB gzipped. The plan's ≤1.5 MB *raw* budget is exceeded in the two
densest SF cells and **tolerance is not the lever** — DP already leaves ~2.6 points per
way, and 0.001° → 0.003° moved the worst cell only 2.7 → 2.5 MB. The payload is tags +
per-way JSON scaffolding. Since the tag set is load-bearing for classifier parity, the
levers left are `--min-length` or dropping enriched fields; neither was taken. Wire cost
(gzip, what Cloudflare actually serves) is comfortably inside budget.

**Decision 3 — a Worker 404 falls back to the 0.1° path, on the client.** `/api/overview`
does NOT fail open to Overpass (Overpass cannot serve a 1° bbox — falling through buys a
30 s timeout, not data). It answers 404, and `fetchOverviewTile` returns null; the
overlay then fetches 0.1° tiles **for exactly the cells that 404'd**, selected with the
same deterministic nearest-to-centre rule. In an un-baked region (Berlin) every cell
404s, so the fallback selects precisely the tiles today's code selects and behaviour is
unchanged at every zoom. Without this fallback Berlin's overlay would go blank below z12.
404s are cached (an un-baked region must not re-probe on every pan); transient errors are
not.

**Rollback**: manifest-only, as before. A manifest pointing at a version *without* an
overview level degrades cleanly to the 0.1° path rather than blanking the overlay.

## 2026-08-22: maxspeed unit parsing + the "calmed street" ceiling (2a)

Bryan reported Folsom St and 17th St missing from the SF Mission overlay for
kid-traffic-savvy — he expected them in the blue "Bike route beside cars" tier
and they painted nothing at all. Diagnosis against live OSM found two entangled
defects in `classifyEdge`, both of which had to move together.

**Defect 1 — `parseInt(tags.maxspeed)` dropped the unit.** OSM stores US speeds
as `"25 mph"`. `parseInt` returned `25`, which the classifier then compared
against a km/h threshold. Measured in central SF: **every** `maxspeed` value in
the painted-lane corpus is mph-suffixed (213× `25 mph`, 104× `20 mph`, 85×
`30 mph`, 23× `35 mph`; zero bare-numeric values). The consequence ran in the
dangerous direction — the 85 ways posted `30 mph` (48 km/h, an arterial) were
classifying as *"Painted bike lane on quiet street"* and painting as preferred
family infrastructure.

**Defect 2 — the 2a ceiling was 30 km/h, which no US street can satisfy.**
25 mph is 40.2 km/h and even a 20 mph slow street is 32.2 km/h. So once the unit
bug is fixed, a strict 30 km/h gate excludes essentially every calmed street in
America. The two defects were cancelling: SF's blue tier existed *only* because
mph values were being mis-read low enough to sneak under the gate. 301 of the
338 SF ways then in 2a got there that way — fixing the parse alone would have
collapsed the tier to 46 ways.

**Decision 1 — one ceiling, set at 40 km/h** (`QUIET_STREET_MAX_KMH`), replacing
the bare `30`. It is chosen so both real-world regimes that mean "calmed urban
street" land inside it: a European Tempo-30 zone (30 km/h) and a US 25 mph
street (40 km/h). A US 30 mph street (48 km/h) and a European 50 km/h
Hauptstraße both stay out. Verified against live OSM: moving the ceiling 30 → 40
changes **zero** ways in central Berlin, because Berlin streets are posted 30 or
50 and nothing sits between. The threshold is global, not regional — no new
per-city classification path.

**Decision 2 — the untagged-`tertiary` speed guess drops 50 → 40.** Folsom and
17th carry no `maxspeed` tag at all, so they were inheriting a road-class
default of 50 km/h — above any plausible ceiling, which is why they painted
nothing rather than painting as an arterial. Under the old defaults **pathLevel
2a was unreachable for any way of class tertiary or above unless a mapper had
typed an explicit `maxspeed ≤ 30`**, so in cities that don't tag speed densely
the whole category was effectively dead. Berlin tags 99% of its tertiaries
(413/417) so the default almost never fires there; SF leaves 137 of 210
untagged. A tertiary is a minor connector, and 40 is the more honest guess.
`secondary` and above keep 50+ — those genuinely are arterials, and an untagged
secondary still correctly lands at '3'.

**Rejected — a per-city speed profile in `src/data/cityProfiles/`.** That is
architecturally where regional calibration belongs (Layer 2), but the only lever
those profiles expose is `ClassificationRule` tag-matching, which overrides the
*display* item name without touching `classifyEdge`. Using it here would have
produced exactly the parallel-classifier drift the project forbids: the overlay
would show Folsom as a quiet street while the router still costed it as an
arterial. If 40 proves wrong for a specific city, the fix is to thread a region
into `classifyEdge` itself so display and routing keep sharing one answer.

## 2026-11-30: Recovering a lazy chunk that failed to download — retry first, reload once

**Context.** Sentry BIKE-MAP-1Z (2026-10-19): the deck.gl chunk failed to
download, so the map loaded with no overlay and nothing on screen said why. PR
#259 stopped the rejection from going unhandled and started reporting it. That
fixed the silence, not the blank overlay — the rider still has no map.

**Two causes produce the same error and need different fixes.** A transient
network failure means the file is fine and the request was not: asking again
fixes it. A rider on a shell from an earlier deploy is asking for a file that
deploy's successor deleted: only a page reload fixes it. The code cannot tell
these apart, because `wrangler.toml` serves a missing asset as **200 HTML**, so
the import fails on a parse rather than a 404.

**Decision — try both, cheapest first.** `importChunkWithRetry` re-requests the
chunk once; if that also fails, `addPathLayer` reports the failure, flushes the
report, and reloads the page at most once per tab. The retry is invisible to the
rider, so it goes first. The reload is not, so it goes last and is capped.

**The retry re-requests a DIFFERENT url, and that is load-bearing.** A plain
re-`import()` of the same specifier never reaches the network — the module map
caches the rejection. Measured 2026-11-14 in Playwright's bundled Chromium
against a module served to fail once then succeed: three attempts produced two
requests, and the one that never left the browser was the repeat of the failed
specifier. Appending `?chunk-retry=1` makes it a new url and that request does
go out. Vite's build docs describe the same behaviour and recommend reloading,
which is the arm below it.

**The reload is guarded by `sessionStorage`, not `localStorage`.** A rider who
hits this today should still get the reload next week; they must never get a
reload loop inside one session. With no storage to guard with (private mode, a
blocked iframe) it does **not** reload and reports `unavailable` instead:
declining leaves a blank overlay, while looping makes the app unusable.

**The report is flushed before the reload.** A reload tears down anything still
in Sentry's transport queue, so reloading first would have cost us the only
signal we have for this bug class.

**Rejected — reload on the first failure.** Simpler, and it fixes the stale-shell
case one step sooner, but it makes every transient blip a visible page reload
mid-ride. Also rejected: repeating the same specifier as the retry, which costs a
round trip of nothing (see above).

This decision was taken without Bryan's answer, and the review item asking him
(r-fynKWxXPceWt) was withdrawn with that recorded. Justification: it rests on one
Sentry event, either arm is a few lines to reverse, and the queue should carry
what actually needs him.
