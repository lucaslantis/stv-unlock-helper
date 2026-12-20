#!/usr/bin/env python3
"""Build or check a compact symbol index in CODE_MAP.md (stdlib-only).

Header format:
  > YYYY-MM-DD | branch@sha (dirty:N) | N files, X KB (~Y tok) | truncated:N fallback:N
- `truncated:N`: symbols/methods dropped beyond per-file/per-class caps.
- `fallback:N`: Python AST->regex fallbacks plus JS/TS/HTML/C-like spans that
  fell back to `name:L#` because brace balance or lexing was ambiguous.
"""

import argparse
import ast
import datetime
from html.parser import HTMLParser
import os
import re
import subprocess
import sys

MAX_SYMBOLS_PER_FILE = 65
MAX_METHODS_PER_CLASS = 12
MAX_TEST_PREVIEW = 6
WARN_MAX_KB = 8.0
SPLIT_HINT_KB = 15.0

TOOLING_FILES = {"scripts/map_repo.py", "scripts/peek.py"}
DIRTY_IGNORE_FILES = {"CODE_MAP.md", "STATE.md", "STATE_ARCHIVE.md"}

KEY_MANIFESTS = {
    "manifest.json",
    "package.json",
    "pyproject.toml",
    "netlify.toml",
    "manifest.webmanifest",
}

ALWAYS_SKIP_DIRS = {
    ".git",
    ".handoffs",
    "node_modules",
    ".venv",
    "venv",
    "env",
    "vendor",
    "dist",
    "build",
    "out",
    ".next",
    ".nuxt",
    ".svelte-kit",
    "target",
    "coverage",
    "__pycache__",
    ".cache",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".turbo",
}

ALWAYS_SKIP_FILES = {
    "CODE_MAP.md",
    ".antigravityignore",
    ".geminiignore",
    ".gitignore",
    ".eslintcache",
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "uv.lock",
    "poetry.lock",
    "Cargo.lock",
    "go.sum",
    "Gemfile.lock",
    "composer.lock",
}

BINARY_EXTS = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico",
    ".mp4", ".mp3", ".wav", ".ogg", ".webm",
    ".pdf", ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar",
    ".jar", ".apk", ".dex", ".class", ".so", ".dll", ".dylib", ".exe", ".bin",
    ".woff", ".woff2", ".ttf", ".eot", ".otf",
    ".pyc", ".pyo", ".pyd", ".db", ".sqlite", ".sqlite3", ".map",
}

CONTROL_KEYWORDS = {
    "if", "else", "elif", "for", "foreach", "while", "do", "switch", "case",
    "catch", "try", "finally", "return", "throw", "new", "typeof", "sizeof",
    "delete", "await", "yield", "import", "export", "from", "super", "this",
    "synchronized", "using", "lock", "fixed", "assert", "with", "function",
    "class", "struct", "enum", "interface", "var", "let", "const",
}

JS_REGEX_PREFIX_KEYWORDS = {
    "return", "throw", "case", "typeof", "void", "delete",
    "in", "of", "instanceof", "new", "yield", "await", "else", "do",
}
JS_REGEX_PAREN_KEYWORDS = {"if", "while", "for", "with"}

JS_TS_EXTS = {".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx"}
HTML_EXTS = {".html", ".htm"}
C_JVM_EXTS = {".java", ".kt", ".cs", ".c", ".h", ".cpp", ".hpp"}
CODE_EXTS = {".py", ".go", ".rs"} | JS_TS_EXTS | C_JVM_EXTS

JS_SCRIPT_TYPES = {"", "text/javascript", "application/javascript", "module"}

TEST_NAME_RE = re.compile(
    r"(?:\.(?:test|spec)\.[^.]+$|^test_.+\.py$|_test\.(?:py|go)$)",
    re.IGNORECASE,
)


def glob_to_regex(pat, anchored):
    """Compile a gitignore-style glob (supporting **, *, ?, [...]) into a regex."""
    i = 0
    n = len(pat)
    out = []
    while i < n:
        if pat[i : i + 3] == "**/":
            out.append("(?:.+/)?")
            i += 3
        elif pat[i : i + 3] == "/**" and i + 3 == n:
            out.append("(?:/.*)?")
            i += 3
        elif pat[i : i + 2] == "**":
            out.append(".*")
            i += 2
        elif pat[i] == "*":
            out.append("[^/]*")
            i += 1
        elif pat[i] == "?":
            out.append("[^/]")
            i += 1
        elif pat[i] == "[":
            j = pat.find("]", i + 1)
            if j != -1:
                inner = pat[i + 1 : j]
                if inner.startswith("!"):
                    inner = "^" + inner[1:]
                out.append("[" + inner + "]")
                i = j + 1
            else:
                out.append(r"\[")
                i += 1
        else:
            out.append(re.escape(pat[i]))
            i += 1
    body = "".join(out)
    prefix = "^" if anchored else "(?:^|/)"
    return re.compile(prefix + body + "(?:$|/)")


def load_ignore_rules(root_dir):
    """Load ignore rules from .gitignore, .antigravityignore, and .geminiignore."""
    rules = []
    seen_raw = set()
    for fname in (".gitignore", ".antigravityignore", ".geminiignore"):
        fpath = os.path.join(root_dir, fname)
        if not os.path.isfile(fpath):
            continue
        with open(fpath, "r", encoding="utf-8-sig", errors="replace") as fh:
            for raw_line in fh:
                line = raw_line.rstrip("\r\n").strip()
                if not line or line.startswith("#"):
                    continue
                if line.startswith("!"):
                    if (fname, line) not in seen_raw:
                        print(
                            f"[map_repo] Warning: skipping unsupported '!' negation rule in {fname}: {line}",
                            file=sys.stderr,
                        )
                        seen_raw.add((fname, line))
                    continue
                if line in seen_raw:
                    continue
                seen_raw.add(line)

                norm = line[1:] if line.startswith((r"\#", r"\!")) else line
                norm = norm.replace("\\", "/")
                dir_only = norm.endswith("/")
                if dir_only:
                    norm = norm.rstrip("/")
                if not norm:
                    continue
                anchored = norm.startswith("/") or ("/" in norm)
                norm = norm.lstrip("/")
                if not norm:
                    continue
                rules.append((glob_to_regex(norm, anchored), dir_only))
    return rules


def is_ignored(rel_posix, is_dir, rules):
    for regex, dir_only in rules:
        if dir_only and not is_dir:
            continue
        if regex.search(rel_posix):
            return True
    return False


def is_binary_file(fpath):
    low = fpath.lower()
    ext = os.path.splitext(low)[1]
    if ext in BINARY_EXTS or low.endswith((".min.js", ".min.css")):
        return True
    try:
        with open(fpath, "rb") as fh:
            chunk = fh.read(4096)
        return b"\x00" in chunk
    except OSError:
        return True


def is_test_file(rel_posix):
    base = os.path.basename(rel_posix)
    return bool(TEST_NAME_RE.search(base))


def run_git(root_dir, args):
    try:
        return subprocess.run(
            ["git", *args],
            cwd=root_dir,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None


def find_single_nested_git_child(root_dir, rules):
    git_children = []
    try:
        entries = sorted(os.listdir(root_dir))
    except OSError:
        return None
    for name in entries:
        if name in ALWAYS_SKIP_DIRS:
            continue
        full = os.path.join(root_dir, name)
        if not os.path.isdir(full):
            continue
        if is_ignored(name, True, rules):
            continue
        if os.path.exists(os.path.join(full, ".git")):
            git_children.append(name)
    if len(git_children) == 1:
        return git_children[0]
    return None


def get_git_state(root_dir, rules):
    """Return (state_label, is_git, nested_git_child)."""
    top = run_git(root_dir, ["rev-parse", "--show-toplevel"])
    if (
        top is None
        or top.returncode != 0
        or not top.stdout.strip()
        or os.path.normcase(os.path.abspath(top.stdout.strip()))
        != os.path.normcase(os.path.abspath(root_dir))
    ):
        nested = find_single_nested_git_child(root_dir, rules)
        return "non-git", False, nested

    branch_res = run_git(root_dir, ["rev-parse", "--abbrev-ref", "HEAD"])
    branch = branch_res.stdout.strip() if (branch_res and branch_res.returncode == 0) else "HEAD"
    if branch == "HEAD":
        branch = "detached"

    sha_res = run_git(root_dir, ["rev-parse", "--short", "HEAD"])
    sha = sha_res.stdout.strip() if (sha_res and sha_res.returncode == 0 and sha_res.stdout.strip()) else "unborn"

    status_res = run_git(root_dir, ["--no-optional-locks", "status", "--porcelain"])
    dirty = 0
    if status_res and status_res.returncode == 0:
        for line in status_res.stdout.splitlines():
            if not line.strip():
                continue
            path_part = line[3:].strip().replace("\\", "/")
            if " -> " in path_part:
                path_part = path_part.split(" -> ", 1)[1].strip()
            path_part = path_part.strip('"')
            if path_part in DIRTY_IGNORE_FILES:
                continue
            dirty += 1

    return f"{branch}@{sha} (dirty:{dirty})", True, None


def fmt_span(name, start_ln, end_ln):
    if end_ln is not None and end_ln >= start_ln:
        return f"{name}:{start_ln}-{end_ln}"
    return f"{name}:L{start_ln}"


def extract_python_symbols(src):
    """Return (items, truncated_count, fallback_count)."""
    try:
        tree = ast.parse(src)
    except SyntaxError:
        items = extract_python_regex_fallback(src)
        return items, 0, 1

    items = []
    truncated = 0
    for node in tree.body:
        if isinstance(node, ast.ClassDef):
            end_ln = getattr(node, "end_lineno", None)
            cls_label = fmt_span(node.name, node.lineno, end_ln)
            methods = [
                fmt_span(m.name, m.lineno, getattr(m, "end_lineno", None))
                for m in node.body
                if isinstance(m, (ast.FunctionDef, ast.AsyncFunctionDef))
            ]
            if methods:
                if len(methods) > MAX_METHODS_PER_CLASS:
                    extra = len(methods) - MAX_METHODS_PER_CLASS
                    truncated += extra
                    m_preview = ", ".join(methods[:MAX_METHODS_PER_CLASS]) + f", ... (+{extra})"
                else:
                    m_preview = ", ".join(methods)
                items.append(f"{cls_label} [{m_preview}]")
            else:
                items.append(cls_label)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            items.append(fmt_span(node.name, node.lineno, getattr(node, "end_lineno", None)))
    return items, truncated, 0


def extract_python_regex_fallback(src):
    items = []
    cls_re = re.compile(r"^class\s+([A-Za-z_]\w*)\b")
    fn_re = re.compile(r"^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(")
    for idx, line in enumerate(src.splitlines(), 1):
        m = cls_re.match(line)
        if m:
            items.append(f"{m.group(1)}:L{idx}")
            continue
        m = fn_re.match(line)
        if m and m.group(1) not in CONTROL_KEYWORDS:
            items.append(f"{m.group(1)}:L{idx}")
    return items


# --- Best-effort lexer and brace tracker for C-like / JS / HTML script code ---

def _prev_token_info(line, pos):
    """Return (prev_char, prev_word) immediately before pos on the same line."""
    j = pos - 1
    while j >= 0 and line[j] in " \t":
        j -= 1
    if j < 0:
        return "", ""
    ch = line[j]
    word = ""
    if ch.isalnum() or ch in "_$":
        k = j
        while k >= 0 and (line[k].isalnum() or line[k] in "_$"):
            k -= 1
        word = line[k + 1 : j + 1]
    return ch, word


def _paren_matches_control(line, slash_pos):
    """Return True if ')' immediately before slash_pos closes if/while/for/with(...)."""
    j = slash_pos - 1
    while j >= 0 and line[j] in " \t":
        j -= 1
    if j < 0 or line[j] != ")":
        return False
    depth = 0
    while j >= 0:
        ch = line[j]
        if ch == ")":
            depth += 1
        elif ch == "(":
            depth -= 1
            if depth == 0:
                _, word = _prev_token_info(line, j)
                return word in JS_REGEX_PAREN_KEYWORDS
        j -= 1
    return False


def _scan_js_regex(line, start):
    """Try to consume a JS regex literal /.../flags starting at line[start] == '/'.

    Returns (end_index_exclusive, ok).
    """
    n = len(line)
    i = start + 1
    in_class = False
    while i < n:
        c = line[i]
        if c == "\\":
            i += 2
            continue
        if not in_class and line[i : i + 2] in ("//", "/*"):
            return start, False
        if c == "[":
            in_class = True
        elif c == "]" and in_class:
            in_class = False
        elif c == "/" and not in_class:
            i += 1
            while i < n and line[i].isalpha():
                i += 1
            return i, True
        i += 1
    return n, False


def _is_rust_lifetime_or_char(line, pos):
    """Return True if line[pos] == \"'\" starts a Rust char literal, False for lifetime."""
    n = len(line)
    if pos + 2 < n and line[pos + 1] == "\\":
        # Escaped char literal like '\n', '\x41', '\u{...}'
        return True
    if pos + 2 < n and line[pos + 2] == "'":
        return True
    return False


def lex_code_lines(lines, lang):
    """Return list of (sanitized_code_line, line_ambiguous, brace_depth_start, brace_depth_end).

    Strips comments, string interiors, template literal interiors, and (for JS/TS)
    regex literals so regex symbol matching and brace tracking ignore non-code text.
    Marks line_ambiguous=True whenever strings, regexes, or template literals make
    brace balance uncertain.
    """
    is_js = lang in ("js", "html_js")
    is_go = lang == "go"
    is_rs = lang == "rs"
    is_cjvm = lang == "cjvm"

    state = "NORMAL"  # NORMAL, BLOCK_COMMENT, SINGLE_STR, DOUBLE_STR, BACKTICK
    # For JS template literals with ${...} nesting: stack of saved brace depths
    tmpl_brace_stack = []
    # For Rust raw strings r#"..."#: number of '#'
    rust_raw_hashes = -1
    # For C# verbatim @"..." or C++ R"(...)"
    verbatim_quote = False
    cpp_raw_delim = None

    depth = 0
    out = []

    for line in lines:
        n = len(line)
        i = 0
        buf = []
        ambiguous = False
        depth_start = depth

        while i < n:
            c = line[i]
            nxt = line[i + 1] if i + 1 < n else ""

            if state == "BLOCK_COMMENT":
                if c == "*" and nxt == "/":
                    buf.append("  ")
                    i += 2
                    state = "NORMAL"
                else:
                    buf.append(" ")
                    i += 1
                continue

            if state == "SINGLE_STR":
                if c == "\\" and not verbatim_quote:
                    buf.append("  ")
                    i += 2
                    continue
                if c == "'":
                    buf.append(" ")
                    i += 1
                    state = "NORMAL"
                else:
                    buf.append(" ")
                    i += 1
                continue

            if state == "DOUBLE_STR":
                if cpp_raw_delim is not None:
                    end_tok = ")" + cpp_raw_delim + '"'
                    if line.startswith(end_tok, i):
                        buf.append(" " * len(end_tok))
                        i += len(end_tok)
                        cpp_raw_delim = None
                        state = "NORMAL"
                    else:
                        buf.append(" ")
                        i += 1
                    continue
                if is_rs and rust_raw_hashes >= 0 and c == '"':
                    hashes = "#" * rust_raw_hashes
                    if hashes == "" or line.startswith(hashes, i + 1):
                        buf.append(" " * (1 + rust_raw_hashes))
                        i += 1 + rust_raw_hashes
                        rust_raw_hashes = -1
                        state = "NORMAL"
                    else:
                        buf.append(" ")
                        i += 1
                    continue
                if verbatim_quote:
                    if c == '"':
                        if nxt == '"':
                            buf.append("  ")
                            i += 2
                        else:
                            buf.append(" ")
                            i += 1
                            verbatim_quote = False
                            state = "NORMAL"
                    else:
                        buf.append(" ")
                        i += 1
                    continue
                if c == "\\":
                    buf.append("  ")
                    i += 2
                    continue
                if c == '"':
                    buf.append(" ")
                    i += 1
                    state = "NORMAL"
                else:
                    buf.append(" ")
                    i += 1
                continue

            if state == "BACKTICK":
                if is_go:
                    if c == "`":
                        buf.append(" ")
                        i += 1
                        state = "NORMAL"
                    else:
                        buf.append(" ")
                        i += 1
                    continue
                # JS template literal
                if c == "\\":
                    buf.append("  ")
                    i += 2
                    continue
                if c == "`":
                    buf.append(" ")
                    i += 1
                    state = "NORMAL"
                elif c == "$" and nxt == "{":
                    # Track interpolation braces; mark ambiguous if braces inside
                    # template expressions get complex.
                    tmpl_brace_stack.append(depth)
                    depth += 1
                    buf.append("  ")
                    i += 2
                    state = "NORMAL"
                else:
                    buf.append(" ")
                    i += 1
                continue

            # NORMAL state
            if c == "/" and nxt == "/":
                buf.append(" " * (n - i))
                break
            if c == "/" and nxt == "*":
                buf.append("  ")
                i += 2
                state = "BLOCK_COMMENT"
                continue

            if is_js and c == "/":
                prev_ch, prev_word = _prev_token_info(line, i)
                # Clear regex prefix tokens vs ambiguous ')' vs division
                if (
                    prev_ch in ("", "(", "[", "{", ",", ";", ":", "=", "!", "&", "|", "?", "+", "-", "*", "%", "^", "~", "<", ">")
                    or prev_word in JS_REGEX_PREFIX_KEYWORDS
                ):
                    end_idx, ok = _scan_js_regex(line, i)
                    if ok:
                        buf.append(" " * (end_idx - i))
                        i = end_idx
                        continue
                    ambiguous = True
                    buf.append(" " * (n - i))
                    break
                if prev_ch == ")" and _paren_matches_control(line, i):
                    end_idx, ok = _scan_js_regex(line, i)
                    if ok:
                        buf.append(" " * (end_idx - i))
                        i = end_idx
                        continue
                buf.append(c)
                i += 1
                continue

            if is_rs and c == "r" and nxt in ('"', "#"):
                j = i + 1
                while j < n and line[j] == "#":
                    j += 1
                if j < n and line[j] == '"':
                    rust_raw_hashes = j - (i + 1)
                    buf.append(" " * (j + 1 - i))
                    i = j + 1
                    state = "DOUBLE_STR"
                    continue

            if is_cjvm and c == "@" and nxt == '"':
                verbatim_quote = True
                buf.append("  ")
                i += 2
                state = "DOUBLE_STR"
                continue

            if is_cjvm and c == "R" and nxt == '"':
                paren = line.find("(", i + 2)
                if paren != -1:
                    cpp_raw_delim = line[i + 2 : paren]
                    buf.append(" " * (paren + 1 - i))
                    i = paren + 1
                    state = "DOUBLE_STR"
                    continue

            if c == "'":
                if is_rs and not _is_rust_lifetime_or_char(line, i):
                    buf.append(c)
                    i += 1
                    continue
                buf.append(" ")
                i += 1
                state = "SINGLE_STR"
                continue

            if c == '"':
                rust_raw_hashes = -1
                buf.append(" ")
                i += 1
                state = "DOUBLE_STR"
                continue

            if c == "`" and (is_js or is_go):
                buf.append(" ")
                i += 1
                state = "BACKTICK"
                continue

            if c == "{":
                depth += 1
                buf.append(c)
                i += 1
                continue

            if c == "}":
                depth -= 1
                if tmpl_brace_stack and depth == tmpl_brace_stack[-1]:
                    # Returning from JS template ${...} into template literal body
                    buf.append(" ")
                    i += 1
                    tmpl_brace_stack.pop()
                    state = "BACKTICK"
                    continue
                if depth < 0:
                    ambiguous = True
                    depth = 0
                buf.append(c)
                i += 1
                continue

            buf.append(c)
            i += 1

        # Unclosed single/double quote on same line without escaping is suspicious in JS/C-like
        if state in ("SINGLE_STR",):
            ambiguous = True
            state = "NORMAL"
        elif state == "DOUBLE_STR" and not verbatim_quote and cpp_raw_delim is None and rust_raw_hashes < 0:
            ambiguous = True
            state = "NORMAL"
        elif state == "BACKTICK" and is_js:
            # Multiline template literal is legal, but if it contains quotes/braces later,
            # our lexer tracks it; still fine unless EOF ends inside template.
            pass

        out.append(("".join(buf), ambiguous, depth_start, depth))

    # If file ends inside unclosed comment/string/template/brace, flag last line ambiguous
    if out and (state != "NORMAL" or depth != 0 or tmpl_brace_stack):
        s_line, _, ds, de = out[-1]
        out[-1] = (s_line, True, ds, de)

    return out


NEW_DECL_START_RE = re.compile(
    r"^(?:export\s+|default\s+|abstract\s+|async\s+|pub(?:\([^)]*\))?\s+|"
    r"function\b|class\b|interface\b|type\b|enum\b|const\s|let\s|var\s|"
    r"func\b|fn\b|struct\b|trait\b|impl\b|module\.exports\b|exports\.)"
)


def find_brace_span(lexed, start_idx, max_header_lines=6):
    """Find (start_line, end_line) 1-based for block starting at start_idx.

    Returns:
      ("span", (start_line, end_line)) on clean match,
      ("none", start_line) when declaration has no block body (e.g. single-line arrow/prototype),
      ("ambiguous", start_line) when brace balance is ambiguous or unclosed.
    """
    n = len(lexed)
    open_idx = None
    open_col = None
    paren_depth = 0
    saw_paren = False
    saw_colon_type = False
    type_brace_depth = 0
    prev_nonspace = ""

    limit = min(n, start_idx + max_header_lines)
    for i in range(start_idx, limit):
        code, amb, _, _ = lexed[i]
        if amb:
            return ("ambiguous", start_idx + 1)
        if i > start_idx and paren_depth == 0 and type_brace_depth == 0 and NEW_DECL_START_RE.match(code):
            return ("none", start_idx + 1)
        col = 0
        line_len = len(code)
        while col < line_len:
            ch = code[col]
            if type_brace_depth > 0:
                if ch == "{":
                    type_brace_depth += 1
                elif ch == "}":
                    type_brace_depth -= 1
                    if type_brace_depth == 0:
                        saw_colon_type = False
                if ch not in " \t":
                    prev_nonspace = ch
                col += 1
                continue

            if ch == "(":
                paren_depth += 1
                saw_paren = True
            elif ch == ")":
                if paren_depth > 0:
                    paren_depth -= 1
            elif paren_depth == 0:
                if ch == "=" and col + 1 < line_len and code[col + 1] == ">":
                    saw_colon_type = False
                    prev_nonspace = ">"
                    col += 2
                    continue
                if ch == ":" and code[col : col + 2] != "::" and (col == 0 or code[col - 1] != ":"):
                    if saw_paren:
                        saw_colon_type = True
                elif ch == "{":
                    if saw_colon_type and prev_nonspace in (":", "<", "|", "&"):
                        type_brace_depth = 1
                        prev_nonspace = ch
                        col += 1
                        continue
                    open_idx = i
                    open_col = col
                    break
                elif ch == ";":
                    return ("none", start_idx + 1)
            if ch not in " \t":
                prev_nonspace = ch
            col += 1
        if open_idx is not None:
            break
        # If header line has '=>' expression body (non-empty after '=>' and not starting with '{')
        if paren_depth == 0 and type_brace_depth == 0 and "=>" in code:
            after_arrow = code[code.rfind("=>") + 2 :].strip()
            if after_arrow and not after_arrow.startswith("{"):
                return ("none", start_idx + 1)

    if open_idx is None:
        return ("none", start_idx + 1)

    depth = 0
    saw_ambiguous = False
    for i in range(open_idx, n):
        code, amb, _, _ = lexed[i]
        if amb:
            saw_ambiguous = True
        start_c = open_col if i == open_idx else 0
        for ch in code[start_c:]:
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    if saw_ambiguous:
                        return ("ambiguous", start_idx + 1)
                    if i >= start_idx:
                        return ("span", (start_idx + 1, i + 1))
                    return ("ambiguous", start_idx + 1)

    return ("ambiguous", start_idx + 1)


def _format_regex_symbol(name, lexed, idx, line_offset=0):
    kind, val = find_brace_span(lexed, idx)
    if kind == "span":
        s, e = val
        return f"{name}:{s + line_offset}-{e + line_offset}", 0
    if kind == "ambiguous":
        return f"{name}:L{val + line_offset}", 1
    return f"{name}:L{val + line_offset}", 0


# JS/TS patterns:
# - JS_ARROW_RE restricted to col-0 / export (no leading [ \t]*)
JS_TYPE_RE = re.compile(
    r"^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(class|interface|type|enum)\s+([A-Za-z_$][\w$]*)\b"
)
JS_FN_RE = re.compile(
    r"^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\("
)
JS_EXPORT_DEFAULT_FN_RE = re.compile(
    r"^export\s+default\s+(?:async\s+)?(function|class)\s*(?:\*|([A-Za-z_$][\w$]*))?\s*(?:\(|<|\{|$)"
)
JS_ARROW_RE = re.compile(
    r"^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:<[^>]*>\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::\s*[^=]+?)?\s*=>"
)
JS_CJS_NAMED_RE = re.compile(
    r"^(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|class\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>|\{)"
)
JS_CJS_ROOT_RE = re.compile(
    r"^module\.exports\s*=\s*(?:async\s+)?(?:function\s*\*?\s*([A-Za-z_$][\w$]*)?\s*\(|class\s+([A-Za-z_$][\w$]*)?|(\{))"
)

GO_TYPE_RE = re.compile(r"^[ \t]*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b")
GO_FN_RE = re.compile(r"^[ \t]*func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]+\])?\s*\(")

RS_TYPE_RE = re.compile(r"^[ \t]*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)\b")
RS_IMPL_RE = re.compile(
    r"^[ \t]*impl(?:\s*<[^>]*>)?\s+(?:[A-Za-z_][\w:<>]*\s+for\s+)?([A-Za-z_][\w:]*)"
)
RS_FN_RE = re.compile(
    r"^[ \t]*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:const\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)\b"
)

CJVM_TYPE_RE = re.compile(
    r"^[ \t]*(?:public|private|protected|internal|static|final|abstract|sealed|open|data|record|\s)*"
    r"(?:class|interface|enum|struct|object|record)\s+([A-Za-z_]\w*)\b"
)
KT_FN_RE = re.compile(
    r"^[ \t]*(?:public|private|protected|internal|override|suspend|inline|\s)*fun\s+(?:<[^>]+>\s*)?([A-Za-z_]\w*)\s*\("
)
# Allow Allman braces (opening '{' on same OR following line; never require '{' on same line)
CJVM_FN_RE = re.compile(
    r"^[ \t]*(?:(?:public|private|protected|internal|static|final|virtual|override|abstract|synchronized|inline|constexpr|extern|async)\s+)*"
    r"(?:[\w:<>\[\]*&?,]+\s+)+([A-Za-z_~]\w*)\s*\([^;]*\)\s*(?:const\s*)?(?:override\s*)?(?:final\s*)?(?:noexcept\s*)?(?:throws\s+[\w.,\s]+)?\s*(?:\{|$)"
)


def _next_line_starts_brace(lexed, idx):
    """Return True if the line at idx ends with '{' or the next non-blank code line starts with '{'."""
    if "{" in lexed[idx][0]:
        return True
    for j in range(idx + 1, min(len(lexed), idx + 3)):
        s = lexed[j][0].strip()
        if not s:
            continue
        return s.startswith("{")
    return False


JS_IIFE_FN_RE = re.compile(
    r"^[ \t]+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\("
)


def _extract_js_symbols(src, line_offset=0):
    """Extract JS/TS symbols from source text. Returns (items, fallback_count)."""
    raw_lines = src.splitlines()
    if not raw_lines:
        return [], 0

    lexed = lex_code_lines(raw_lines, "js")
    items = []
    fallbacks = 0

    for idx, _line in enumerate(raw_lines):
        code = lexed[idx][0]
        if not code.strip():
            continue

        m = JS_TYPE_RE.match(code)
        if m:
            kind_kw, sym = m.group(1), m.group(2)
            if kind_kw == "type":
                items.append(f"{sym}:L{idx + 1 + line_offset}")
            else:
                label, fb = _format_regex_symbol(sym, lexed, idx, line_offset)
                items.append(label)
                fallbacks += fb
            continue

        m = JS_FN_RE.match(code)
        if m and m.group(1) not in CONTROL_KEYWORDS:
            label, fb = _format_regex_symbol(m.group(1), lexed, idx, line_offset)
            items.append(label)
            fallbacks += fb
            continue

        m = JS_EXPORT_DEFAULT_FN_RE.match(code)
        if m:
            sym = m.group(2) or "default"
            label, fb = _format_regex_symbol(sym, lexed, idx, line_offset)
            items.append(label)
            fallbacks += fb
            continue

        m = JS_ARROW_RE.match(code)
        if m and m.group(1) not in CONTROL_KEYWORDS:
            label, fb = _format_regex_symbol(m.group(1), lexed, idx, line_offset)
            items.append(label)
            fallbacks += fb
            continue

        m = JS_CJS_NAMED_RE.match(code)
        if m and m.group(1) not in CONTROL_KEYWORDS:
            label, fb = _format_regex_symbol(m.group(1), lexed, idx, line_offset)
            items.append(label)
            fallbacks += fb
            continue

        m = JS_CJS_ROOT_RE.match(code)
        if m:
            sym = m.group(1) or m.group(2) or "module.exports"
            label, fb = _format_regex_symbol(sym, lexed, idx, line_offset)
            items.append(label)
            fallbacks += fb
            continue

    # Fallback for IIFE-wrapped scripts (e.g. content scripts): if col-0 finds
    # nothing, capture `function` declarations at brace depth 1 (keeps arrows strict).
    if not items:
        for idx, _line in enumerate(raw_lines):
            code, _, depth_start, _ = lexed[idx]
            if not code.strip() or depth_start != 1:
                continue
            m = JS_IIFE_FN_RE.match(code)
            if m and m.group(1) not in CONTROL_KEYWORDS:
                label, fb = _format_regex_symbol(m.group(1), lexed, idx, line_offset)
                items.append(label)
                fallbacks += fb

    return items, fallbacks


def extract_regex_symbols(src, ext):
    """Extract symbols for non-Python code files. Returns (items, fallback_count)."""
    if ext in JS_TS_EXTS:
        return _extract_js_symbols(src, line_offset=0)

    raw_lines = src.splitlines()
    if not raw_lines:
        return [], 0

    lang = "go" if ext == ".go" else ("rs" if ext == ".rs" else "cjvm")
    lexed = lex_code_lines(raw_lines, lang)
    items = []
    fallbacks = 0

    # Track owning Rust impl block: list of (target_type, end_line_1based)
    rust_impl_stack = []

    for idx, _line in enumerate(raw_lines):
        line_no = idx + 1
        code = lexed[idx][0]
        if not code.strip():
            continue

        if ext == ".rs":
            while rust_impl_stack and line_no > rust_impl_stack[-1][1]:
                rust_impl_stack.pop()

        if ext == ".go":
            m = GO_TYPE_RE.match(code)
            if m:
                label, fb = _format_regex_symbol(m.group(1), lexed, idx)
                items.append(label)
                fallbacks += fb
                continue
            m = GO_FN_RE.match(code)
            if m and m.group(1) not in CONTROL_KEYWORDS:
                label, fb = _format_regex_symbol(m.group(1), lexed, idx)
                items.append(label)
                fallbacks += fb

        elif ext == ".rs":
            m = RS_IMPL_RE.match(code)
            if m and not code.lstrip().startswith(("struct", "enum", "trait", "fn")):
                target_type = m.group(1).split("::")[-1]
                kind, val = find_brace_span(lexed, idx)
                if kind == "span":
                    rust_impl_stack.append((target_type, val[1]))
                continue
            m = RS_TYPE_RE.match(code)
            if m:
                label, fb = _format_regex_symbol(m.group(1), lexed, idx)
                items.append(label)
                fallbacks += fb
                continue
            m = RS_FN_RE.match(code)
            if m and m.group(1) not in CONTROL_KEYWORDS:
                sym = m.group(1)
                if rust_impl_stack:
                    sym = f"{rust_impl_stack[-1][0]}::{sym}"
                label, fb = _format_regex_symbol(sym, lexed, idx)
                items.append(label)
                fallbacks += fb

        elif ext in C_JVM_EXTS:
            m = CJVM_TYPE_RE.match(code)
            if m:
                # Ignore forward declarations ending with ';'
                if not code.rstrip().endswith(";"):
                    label, fb = _format_regex_symbol(m.group(1), lexed, idx)
                    items.append(label)
                    fallbacks += fb
                continue
            if ext == ".kt":
                m = KT_FN_RE.match(code)
                if m and m.group(1) not in CONTROL_KEYWORDS:
                    label, fb = _format_regex_symbol(m.group(1), lexed, idx)
                    items.append(label)
                    fallbacks += fb
            else:
                m = CJVM_FN_RE.match(code)
                if m and m.group(1) not in CONTROL_KEYWORDS and _next_line_starts_brace(lexed, idx):
                    label, fb = _format_regex_symbol(m.group(1), lexed, idx)
                    items.append(label)
                    fallbacks += fb

    return items, fallbacks


class _InlineScriptCollector(HTMLParser):
    """Collect inline <script> blocks with exact 1-based start line offsets."""

    def __init__(self, src):
        super().__init__(convert_charrefs=False)
        self._line_offsets = [0]
        pos = 0
        for ln in src.splitlines(keepends=True):
            pos += len(ln)
            self._line_offsets.append(pos)
        self.src = src
        self.in_script = False
        self.body_start_line = 0
        self.body_start_idx = 0
        self.blocks = []

    def _offset_of(self, line_no, col):
        return self._line_offsets[line_no - 1] + col

    def handle_starttag(self, tag, attrs):
        if tag.lower() != "script" or self.in_script:
            return
        attr_map = {k.lower(): (v or "").strip() for k, v in attrs}
        if "src" in attr_map:
            return
        stype = attr_map.get("type", "").split(";", 1)[0].strip().lower()
        if stype not in JS_SCRIPT_TYPES:
            return
        tag_text = self.get_starttag_text() or ""
        line_no, col = self.getpos()
        start_idx = self._offset_of(line_no, col) + len(tag_text)
        self.in_script = True
        self.body_start_idx = start_idx
        self.body_start_line = line_no + tag_text.count("\n")

    def handle_endtag(self, tag):
        if tag.lower() != "script" or not self.in_script:
            return
        line_no, col = self.getpos()
        end_idx = self._offset_of(line_no, col)
        body = self.src[self.body_start_idx:end_idx]
        self.blocks.append((body, self.body_start_line))
        self.in_script = False


def _dedent_preserve_lines(text):
    """Remove minimum common leading indentation across top-level JS code lines.

    Lexes the raw <script> body first so col-0 lines inside multiline template
    literals or block comments, as well as inline text on the <script> opening
    line, cannot force min_indent to 0.
    """
    lines = [ln.expandtabs(4) for ln in text.splitlines()]
    if not lines:
        return text
    lexed = lex_code_lines(lines, "js")
    min_indent = None
    for idx, ln in enumerate(lines):
        if idx == 0 and ln.strip():
            continue
        code, _, depth_start, _ = lexed[idx]
        if depth_start != 0 or not code.strip():
            continue
        ln_indent = len(ln) - len(ln.lstrip(" "))
        code_indent = len(code) - len(code.lstrip(" "))
        if ln_indent != code_indent:
            continue
        if min_indent is None or ln_indent < min_indent:
            min_indent = ln_indent
    if not min_indent:
        return "\n".join(lines)
    prefix = " " * min_indent
    out = []
    for idx, ln in enumerate(lines):
        if idx == 0 and ln.strip():
            out.append(ln.lstrip(" "))
        elif ln.startswith(prefix):
            out.append(ln[min_indent:])
        else:
            out.append(ln)
    return "\n".join(out)


def extract_html_script_symbols(src):
    """Extract symbols from inline <script> blocks inside an HTML file."""
    parser = _InlineScriptCollector(src)
    try:
        parser.feed(src)
        parser.close()
    except Exception:
        return [], 0

    all_items = []
    total_fb = 0
    for body, start_line in parser.blocks:
        if not body.strip():
            continue
        dedented = _dedent_preserve_lines(body)
        # Body begins at start_line (1-based), so line 1 of body maps to start_line
        items, fb = _extract_js_symbols(dedented, line_offset=start_line - 1)
        all_items.extend(items)
        total_fb += fb
    return all_items, total_fb


def count_lines(src):
    if not src:
        return 0
    return src.count("\n") + (0 if src.endswith("\n") else 1)


def _cap_symbols(symbols):
    if len(symbols) > MAX_SYMBOLS_PER_FILE:
        extra = len(symbols) - MAX_SYMBOLS_PER_FILE
        return symbols[:MAX_SYMBOLS_PER_FILE] + [f"... (+{extra})"], extra
    return symbols, 0


def _collect_repo_data(root_dir):
    rules = load_ignore_rules(root_dir)
    git_state, is_git, nested_git_child = get_git_state(root_dir, rules)

    symbol_entries = []      # (rel_f, loc, tag, summary)
    manifest_entries = []    # (rel_f, loc)
    tooling_entries = []     # rel_f
    fallback_code = []       # (rel_f, loc)
    test_files = []          # rel_f

    total_truncated = 0
    total_fallbacks = 0

    for cur_root, dirs, files in os.walk(root_dir):
        kept_dirs = []
        for d in sorted(dirs):
            if d in ALWAYS_SKIP_DIRS:
                continue
            rel_d = os.path.relpath(os.path.join(cur_root, d), root_dir).replace("\\", "/")
            if is_ignored(rel_d, True, rules):
                continue
            kept_dirs.append(d)
        dirs[:] = kept_dirs

        for fname in sorted(files):
            if fname in ALWAYS_SKIP_FILES:
                continue
            fpath = os.path.join(cur_root, fname)
            rel_f = os.path.relpath(fpath, root_dir).replace("\\", "/")
            if is_ignored(rel_f, False, rules) or is_binary_file(fpath):
                continue

            if rel_f in TOOLING_FILES or rel_f.endswith(("/scripts/map_repo.py", "/scripts/peek.py")):
                tooling_entries.append(rel_f)
                continue

            low_name = fname.lower()
            ext = os.path.splitext(low_name)[1]

            if low_name in KEY_MANIFESTS:
                try:
                    with open(fpath, "r", encoding="utf-8-sig", errors="replace") as fh:
                        src = fh.read()
                except OSError:
                    continue
                manifest_entries.append((rel_f, count_lines(src)))
                continue

            if ext in CODE_EXTS and is_test_file(rel_f):
                test_files.append(rel_f)
                continue

            if ext in HTML_EXTS:
                try:
                    with open(fpath, "r", encoding="utf-8-sig", errors="replace") as fh:
                        src = fh.read()
                except OSError:
                    continue
                if "<script" not in src.lower():
                    continue
                symbols, fb = extract_html_script_symbols(src)
                if symbols:
                    total_fallbacks += fb
                    capped, trunc = _cap_symbols(symbols)
                    total_truncated += trunc
                    symbol_entries.append((rel_f, count_lines(src), " [<script>]", ", ".join(capped)))
                continue

            if ext not in CODE_EXTS:
                continue

            try:
                with open(fpath, "r", encoding="utf-8-sig", errors="replace") as fh:
                    src = fh.read()
            except OSError:
                continue

            if not src.strip():
                continue

            loc = count_lines(src)
            if ext == ".py":
                symbols, trunc, fb = extract_python_symbols(src)
                total_truncated += trunc
                total_fallbacks += fb
            else:
                symbols, fb = extract_regex_symbols(src, ext)
                total_fallbacks += fb

            if symbols:
                capped, trunc = _cap_symbols(symbols)
                total_truncated += trunc
                symbol_entries.append((rel_f, loc, "", ", ".join(capped)))
            else:
                fallback_code.append((rel_f, loc))

    symbol_entries.sort(key=lambda item: item[0])
    manifest_entries.sort(key=lambda item: item[0])
    tooling_entries.sort()
    fallback_code.sort(key=lambda item: item[0])
    test_files.sort()

    indexed_files = set()
    indexed_files.update(r for r, _, _, _ in symbol_entries)
    indexed_files.update(r for r, _ in manifest_entries)
    indexed_files.update(tooling_entries)
    indexed_files.update(r for r, _ in fallback_code)
    indexed_files.update(test_files)

    return {
        "git_state": git_state,
        "is_git": is_git,
        "nested_git_child": nested_git_child,
        "symbol_entries": symbol_entries,
        "manifest_entries": manifest_entries,
        "tooling_entries": tooling_entries,
        "fallback_code": fallback_code,
        "test_files": test_files,
        "indexed_files": indexed_files,
        "total_truncated": total_truncated,
        "total_fallbacks": total_fallbacks,
    }


def _render_body(data):
    lines = []
    for rel_f, loc, tag, summary in data["symbol_entries"]:
        lines.append(f"- `{rel_f}` ({loc}L){tag}: {summary}")
    for rel_f, loc in data["manifest_entries"]:
        lines.append(f"- `{rel_f}` ({loc}L)")
    if data["tooling_entries"]:
        listed = ", ".join(f"`{p}`" for p in data["tooling_entries"])
        lines.append(f"- Tooling: {listed}")
    if data["fallback_code"]:
        listed = ", ".join(f"`{p}` ({loc}L)" for p, loc in data["fallback_code"])
        lines.append(f"- No top-level defs: {listed}")
    if data["test_files"]:
        tf = data["test_files"]
        preview = ", ".join(f"`{p}`" for p in tf[:MAX_TEST_PREVIEW])
        if len(tf) > MAX_TEST_PREVIEW:
            preview += f", ... (+{len(tf) - MAX_TEST_PREVIEW})"
        lines.append(f"- Tests ({len(tf)}): {preview}")
    if not lines:
        lines.append("_No indexed source files found._")
    return lines


def render_code_map(data, today=None):
    if today is None:
        today = datetime.date.today().isoformat()
    body_lines = _render_body(data)
    n_files = len(data["indexed_files"])
    trunc = data["total_truncated"]
    fb = data["total_fallbacks"]
    git_state = data["git_state"]

    kb_str = "0.0"
    tok = 0
    content = ""
    # Converge header byte/token estimate against final rendered output
    for _ in range(4):
        header = (
            f"> {today} | {git_state} | {n_files} files, {kb_str} KB (~{tok} tok) "
            f"| truncated:{trunc} fallback:{fb}"
        )
        content = "\n".join(["# Code Map", "", header, "", *body_lines, ""])
        byte_len = len(content.encode("utf-8"))
        new_kb_str = f"{byte_len / 1024.0:.1f}"
        new_tok = (len(content) + 3) // 4
        if new_kb_str == kb_str and new_tok == tok:
            break
        kb_str = new_kb_str
        tok = new_tok

    line_count = content.count("\n")
    byte_len = len(content.encode("utf-8"))
    return content, line_count, byte_len, tok


def _parse_existing_code_map(text):
    """Extract (git_state, indexed_files, body_lines) from an existing CODE_MAP.md."""
    lines = text.splitlines()
    git_state = None
    body_lines = []
    for ln in lines:
        if ln.startswith("> ") and "|" in ln and git_state is None:
            parts = [p.strip() for p in ln[2:].split("|")]
            if len(parts) >= 2:
                git_state = parts[1]
            continue
        if ln.startswith("- ") or ln == "_No indexed source files found._":
            body_lines.append(ln)

    files = set()
    for ln in body_lines:
        if ln.startswith("- Tooling:") or ln.startswith("- No top-level defs:") or ln.startswith("- Tests ("):
            # Skip truncated preview ellipses
            for m in re.finditer(r"`([^`]+)`", ln):
                files.add(m.group(1))
        else:
            m = re.match(r"^- `([^`]+)`", ln)
            if m:
                files.add(m.group(1))
    return git_state, files, body_lines


def check_code_map(root_dir):
    root_dir = os.path.abspath(root_dir)
    if not os.path.isdir(root_dir):
        print(f"[map_repo] ERROR: directory not found: {root_dir}", file=sys.stderr)
        return 1

    map_path = os.path.join(root_dir, "CODE_MAP.md")
    if not os.path.isfile(map_path):
        print(f"[map_repo] DRIFT: CODE_MAP.md missing in {root_dir}", file=sys.stderr)
        return 1

    data = _collect_repo_data(root_dir)
    if data["nested_git_child"]:
        child_path = os.path.join(root_dir, data["nested_git_child"])
        print(
            f"[map_repo] WARNING: '{root_dir}' has no .git/, but single child "
            f"'{data['nested_git_child']}' does. Re-run from '{child_path}'?",
            file=sys.stderr,
        )

    with open(map_path, "r", encoding="utf-8-sig", errors="replace") as fh:
        existing_text = fh.read()
    old_git_state, old_files, old_body = _parse_existing_code_map(existing_text)
    new_files = data["indexed_files"]
    new_body = _render_body(data)

    reasons = []
    if data["is_git"] and old_git_state != data["git_state"]:
        reasons.append(f"git state changed: '{old_git_state}' -> '{data['git_state']}'")

    # When tests are preview-capped, compare non-test file set directly
    test_preview_capped = len(data["test_files"]) > MAX_TEST_PREVIEW
    if test_preview_capped:
        old_cmp = {p for p in old_files if not is_test_file(p)}
        new_cmp = {p for p in new_files if not is_test_file(p)}
    else:
        old_cmp = old_files
        new_cmp = new_files

    added = sorted(new_cmp - old_cmp)
    removed = sorted(old_cmp - new_cmp)
    if added:
        reasons.append(f"added files ({len(added)}): {', '.join(added[:8])}")
    if removed:
        reasons.append(f"removed files ({len(removed)}): {', '.join(removed[:8])}")

    if not reasons and old_body != new_body:
        reasons.append("indexed content changed")

    if reasons:
        print(f"[map_repo] DRIFT: {'; '.join(reasons)}", file=sys.stderr)
        return 1

    print(f"[map_repo] OK: CODE_MAP.md is up to date ({data['git_state']}, {len(new_files)} files).")
    return 0


def emit_audit_and_warnings(data, root_dir, line_count, byte_len, est_tok, stream):
    size_kb = byte_len / 1024.0
    print(
        f"[map_repo] {len(data['indexed_files'])} files, {line_count} lines, "
        f"{size_kb:.2f} KB (~{est_tok} tok), git: {data['git_state']}, "
        f"truncated:{data['total_truncated']} fallback:{data['total_fallbacks']}",
        file=stream,
    )
    if data["nested_git_child"]:
        child_path = os.path.join(root_dir, data["nested_git_child"])
        print(
            f"[map_repo] WARNING: '{root_dir}' has no .git/, but single child "
            f"'{data['nested_git_child']}' does. Re-run from '{child_path}'?",
            file=sys.stderr,
        )
    if size_kb > SPLIT_HINT_KB:
        print(
            f"[map_repo] WARNING: CODE_MAP.md is {size_kb:.1f} KB (>{SPLIT_HINT_KB:.0f} KB). "
            f"Split per package/subsystem or add noisy paths to ignore files.",
            file=sys.stderr,
        )
    elif size_kb > WARN_MAX_KB:
        print(
            f"[map_repo] WARNING: CODE_MAP.md is {size_kb:.1f} KB (>{WARN_MAX_KB:.0f} KB / ~2k tok). "
            f"Add noisy paths to .antigravityignore / .geminiignore / .gitignore and re-run.",
            file=sys.stderr,
        )


def build_code_map(root_dir, stdout_only=False):
    root_dir = os.path.abspath(root_dir)
    if not os.path.isdir(root_dir):
        print(f"[map_repo] ERROR: directory not found: {root_dir}", file=sys.stderr)
        return 1

    data = _collect_repo_data(root_dir)
    content, line_count, byte_len, est_tok = render_code_map(data)

    if stdout_only:
        sys.stdout.write(content)
        emit_audit_and_warnings(data, root_dir, line_count, byte_len, est_tok, sys.stderr)
        return 0

    out_path = os.path.join(root_dir, "CODE_MAP.md")
    with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(content)
    emit_audit_and_warnings(data, root_dir, line_count, byte_len, est_tok, sys.stdout)
    return 0


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description="Build or verify a compact symbol index in CODE_MAP.md (stdlib-only)."
    )
    parser.add_argument(
        "target",
        nargs="?",
        default=os.getcwd(),
        help="Repository root directory (default: current working directory).",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Exit non-zero if existing CODE_MAP.md drifted (git state or tracked file set).",
    )
    parser.add_argument(
        "--stdout",
        action="store_true",
        help="Dry-run: print generated CODE_MAP.md to stdout without writing files.",
    )
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    if args.check and args.stdout:
        print("[map_repo] ERROR: --check and --stdout cannot be combined.", file=sys.stderr)
        return 2
    if args.check:
        return check_code_map(args.target)
    return build_code_map(args.target, stdout_only=args.stdout)


if __name__ == "__main__":
    sys.exit(main())
