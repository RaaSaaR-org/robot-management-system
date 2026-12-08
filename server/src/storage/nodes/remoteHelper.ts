/**
 * @file remoteHelper.ts
 * @description The read-only program a storage node runs for every request (`ssh <node> python3 -`, program and request on stdin)
 * @feature storage
 *
 * Nothing is installed on a node: this script travels on stdin with each call,
 * and so does the request — one base64 word of JSON in the closing
 * `main('…')` line ({@link helperProgram}) — so no path a client sent is ever
 * seen by the node's shell, and a request of any size fits (an argument would
 * hit the kernel's argv limit). It can only read — there is no op that
 * writes, moves or deletes — and it resolves every path against the realpath
 * of the root it was given, refusing anything that ends up outside (a `..`, a
 * symlink out of the root) and the usual secret stores even inside one
 * (`.ssh`, `.gnupg`, `.env*`). A root whose real path is a system or home
 * directory (a symlink to `/`, say) is refused as a whole, by the same rule
 * the server applies to the configured spelling.
 *
 * Python 3.8+, stdlib only. Errors go to stderr as one `NEODEM-ERR {json}`
 * line with exit code 2; exit 255 stays ssh's own "could not connect".
 *
 * Ops: probe · scan · list · walk · stat · read · sha256.
 */

import { FORBIDDEN_ROOTS, FORBIDDEN_ROOT_TREES } from './nodeConfig.js';

export const REMOTE_HELPER_VERSION = 1;

/** The marker a helper error line starts with on stderr. */
export const HELPER_ERROR_MARKER = 'NEODEM-ERR ';

export const REMOTE_HELPER_PY = String.raw`
import base64, hashlib, json, os, platform, socket, stat, sys, time

VERSION = ${REMOTE_HELPER_VERSION}
DENY_SEGMENTS = {".ssh", ".gnupg", ".aws", ".docker", ".kube", ".password-store"}
FORBIDDEN_ROOTS = set(${JSON.stringify(FORBIDDEN_ROOTS)})
FORBIDDEN_TREES = ${JSON.stringify(FORBIDDEN_ROOT_TREES)}
CHUNK = 1 << 20


def fail(status, code, message):
    sys.stderr.write("${HELPER_ERROR_MARKER}" + json.dumps({"status": status, "code": code, "error": message}) + "\n")
    sys.stderr.flush()
    sys.exit(2)


def denied(name):
    return name in DENY_SEGMENTS or name.startswith(".env") or name.endswith(".secrets")


def forbidden_root(real):
    """The server's forbiddenRootReason, on a root's REAL path: a root that is a link to / is still /."""
    if real in FORBIDDEN_ROOTS:
        return True
    parts = real.split("/")
    if len(parts) == 3 and parts[1] in ("home", "Users") and parts[2]:
        return True
    return any(real == t or real.startswith(t + "/") for t in FORBIDDEN_TREES)


def root_real(path):
    real = os.path.realpath(path)
    if forbidden_root(real):
        fail(403, "ROOT_FORBIDDEN", "root resolves to a system or home directory on the node: " + path)
    if not os.path.isdir(real):
        fail(404, "ROOT_MISSING", "root directory does not exist on the node: " + path)
    return real


def inside(real, base):
    return real == base or real.startswith(base.rstrip("/") + "/")


def inside_root(base, path):
    """True when path exists and its real location stays inside the root (a link out of it is not followed)."""
    return os.path.exists(path) and inside(os.path.realpath(path), base)


def resolve(root, rel):
    base = root_real(root)
    parts = [p for p in rel.split("/") if p] if rel else []
    for p in parts:
        if p in (".", ".."):
            fail(400, "INVALID_PATH", "path has a '.' or '..' segment")
        if denied(p):
            fail(403, "PATH_DENIED", "path names a secret store")
    target = os.path.join(base, *parts) if parts else base
    real = os.path.realpath(target)
    if not inside(real, base):
        fail(403, "PATH_OUTSIDE_ROOT", "path resolves outside its root")
    rel_real = os.path.relpath(real, base)
    if rel_real != "." and any(denied(p) for p in rel_real.split(os.sep)):
        fail(403, "PATH_DENIED", "path names a secret store")
    return base, real


def need_exists(real):
    if not os.path.lexists(real):
        fail(404, "NOT_FOUND", "no such file or directory")


def entry_info(base, full, name):
    """One directory entry; a symlink is followed only while it stays inside the root."""
    try:
        st = os.lstat(full)
    except OSError:
        return None
    link = stat.S_ISLNK(st.st_mode)
    if link:
        real = os.path.realpath(full)
        if not inside(real, base):
            return {"name": name, "type": "symlink", "outside": True, "mtime": st.st_mtime}
        try:
            st = os.stat(real)
        except OSError:
            return {"name": name, "type": "symlink", "broken": True, "mtime": st.st_mtime}
    kind = "dir" if stat.S_ISDIR(st.st_mode) else "file" if stat.S_ISREG(st.st_mode) else "other"
    out = {"name": name, "type": kind, "mtime": st.st_mtime}
    if kind == "file":
        out["size"] = st.st_size
    if link:
        out["link"] = True
    return out


def byte_key(name):
    return os.fsencode(name)


def op_probe(req):
    roots = []
    for r in req.get("roots", []):
        item = {"name": r["name"], "path": r["path"]}
        try:
            real = os.path.realpath(r["path"])
            if forbidden_root(real):
                item.update({"exists": False, "error": "resolves to a system or home directory, so it is refused"})
                roots.append(item)
                continue
            vfs = os.statvfs(real)
            item.update({"exists": os.path.isdir(real), "totalBytes": vfs.f_blocks * vfs.f_frsize,
                         "freeBytes": vfs.f_bavail * vfs.f_frsize})
        except OSError as e:
            item.update({"exists": False, "error": e.strerror or str(e)})
        roots.append(item)
    return {"helperVersion": VERSION, "hostname": socket.gethostname(), "machine": platform.machine(),
            "python": platform.python_version(), "time": time.time(), "roots": roots}


def op_list(req):
    base, real = resolve(req["root"], req.get("rel", ""))
    need_exists(real)
    if not os.path.isdir(real):
        fail(409, "NOT_A_DIRECTORY", "path is not a directory")
    after = req.get("after") or ""
    limit = max(1, min(int(req.get("limit", 500)), 5000))
    try:
        names = sorted((e.name for e in os.scandir(real) if not denied(e.name)), key=byte_key)
    except OSError as e:
        fail(403, "UNREADABLE", e.strerror or str(e))
    if after:
        a = byte_key(after)
        names = [n for n in names if byte_key(n) > a]
    total_rest = len(names)
    entries = []
    for name in names[:limit]:
        info = entry_info(base, os.path.join(real, name), name)
        if info:
            entries.append(info)
    more = total_rest > limit
    return {"entries": entries, "nextCursor": names[limit - 1] if more else None}


def walk_files(base, top, limit, deadline=None):
    """Regular files under top (relative to top), following in-root symlinks once; (files, truncated)."""
    files, seen, stack = [], set(), [top]
    truncated = False
    while stack:
        d = stack.pop()
        real_d = os.path.realpath(d)
        if real_d in seen:
            continue
        seen.add(real_d)
        try:
            entries = list(os.scandir(d))
        except OSError:
            continue
        for e in entries:
            if denied(e.name):
                continue
            info = entry_info(base, e.path, e.name)
            if not info or info.get("outside") or info.get("broken"):
                continue
            if info["type"] == "dir":
                stack.append(e.path)
            elif info["type"] == "file":
                files.append((os.path.relpath(e.path, top).replace(os.sep, "/"), info["size"], info["mtime"]))
                if len(files) >= limit or (deadline and time.time() > deadline):
                    return files, True
    return files, truncated


def op_walk(req):
    base, real = resolve(req["root"], req.get("rel", ""))
    need_exists(real)
    if not os.path.isdir(real):
        fail(409, "NOT_A_DIRECTORY", "path is not a directory")
    limit = max(1, min(int(req.get("limit", 100000)), 500000))
    files, truncated = walk_files(base, real, limit)
    files.sort(key=lambda f: byte_key(f[0]))
    return {"files": [{"path": p, "size": s, "mtime": m} for p, s, m in files], "truncated": truncated}


def op_stat(req):
    base, real = resolve(req["root"], req.get("rel", ""))
    need_exists(real)
    info = entry_info(base, real, os.path.basename(real))
    if not info or info.get("outside") or info.get("broken"):
        fail(404, "NOT_FOUND", "no such file or directory")
    return info


def open_regular(req):
    base, real = resolve(req["root"], req.get("rel", ""))
    need_exists(real)
    if not os.path.isfile(real):
        fail(409, "NOT_A_FILE", "path is not a regular file")
    return real


def op_read(req):
    real = open_regular(req)
    offset = max(0, int(req.get("offset", 0)))
    length = int(req.get("length", -1))
    limit = int(req.get("maxBytes", -1))
    out = sys.stdout.buffer
    try:
        with open(real, "rb") as f:
            # Never past the size the file had when it was opened: a file still being
            # written must not outgrow a length the server has already promised.
            available = max(0, os.fstat(f.fileno()).st_size - offset)
            if length > available:
                fail(409, "FILE_CHANGED", "the file is shorter than the range asked for; it changed since it was looked at")
            remaining = available if length < 0 else length
            if limit >= 0 and remaining > limit:
                fail(413, "FILE_TOO_LARGE", "the file is larger than %d bytes" % limit)
            f.seek(offset)
            while remaining > 0:
                chunk = f.read(min(CHUNK, remaining))
                if not chunk:
                    break
                out.write(chunk)
                remaining -= len(chunk)
            out.flush()
    except BrokenPipeError:
        os._exit(0)
    except OSError as e:
        fail(502, "READ_FAILED", e.strerror or str(e))
    return None


def op_sha256(req):
    real = open_regular(req)
    h = hashlib.sha256()
    size = 0
    with open(real, "rb") as f:
        while True:
            chunk = f.read(CHUNK)
            if not chunk:
                break
            h.update(chunk)
            size += len(chunk)
    return {"sha256": h.hexdigest(), "size": size, "mtime": os.stat(real).st_mtime}


def small_json(base, path, limit=2 * 1024 * 1024):
    """A small JSON file inside the root, parsed, with its SHA-256; None for anything else (a link out of the root too)."""
    if not inside_root(base, path):
        return None
    try:
        if os.path.getsize(path) > limit:
            return None
        with open(path, "rb") as f:
            raw = f.read()
        return json.loads(raw.decode("utf-8")), hashlib.sha256(raw).hexdigest()
    except (OSError, ValueError):
        return None


def held_inodes():
    """Inodes with a lock held right now (Linux /proc/locks); read-only, takes no lock itself."""
    out = set()
    try:
        with open("/proc/locks") as f:
            for line in f:
                for field in line.split():
                    if field.count(":") == 2:
                        try:
                            out.add(int(field.rsplit(":", 1)[1]))
                        except ValueError:
                            pass
    except OSError:
        pass
    return out


def is_dir_entry(e):
    try:
        return e.is_dir(follow_symlinks=True)
    except OSError:
        return False


def lerobot_item(base, d, now, settle, locks):
    got = small_json(base, os.path.join(d, "meta", "info.json"))
    info, info_sha = got if got else (None, None)
    files, truncated = walk_files(base, d, 200000)
    size = sum(f[1] for f in files)
    newest = max([f[2] for f in files] + [os.stat(d).st_mtime])
    lock_path = d.rstrip("/") + ".lock"
    lock_file = inside_root(base, lock_path) or inside_root(base, os.path.join(d, ".lock"))
    lock_held = False
    if lock_file:
        for p in (lock_path, os.path.join(d, ".lock")):
            try:
                if os.stat(p).st_ino in locks:
                    lock_held = True
            except OSError:
                pass
    item = {"kind": "lerobot", "sizeBytes": size, "fileCount": len(files), "filesTruncated": truncated,
            "modifiedAt": newest, "lockHeld": lock_held, "settled": (now - newest) >= settle and not lock_held,
            "infoSha256": info_sha}
    if isinstance(info, dict):
        feats = info.get("features") or {}
        item["lerobot"] = {
            "codebaseVersion": info.get("codebase_version"), "fps": info.get("fps"),
            "totalEpisodes": info.get("total_episodes"), "totalFrames": info.get("total_frames"),
            "totalTasks": info.get("total_tasks"), "robotType": info.get("robot_type"),
            "cameras": sorted(k for k, v in feats.items() if isinstance(v, dict) and v.get("dtype") in ("video", "image")),
        }
        if len(json.dumps(info)) <= 256 * 1024:
            item["info"] = info
    else:
        item["problem"] = "meta/info.json is missing, too large or not JSON"
    return item


def raw_item(base, d, eps, known, deadline):
    st = os.stat(d)
    done = 0
    for e in eps:
        if inside_root(base, os.path.join(e.path, "DONE")):
            done += 1
    first = sorted(eps, key=lambda e: byte_key(e.name))[0]
    got = small_json(base, os.path.join(first.path, "meta.json"), 256 * 1024)
    sample = None
    if got and isinstance(got[0], dict):
        m = got[0]
        sample = {k: m.get(k) for k in ("fps", "cameras", "image_size_wh", "teacher", "num_frames") if k in m}
    item = {"kind": "raw", "episodes": len(eps), "episodesDone": done, "modifiedAt": st.st_mtime, "sample": sample,
            "stamp": "%d:%d:%d" % (st.st_mtime_ns, len(eps), done)}
    if known and known.get("stamp") == item["stamp"] and known.get("sizeBytes") is not None:
        item.update({"sizeBytes": known["sizeBytes"], "fileCount": known.get("fileCount")})
    elif time.time() < deadline:
        files, truncated = walk_files(base, d, 5000000, deadline)
        if truncated:
            item.update({"sizeBytes": None, "sizePartial": True})
        else:
            item.update({"sizeBytes": sum(f[1] for f in files), "fileCount": len(files)})
    else:
        item.update({"sizeBytes": None, "sizePartial": True})
    return item


def op_scan(req):
    now = time.time()
    settle = float(req.get("settleSeconds", 300))
    deadline = now + float(req.get("sizeBudgetSeconds", 30))
    known = req.get("known") or {}
    roots = {r["name"]: r["path"] for r in req.get("roots", [])}
    locks = held_inodes()
    items, errors, seen = [], [], set()
    for t in req.get("targets", []):
        if t["root"] not in roots:
            continue
        base = os.path.realpath(roots[t["root"]])
        if forbidden_root(base):
            errors.append({"path": t["root"], "error": "root resolves to a system or home directory, so it is refused"})
            continue
        if not os.path.isdir(base):
            errors.append({"path": t["root"], "error": "root directory does not exist"})
            continue
        start = os.path.realpath(os.path.join(base, t.get("rel", ""))) if t.get("rel") else base
        if not inside(start, base) or not os.path.isdir(start):
            errors.append({"path": t["root"] + ("/" + t["rel"] if t.get("rel") else ""), "error": "not a directory"})
            continue
        stack = [(start, 0)]
        while stack:
            d, depth = stack.pop()
            try:
                entries = list(os.scandir(d))
            except OSError as e:
                errors.append({"path": os.path.relpath(d, base), "error": e.strerror or str(e)})
                continue
            rel = os.path.relpath(d, base).replace(os.sep, "/")
            rel = "" if rel == "." else rel
            key = t["root"] + ("/" + rel if rel else "")
            names = {e.name for e in entries}
            item = None
            try:
                info_path = os.path.join(d, "meta", "info.json")
                if "meta" in names and inside_root(base, info_path) and os.path.isfile(info_path):
                    item = lerobot_item(base, d, now, settle, locks)
                else:
                    eps = [e for e in entries if e.name.startswith("episode_") and is_dir_entry(e)
                           and inside(os.path.realpath(e.path), base)]
                    if eps:
                        item = raw_item(base, d, eps, known.get(key), deadline)
            except OSError as e:
                errors.append({"path": key, "error": e.strerror or str(e)})
                continue
            if item is not None:
                if key not in seen:
                    seen.add(key)
                    item.update({"root": t["root"], "rel": rel, "name": os.path.basename(d)})
                    items.append(item)
                continue
            if depth < int(t.get("maxDepth", 3)):
                for e in sorted(entries, key=lambda e: byte_key(e.name), reverse=True):
                    if e.name.startswith(".") or denied(e.name):
                        continue
                    try:
                        if e.is_dir(follow_symlinks=False):
                            stack.append((e.path, depth + 1))
                    except OSError:
                        pass
    return {"items": items, "errors": errors, "scannedAt": now, "durationSeconds": time.time() - now}


OPS = {"probe": op_probe, "list": op_list, "walk": op_walk, "stat": op_stat, "read": op_read,
       "sha256": op_sha256, "scan": op_scan}


def main(encoded):
    try:
        req = json.loads(base64.b64decode(encoded).decode("utf-8"))
    except (TypeError, ValueError):
        fail(400, "BAD_REQUEST", "the helper takes one base64 JSON request")
    if not isinstance(req, dict):
        fail(400, "BAD_REQUEST", "the request is not a JSON object")
    op = OPS.get(req.get("op"))
    if op is None:
        fail(400, "UNKNOWN_OP", "unknown op")
    result = op(req)
    if result is not None:
        sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")
        sys.stdout.flush()
`;

/**
 * What a node's `python3 -` reads on stdin for one request: the helper, then
 * one line that runs it on the request. Python parses all of stdin before it
 * runs any of it, so the request cannot be read from stdin at run time; it is
 * a base64 literal instead, which no quote, newline or path inside it can
 * break out of.
 */
export function helperProgram(request: Record<string, unknown>): string {
  const encoded = Buffer.from(JSON.stringify(request), 'utf8').toString('base64');
  return `${REMOTE_HELPER_PY}\nmain('${encoded}')\n`;
}
