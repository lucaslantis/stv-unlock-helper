# Project State (Sangtacviet)

> Last updated: 2026-12-24 | Branch: `main` | Sites: `sangtacviet.app`, `sangtacviet.com` (+ subdomains)

## Overall Goal & Live Counts
1. **[Done]** Initialize token-efficient workflow (`GEMINI.md`, `.gitignore`, ignore files, `scripts/map_repo.py`, `STATE.md`, `CODE_MAP.md`, `.git/info/exclude`).
2. **[Done]** Build & harden `stv-unlock-helper.user.js` (`v1.0.5`: TOC + Reader modes, `sangtacviet.app`/`.com` + subdomains, randomized `5–12s` delay, `maxQueue=20`, `60s` load timeout, live badge/1s countdown/tab title, cross-book/queue guards, midnight rollover, multi-tab sync, multi-widget CAPTCHA check).
3. **[Pending]** Install latest `stv-unlock-helper.user.js` in Tampermonkey/Violentmonkey and smoke-test a live batch.
- **Test book:** `https://sangtacviet.app/truyen/qidian/1/1045953220/` — `580` total (`82` free, `315` `.unvip`, `183` `.vip`: `144` numbered `Chương <N>` + `39` non-numbered/author notes).
- **Files on disk:** `1` `.user.js` script (`stv-unlock-helper.user.js`), `2` stdlib Python scripts (`scripts/map_repo.py`, local-only `scripts/check_userscript.py`); `0` `>50 KB` data files.

## Current Focus
Hardened `stv-unlock-helper.user.js`, added tracked `.gitignore`, fixed relative path in `scripts/check_userscript.py`, and refreshed docs/code map; ready for live Tampermonkey/Violentmonkey batch smoke test.

## Recent Milestones
- **2026-12-24:** Fixed High/Medium bugs: reader/TOC state-machine guards, midnight `usedToday` reset, multi-tab `storage` sync/merge, blank `maxQueue`, multi-widget CAPTCHA check, `.gitignore`, relative `check_userscript.py`, and docs cleanup.
- **2026-12-23 (`26e6b91`):** Updated continuity docs and tracked `GEMINI.md`, `STATE.md`, and `CODE_MAP.md` for mobile context.
- **2026-12-21 (`3b74dae`):** Added live status badge, 1s navigation countdown, and tab title indicator.
- **2026-12-20 (`7ab51fa` / `cfb45db` / `6dca2fd`):** Added configurable `60s` load timeout, randomized `5–12s` delay range, default `maxQueue=20`, and `sangtacviet.com` + auto-update URLs.
- **2026-12-20 (`f8f4813`):** Created `stv-unlock-helper.user.js` v1 (`#content-container .contentbox`, `doneIds` filtering, Turnstile auto-pause) and verified live unlock session behavior.

## Dead Ends & Gotchas (Do Not Repeat)
- **Cached TOC after unlock:** Unlocks apply immediately in the backend, but TOC `.vip` entries only flip to `.unvip` after clicking TOC `Update`; keep `doneIds` in `localStorage`.
- **Reader selector trap:** Bare `.contentbox` matches `2` elements (index `0` empty) and `#maincontent` does not exist; use `#content-container .contentbox` only.
- **Session-level Turnstile:** `#captcha` may trigger once before clearing for the session; always auto-pause on visible `#captcha`/Turnstile widgets, never bypass.
- **Blank numeric inputs:** `Number("") === 0`; always check `.trim() !== ""` before applying `maxQueue` (`0` = unlimited).
- **Multi-tab & cross-book safety:** Always guard reader auto-run/Resume/Skip/mark-done on `state.bookKey === route.bookKey` and queued `chapId`, and merge latest `localStorage` before writes.

## Exact Next Steps
1. Install or update `stv-unlock-helper.user.js` in Tampermonkey/Violentmonkey and test on a book TOC (`Build Queue` + `Start / Resume`).
2. Verify multi-tab pause sync, Turnstile pause/resume, `usedToday`/`doneIds` persistence, and TOC `Update` refresh.
