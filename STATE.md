# Project State (`D:\antigrav\Sangtacviet`)

> Last updated: 2026-12-20 | Branch: `main` (initial commit) | Site: `sangtacviet.app` | Account: `Lucaslantis`

## Overall Goal & Live Counts
1. **[Done]** Initialize token-efficient workflow (`GEMINI.md`, ignore files, `scripts/map_repo.py`, `STATE.md`, `CODE_MAP.md`, `git init`, `.git/info/exclude`).
2. **[Done]** Create & patch `stv-unlock-helper.user.js` (TOC + Reader modes, `#content-container .contentbox`, `doneIds` filtering, author-note skip, daily quota, Turnstile auto-pause).
3. **[Pending]** Install `stv-unlock-helper.user.js` in Tampermonkey/Violentmonkey and smoke-test a live batch.
- **Test book:** `https://sangtacviet.app/truyen/qidian/1/1045953220/` — `580` total (`82` free, `315` `.unvip`, `183` `.vip`: `144` numbered `Chương <N>` + `39` non-numbered/author notes).
- **Files on disk:** `1` `.user.js` script (`stv-unlock-helper.user.js`); `0` `>50 KB` data files (`scripts/peek.py` skipped).

## Current Focus
Verified post-Turnstile unlock DOM/session behavior and patched `stv-unlock-helper.user.js`; ready to install in Tampermonkey/Violentmonkey and run a live batch smoke test.

## Recent Milestones
- **2026-12-20:** Patched `stv-unlock-helper.user.js` to query `#content-container .contentbox` exclusively and enforce `doneIds` filtering on `Build Queue` and `Start / Resume`; created initial git checkpoint.
- **2026-12-20:** Verified live unlock: solving Turnstile on `Ch. 373` (`910420923`, `19,860` chars) cleared the session so `Ch. 374` (`910510076`, `18,332` chars) loaded with `#captcha` count `0`.
- **2026-12-20:** Created `stv-unlock-helper.user.js` (zero-build ES6, `@grant none`, `stv_unlock_helper_v1` localStorage, draggable/collapsible panels, auto-pause on `#captcha`).
- **2026-12-20:** Scaffolded `D:\antigrav\Sangtacviet` workflow (`GEMINI.md`, `.antigravityignore`, `.geminiignore`, `scripts/map_repo.py`, `STATE.md`, `CODE_MAP.md`), ran `git init -b main`.

## Dead Ends & Gotchas (Do Not Repeat)
- **Cached TOC after unlock:** Unlocks apply immediately in the backend, but TOC `.vip` entries only flip to `.unvip` after clicking the TOC `Update` button; keep `doneIds` in `localStorage`.
- **Reader selector trap:** Bare `.contentbox` matches `2` elements (index `0` empty) and `#maincontent` does not exist; use `#content-container .contentbox` only.
- **Session-level Turnstile:** `#captcha` triggered once before clearing for the session (`Ch. 374` unlocked with `#captcha` count `0`); still auto-pause on `#captcha`, never bypass.
- **No DOM quota counter:** `sajax=readchapter` returned HTTP `200` (`text/html; charset=UTF-8`, empty preview) with no visible daily quota banner.

## Exact Next Steps
1. Install `stv-unlock-helper.user.js` in Tampermonkey/Violentmonkey, open `https://sangtacviet.app/truyen/qidian/1/1045953220/`, and click `Build Queue`.
2. Click `Start / Resume` to verify Turnstile pause/resume, `usedToday`/`doneIds` persistence, and TOC `Update` refresh.
