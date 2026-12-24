# Sangtacviet Chapter Unlock Helper

## Overview & Stack
Standalone single-file Tampermonkey/Violentmonkey userscript (`.user.js`) to queue and step through locked VIP chapters on `sangtacviet.app`, `sangtacviet.com`, and their subdomains (`*.sangtacviet.app`, `*.sangtacviet.com`) — auto-skipping non-numbered/author-note entries, tracking a configurable daily free unlock quota (default `100/day`), and auto-pausing on any Cloudflare Turnstile check.
- **Runtime:** Zero-build plain JavaScript (`stv-unlock-helper.user.js`; no Node or bundler).
- **Repo scripts:** Python 3 standard library only (`scripts/map_repo.py`, local-only `scripts/check_userscript.py`).
- **Scope:** Standalone repository; keep all paths repo-relative and do not modify sibling workspaces.

## Folder Map & Entry Points
- `stv-unlock-helper.user.js` — Single-file Tampermonkey/Violentmonkey userscript (TOC + Reader modes, quota/queue/Turnstile state machine).
- `.gitignore` — Blocks secrets (`.env`, `.env.*`, `*.pem`, `*.key`) and Python bytecode (`__pycache__/`, `*.pyc`).
- `.antigravityignore` / `.geminiignore` — AI tooling ignore rules.
- `scripts/map_repo.py` — Local stdlib repo indexer generating `CODE_MAP.md` (tracked in git for mobile reading).
- `scripts/check_userscript.py` — Local-only stdlib syntax/header/token checker (untracked via `.git/info/exclude`).
- `GEMINI.md` — Static project architecture, rules, and commands.
- `CODE_MAP.md` — Generated static symbol map (tracked in git for mobile reading).
- `STATE.md` — Live branch/counts/focus/next steps (`<= 80` lines, `<= 4.5 KB`).

## Project & Safety Rules
1. **No CAPTCHA / Turnstile bypass:** Never solve, click through, wait out, or bypass Cloudflare Turnstile or any anti-bot check. Auto-pause cleanly and prompt the user to complete it manually.
2. **Quota discipline:** Respect the configurable daily free unlock quota (default `100/day`) and persist progress locally with midnight rollover reset and multi-tab `storage` sync so reloads never lose state or re-spend quota.
3. **Author-note filtering:** Auto-skip non-numbered/author-note entries (entries not matching numbered chapter titles such as `Chương <N>`) so daily free unlocks go to real story chapters.
4. **No secrets in git:** Never store or commit cookies, session tokens, passwords, keys, or `.env*` files. Keep `.gitignore` tracked for secret/cache patterns and keep local-only workflow files (`STATE_ARCHIVE.md`, `scripts/check_userscript.py`) in `.git/info/exclude`.
5. **No extra dependencies:** Keep the userscript zero-build plain JS and repo scripts Python stdlib only.
6. **Continuity tracking:** Continuity files (`GEMINI.md`, `STATE.md`, `CODE_MAP.md`, `scripts/map_repo.py`) are intentionally tracked and pushed to GitHub for mobile reading—do not add them to `.gitignore` or `.git/info/exclude`.

## Quick Commands
```powershell
# Run userscript sanity/lexer check (from repo root)
python -B scripts/check_userscript.py

# Rebuild static symbol map (from repo root)
python -B scripts/map_repo.py

# Check CODE_MAP.md for drift
python -B scripts/map_repo.py --check
```
