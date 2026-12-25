import { existsSync, readFileSync, statSync, watch } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, posix, relative, resolve, win32 } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, constants, copyFile, cp, link, lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { installModelSelection } from "@deepseek-ai/dsh-agent";
import { HarnessError } from "@deepseek-ai/dsh-error";
import { ToolArgsError, ToolContextUnavailableError, defineTool } from "@deepseek-ai/dsh-tools";
import { ZodError, z } from "zod";
import * as session from "@deepseek-ai/dsh-session";
import iconv from "iconv-lite";
import Papa from "papaparse";
import { strFromU8, unzipSync } from "fflate";
import Schema from "@deepseek-ai/schemastery";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import yaml from "js-yaml";
import { gunzip, gzip } from "node:zlib";
// src/host/errors.ts
/** Structured Host error mapped cleanly to RPC error envelopes and HTTP status codes. */
var KbError = class extends Error {
	code;
	details;
	constructor(code, message, details = {}, options) {
		super(message, options);
		this.name = "KbError";
		this.code = code;
		this.details = details;
	}
};
/**
* Domain `HarnessError` subclass thrown by Knowledge Base Agent tools so `dsh-tools`
* preserves `error.info = { name: 'KbToolError', code }` in durable `tool/result` records.
*/
var KbToolError = class extends HarnessError {
	constructor(code, message, options) {
		super(message, code, options);
		this.name = "KbToolError";
	}
};
function mapKbCodeToToolCode(code) {
	switch (code) {
		case "kb/forbidden":
		case "kb/path-outside-root": return "KB_PATH_OUTSIDE_ROOT";
		case "kb/not-found": return "KB_NOT_FOUND";
		case "kb/path-unavailable": return "KB_PATH_UNAVAILABLE";
		case "kb/source-read-only": return "KB_SOURCE_READ_ONLY";
		case "doc/not-found":
		case "asset/not-found":
		case "edit/not-found":
		case "version/not-found": return "KB_DOC_NOT_FOUND";
		case "doc/already-exists": return "KB_DOC_ALREADY_EXISTS";
		case "doc/version-conflict":
		case "edit/revert-conflict": return "KB_DOC_CONFLICT";
		case "doc/invalid-extension":
		case "asset/unsupported-type":
		case "source/unsupported-type": return "KB_INVALID_EXTENSION";
		case "asset/too-large":
		case "source/too-large":
		case "version/too-large": return "KB_FILE_TOO_LARGE";
		case "edit/backup-failed": return "KB_UNDO_FAILED";
		case "edit/commit-failed": return "KB_UNDO_COMMIT_FAILED";
		case "source/extract-failed":
		case "source/preview-unavailable":
		case "source/render-unavailable": return "KB_EXTRACT_FAILED";
		case "kb/bad-request":
		case "kb/unknown-method": return "KB_INVALID_REQUEST";
	}
}
/**
* Normalize an exception caught inside a Knowledge Base tool body into a `HarnessError`
* while preserving caller cancellation (`AbortError`) and `dsh-tools` native error classes.
* @param error - caught failure.
* @param signal - optional tool execution abort signal.
* @returns structured error ready to rethrow.
*/
function toKbToolError(error, signal) {
	if (signal?.aborted) return error;
	if (error instanceof KbToolError || error instanceof ToolArgsError || error instanceof ToolContextUnavailableError || error instanceof Error && error.name === "AbortError") return error;
	if (error instanceof KbError) return new KbToolError(mapKbCodeToToolCode(error.code), error.message, { cause: error });
	if (error instanceof Error && "syscall" in error && "code" in error) return new KbToolError("KB_IO_FAILED", error.message, { cause: error });
	return new KbToolError("KB_OPERATION_FAILED", error instanceof Error ? error.message : String(error), { cause: error });
}
/**
* Map a structured {@link KbErrorCode} to an appropriate HTTP status code for Fetch routes.
* @param code - domain error code.
* @returns HTTP status code.
*/
function httpStatusForKbError(code) {
	switch (code) {
		case "kb/forbidden":
		case "kb/path-outside-root":
		case "kb/source-read-only": return 403;
		case "kb/not-found":
		case "doc/not-found":
		case "asset/not-found":
		case "edit/not-found":
		case "version/not-found": return 404;
		case "doc/already-exists":
		case "doc/version-conflict":
		case "edit/revert-conflict": return 409;
		case "asset/too-large":
		case "source/too-large":
		case "version/too-large": return 413;
		case "asset/unsupported-type":
		case "source/unsupported-type":
		case "doc/invalid-extension": return 415;
		case "kb/path-unavailable":
		case "source/preview-unavailable":
		case "source/render-unavailable": return 503;
		case "edit/backup-failed":
		case "edit/commit-failed": return 500;
		case "kb/bad-request":
		case "kb/unknown-method":
		case "source/extract-failed": return 400;
	}
}
// src/shared/path.ts
function posixBasename(path) {
	const clean = path.replaceAll("\\", "/").replace(/\/+$/, "");
	const idx = clean.lastIndexOf("/");
	return idx < 0 ? clean : clean.slice(idx + 1);
}
function posixDirname(path) {
	const clean = path.replaceAll("\\", "/").replace(/\/+$/, "");
	const idx = clean.lastIndexOf("/");
	return idx < 0 ? "" : clean.slice(0, idx);
}
function posixRelative(fromDir, toPath) {
	const fromParts = fromDir === "" ? [] : fromDir.split("/").filter(Boolean);
	const toParts = toPath.split("/").filter(Boolean);
	let shared = 0;
	while (shared < fromParts.length && shared < toParts.length && fromParts[shared] === toParts[shared]) shared += 1;
	const ups = Array(fromParts.length - shared).fill("..");
	const rest = toParts.slice(shared);
	return [...ups, ...rest].join("/");
}
const MARKDOWN_EXTENSIONS = /* @__PURE__ */ new Set([".md"]);
const SOURCE_EXTENSION_MAP = /* @__PURE__ */ new Map([
	[".pdf", "pdf"],
	[".doc", "word"],
	[".docx", "word"],
	[".xls", "excel"],
	[".xlsx", "excel"],
	[".csv", "csv"],
	[".tsv", "csv"],
	[".ppt", "ppt"],
	[".pptx", "ppt"]
]);
const IMAGE_MIME_MAP = /* @__PURE__ */ new Map([
	[".png", "image/png"],
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".gif", "image/gif"],
	[".webp", "image/webp"],
	[".avif", "image/avif"],
	[".svg", "image/svg+xml"]
]);
const SOURCE_MIME_MAP = /* @__PURE__ */ new Map([
	[".pdf", "application/pdf"],
	[".doc", "application/msword"],
	[".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
	[".xls", "application/vnd.ms-excel"],
	[".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
	[".csv", "text/csv; charset=utf-8"],
	[".tsv", "text/tab-separated-values; charset=utf-8"],
	[".ppt", "application/vnd.ms-powerpoint"],
	[".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"]
]);
/** Known binary formats blocked from UTF-8 text editing even when `*` is configured. */
const BINARY_TEXT_EDIT_BLOCKLIST = /* @__PURE__ */ new Set([
	".pdf",
	".doc",
	".docx",
	".xls",
	".xlsx",
	".ppt",
	".pptx",
	".png",
	".jpg",
	".jpeg",
	".gif",
	".webp",
	".avif",
	".ico",
	".bmp",
	".tif",
	".tiff",
	".zip",
	".tar",
	".gz",
	".tgz",
	".7z",
	".rar",
	".mp3",
	".mp4",
	".wav",
	".flac",
	".ogg",
	".mov",
	".avi",
	".mkv",
	".webm",
	".exe",
	".dll",
	".so",
	".dylib",
	".wasm",
	".bin",
	".class",
	".pyc",
	".sqlite",
	".db",
	".woff",
	".woff2",
	".ttf",
	".otf",
	".eot"
]);
/**
* Extract lowercased file extension (including leading dot), or empty string when absent.
* @param filename - file name or path.
* @returns lowercased extension such as `.md` or `.pdf`.
*/
function lowerExtension(filename) {
	const base = posixBasename(filename);
	const dot = base.lastIndexOf(".");
	if (dot <= 0) return "";
	return base.slice(dot).toLowerCase();
}
/**
* Classify a file path into a built-in knowledge base file kind (Markdown or rich reference document),
* or `undefined` for custom/other file extensions.
* @param filename - file name or relative path.
* @returns built-in file kind or undefined.
*/
function classifyFileKind(filename) {
	const ext = lowerExtension(filename);
	if (MARKDOWN_EXTENSIONS.has(ext)) return "markdown";
	return SOURCE_EXTENSION_MAP.get(ext);
}
/**
* Classify any file path into a concrete knowledge base file kind.
* Built-in Markdown and rich reference formats map to their specialized kinds; supported images map to `'image'`;
* known binary formats map to `'file'`; all other files (such as `.txt`, `.json`, `.yaml`, `.ts`, `.py`) map to `'text'`.
* @param filename - file name or relative path.
* @returns classified knowledge file kind.
*/
function classifyAnyFileKind(filename) {
	const builtin = classifyFileKind(filename);
	if (builtin !== void 0) return builtin;
	const ext = lowerExtension(filename);
	if (IMAGE_MIME_MAP.has(ext)) return "image";
	if (ext !== "" && BINARY_TEXT_EDIT_BLOCKLIST.has(ext)) return "file";
	return "text";
}
/**
* Probe the leading bytes of a buffer for raw NUL bytes that indicate a binary payload rather than UTF-8 text.
* @param bytes - raw file bytes.
* @param probeLimit - maximum leading bytes to scan (defaults to 8192).
* @returns `true` when a NUL byte is present in the inspected prefix.
*/
function hasBinaryNulByte(bytes, probeLimit = 8192) {
	const limit = Math.min(bytes.byteLength, probeLimit);
	for (let i = 0; i < limit; i += 1) if (bytes[i] === 0) return true;
	return false;
}
/**
* Check whether a file path is a supported Markdown note (`.md`).
* @param filename - file name or relative path.
* @returns true for `.md` files.
*/
function isMarkdownPath(filename) {
	return classifyFileKind(filename) === "markdown";
}
/**
* Check whether a file path is a supported read-only reference file.
* @param filename - file name or relative path.
* @returns classified source kind, or undefined.
*/
function classifySourceKind(filename) {
	return SOURCE_EXTENSION_MAP.get(lowerExtension(filename));
}
/**
* Resolve the safe MIME type for a supported Markdown image extension.
* @param filename - image filename or relative path.
* @returns MIME type string or undefined when unsupported.
*/
function imageMimeTypeForPath(filename) {
	return IMAGE_MIME_MAP.get(lowerExtension(filename));
}
/**
* Resolve the MIME type for a supported reference document extension.
* @param filename - reference filename or relative path.
* @returns MIME type string or undefined when unsupported.
*/
function sourceMimeTypeForPath(filename) {
	return SOURCE_MIME_MAP.get(lowerExtension(filename));
}
/**
* Validate and normalize a POSIX path relative to a knowledge base root.
* Rejects absolute paths, Windows drive letters, NUL bytes, and `..` traversal segments.
* @param raw - untrusted relative path input.
* @param options - whether an empty path (root directory) is permitted.
* @returns normalized POSIX relative path.
*/
function normalizeRelativePath(raw, options = {}) {
	if (raw.includes("\0")) throw new Error("Path contains invalid NUL byte");
	const unified = raw.trim().replaceAll("\\", "/");
	if (/^[A-Za-z]:/.test(unified) || unified.startsWith("/")) throw new Error(`Absolute paths are not allowed: "${raw}"`);
	const trimmed = unified.replace(/^\/+|\/+$/g, "");
	if (trimmed === "" || trimmed === ".") {
		if (options.allowEmpty === true) return "";
		throw new Error("Relative path must not be empty");
	}
	const segments = trimmed.split("/");
	const clean = [];
	for (const segment of segments) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") throw new Error(`Path traversal is not allowed: "${raw}"`);
		clean.push(segment);
	}
	if (clean.length === 0) {
		if (options.allowEmpty === true) return "";
		throw new Error("Relative path must not be empty");
	}
	return clean.join("/");
}
/**
* Sanitize an untrusted filename or title segment into a portable filesystem-safe slug.
* @param raw - raw filename or title stem.
* @param fallback - fallback name when sanitization yields empty text.
* @returns filesystem-safe segment.
*/
function sanitizeSegment(raw, fallback = "untitled") {
	const cleaned = raw.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, "-").replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^\.+|\.+$/g, "").replace(/^-+|-+$/g, "").slice(0, 80);
	return cleaned === "" ? fallback : cleaned;
}
/**
* Compute a portable POSIX relative path from a Markdown document to an asset file inside the same KB.
* @param docPath - POSIX relative path of the `.md` document (e.g. `guides/intro.md`).
* @param assetRelPath - POSIX relative path of the image from KB root (e.g. `assets/pic.png`).
* @returns relative path suitable for Markdown image syntax.
*/
function relativeAssetReference(docPath, assetRelPath) {
	const rel = posixRelative(posixDirname(normalizeRelativePath(docPath)), normalizeRelativePath(assetRelPath));
	return rel.startsWith(".") ? rel : `./${rel}`;
}
const EXCLUDED_KB_SEGMENTS = /* @__PURE__ */ new Set([
	"node_modules",
	".git",
	".obsidian",
	".svn",
	".hg"
]);
/**
* Check whether any segment of a relative path belongs to a permanently excluded hidden entry
* (dot-prefixed) or ignored directory (`node_modules`, `.git`, `.obsidian`, `.svn`, `.hg`).
* @param relPath - relative path inside a knowledge base.
* @returns `true` when the path must never be listed, read, edited, indexed, or served.
*/
function isExcludedKbPath(relPath) {
	const clean = relPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
	if (clean === "") return false;
	for (const segment of clean.split("/")) {
		if (segment === "") continue;
		if (segment.startsWith(".") || EXCLUDED_KB_SEGMENTS.has(segment)) return true;
	}
	return false;
}
/**
* Check whether a relative path sits inside (or equals) the configured assets directory.
* @param relPath - normalized POSIX relative path.
* @param assetsDir - normalized assets directory name.
* @returns true when the path belongs to the assets directory.
*/
function isInsideAssetsDir(relPath, assetsDir) {
	const normPath = relPath.toLowerCase();
	const normAssets = assetsDir.replace(/^\/+|\/+$/g, "").toLowerCase();
	return normPath === normAssets || normPath.startsWith(`${normAssets}/`);
}
// src/shared/extension-policy.ts
/** Default file extensions displayed in knowledge base directories and `kb_list`. */
const DEFAULT_VISIBLE_EXTENSIONS = [
	".md",
	".pdf",
	".doc",
	".docx",
	".xls",
	".xlsx",
	".csv",
	".tsv",
	".ppt",
	".pptx"
];
/** Default extensions allowed for AI file-organization tools (`kb_move`, `kb_delete`). */
const DEFAULT_AI_ORGANIZE_EXTENSIONS = [".md"];
/** Default extensions allowed for AI UTF-8 text-editing tools (`kb_create`, `kb_write`, `kb_edit`). */
const DEFAULT_AI_EDIT_EXTENSIONS = [".md"];
const VALID_EXTENSION_RE = /^\.[a-z0-9][a-z0-9._+-]{0,31}$/;
/** Structured error thrown when a user-provided extension token is malformed or disallowed for UTF-8 editing. */
var ExtensionValidationError = class extends Error {
	kind;
	token;
	constructor(kind, token, message) {
		super(message);
		this.name = "ExtensionValidationError";
		this.kind = kind;
		this.token = token;
	}
};
/**
* Normalize a single user-supplied suffix token such as `pdf`, `.PDF`, `*.docx`, or `*`.
* @param raw - raw extension string.
* @returns canonical lowercase extension starting with `.`, or `*`.
* @throws ExtensionValidationError when the token contains invalid characters or path traversal segments.
*/
function normalizeExtensionToken(raw) {
	const trimmed = raw.trim().toLowerCase();
	if (trimmed === "*" || trimmed === ".*" || trimmed === "*.*") return "*";
	const stripped = trimmed.startsWith("*.") ? trimmed.slice(1) : trimmed;
	const withDot = stripped.startsWith(".") ? stripped : `.${stripped}`;
	if (withDot.includes("..") || !VALID_EXTENSION_RE.test(withDot)) throw new ExtensionValidationError("invalid-token", raw.trim(), `Invalid file extension "${raw.trim()}". Use suffixes like "md", ".pdf", "docx", or "*".`);
	return withDot;
}
/**
* Parse and validate a user-provided extension list from either a delimited string or string array.
* Accepts commas, spaces, semicolons, and newlines as separators; deduplicates in order.
* @param input - raw string or array of extension tokens.
* @param options - when `rejectBinary` is true, rejects explicit binary formats unsuitable for UTF-8 editing.
* @returns normalized deduplicated list of extensions.
*/
function parseExtensionList(input, options = {}) {
	const rawTokens = typeof input === "string" ? input.split(/[\s,;，；]+/u) : input.flatMap((item) => item.split(/[\s,;，；]+/u));
	const seen = /* @__PURE__ */ new Set();
	const result = [];
	for (const token of rawTokens) {
		if (token.trim() === "") continue;
		const normalized = normalizeExtensionToken(token);
		if (options.rejectBinary === true && normalized !== "*" && BINARY_TEXT_EDIT_BLOCKLIST.has(normalized)) throw new ExtensionValidationError("binary-not-editable", normalized, `Binary extension "${normalized}" cannot be enabled for UTF-8 text editing (add it to move/delete extensions instead).`);
		if (!seen.has(normalized)) {
			seen.add(normalized);
			result.push(normalized);
		}
	}
	return result;
}
/**
* Check whether an extension or file path belongs to the known binary blocklist.
* @param extOrPath - extension (`.pdf`) or file path (`docs/report.pdf`).
* @returns `true` if the extension is a known binary format.
*/
function isKnownBinaryExtension(extOrPath) {
	const trimmed = extOrPath.trim().toLowerCase();
	if (trimmed === "") return false;
	const ext = trimmed.startsWith(".") && !trimmed.includes("/") && !trimmed.includes("\\") ? trimmed : lowerExtension(trimmed);
	return ext !== "" && BINARY_TEXT_EDIT_BLOCKLIST.has(ext);
}
/**
* Test whether a relative file path matches an allowlist of normalized extensions (or `*`).
* @param filePath - relative path inside a knowledge base.
* @param allowlist - normalized extension list.
* @returns `true` if allowed.
*/
function matchesExtensionAllowlist(filePath, allowlist) {
	if (allowlist.length === 0) return false;
	if (allowlist.includes("*")) return filePath.trim() !== "";
	const ext = lowerExtension(filePath);
	return ext !== "" && allowlist.includes(ext);
}
/**
* Check whether AI organize tools (`kb_move`, `kb_delete`) may operate on `filePath`.
* @param filePath - relative file path.
* @param policy - active AI policy.
* @returns `true` when permitted by `aiOrganizeExtensions`.
*/
function canAiOrganizePath(filePath, policy) {
	return matchesExtensionAllowlist(filePath, policy.aiOrganizeExtensions);
}
/**
* Check whether AI UTF-8 text-editing tools (`kb_create`, `kb_write`, `kb_edit`) may operate on `filePath`.
* Always rejects known binary extensions even when `*` is configured.
* @param filePath - relative file path.
* @param policy - active AI policy.
* @returns `true` when permitted by `aiEditExtensions` and not a known binary format.
*/
function canAiEditTextPath(filePath, policy) {
	if (isKnownBinaryExtension(filePath)) return false;
	return matchesExtensionAllowlist(filePath, policy.aiEditExtensions);
}
/**
* Format an extension allowlist for human-readable diagnostics and system prompt summaries.
* @param extensions - normalized extensions.
* @returns comma-separated list or `none`.
*/
function formatExtensionList(extensions) {
	return extensions.length === 0 ? "none" : extensions.join(", ");
}
// src/host/fs-store.ts
const IGNORED_DIRS = /* @__PURE__ */ new Set([
	"node_modules",
	".git",
	".obsidian",
	".svn",
	".hg"
]);
const TRANSIENT_RENAME_CODES = /* @__PURE__ */ new Set([
	"EPERM",
	"EACCES",
	"EBUSY"
]);
const HARDLINK_FALLBACK_CODES = /* @__PURE__ */ new Set([
	"EPERM",
	"ENOTSUP",
	"EOPNOTSUPP",
	"ENOSYS",
	"EXDEV",
	"EISDIR",
	"EINVAL",
	"EACCES"
]);
const COPYFILE_FALLBACK_CODES = /* @__PURE__ */ new Set([
	"ENOTSUP",
	"EOPNOTSUPP",
	"ENOSYS",
	"EISDIR",
	"EINVAL"
]);
/**
* Rename a file with brief retry on transient Windows file-lock errors (`EPERM` / `EACCES` / `EBUSY`).
* @param fromPath - source path.
* @param toPath - destination path.
* @param options - optional overrides for deterministic tests.
*/
async function renameWithRetry(fromPath, toPath, options = {}) {
	const renameFn = options.renameFn ?? rename;
	const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
	const baseDelayMs = Math.max(0, options.baseDelayMs ?? 20);
	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) try {
		await renameFn(fromPath, toPath);
		return;
	} catch (error) {
		const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
		if (!TRANSIENT_RENAME_CODES.has(code) || attempt === maxAttempts) throw error;
		if (baseDelayMs > 0) await new Promise((resolveTimer) => setTimeout(resolveTimer, baseDelayMs * attempt));
	}
}
/**
* Compute optimistic concurrency version from file metadata and content digest.
* @param mtimeMs - filesystem modification timestamp.
* @param size - byte size of the file.
* @param bytes - file contents used to hash content identity.
* @returns deterministic {@link DocVersion}.
*/
function computeDocVersion(mtimeMs, size, bytes) {
	const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
	return `${Math.trunc(mtimeMs)}:${size}:${hash}`;
}
/**
* Check whether `candidate` is strictly equal to or nested inside `root` after canonicalization.
* Handles Windows drive-letter casing and filenames beginning with `..` (e.g. `..notes.md`).
* @param root - realpath-canonicalized root directory.
* @param candidate - realpath-canonicalized candidate path.
* @param platform - optional OS platform override for tests.
* @returns true if candidate stays within root.
*/
function isWithinRoot(root, candidate, platform = process.platform) {
	const pathApi = platform === "win32" ? win32 : posix;
	const normRoot = platform === "win32" ? root.toLowerCase() : root;
	const normCandidate = platform === "win32" ? candidate.toLowerCase() : candidate;
	const rel = pathApi.relative(normRoot, normCandidate);
	return rel === "" || rel !== ".." && !rel.startsWith(`..${pathApi.sep}`) && !rel.startsWith("../") && !rel.startsWith("..\\") && !pathApi.isAbsolute(rel);
}
/**
* Compute the physical destination path for a case-only rename while preserving the requested leaf casing.
* On case-insensitive filesystems (macOS APFS / Windows NTFS), `realpath` on the destination resolves back
* to the existing entry's old casing, so the leaf name must come from the validated target relative path.
* @param fromAbsPath - canonical source path on disk.
* @param toRelPath - validated POSIX destination relative path.
* @param platform - optional OS platform override for tests.
* @returns absolute destination path retaining the requested leaf casing.
*/
function resolveCaseOnlyTargetPath(fromAbsPath, toRelPath, platform = process.platform) {
	const pathApi = platform === "win32" ? win32 : posix;
	const leaf = toRelPath.split("/").pop() ?? "";
	return pathApi.join(pathApi.dirname(fromAbsPath), leaf);
}
/**
* Compute a POSIX relative path inside `realRoot` for a canonicalized path verified by {@link isWithinRoot}.
* @param realRoot - canonical KB root directory.
* @param absPath - canonical target path within `realRoot`.
* @returns POSIX relative {@link DocPath} (empty string for root itself).
*/
function canonicalRelativePath(realRoot, absPath) {
	const rel = relative(realRoot, absPath).replace(/\\/g, "/");
	return rel === "." ? "" : rel;
}
/**
* Resolve a relative path inside a knowledge base root while defending against `..` and symlink escapes.
* Also returns `canonicalRelPath` (the realpath-derived relative path inside `realRoot`) so callers
* can enforce extension and `assetsDir` checks against both the requested path and any in-root symlink target.
* @param kb - target knowledge base record.
* @param rawRelPath - untrusted POSIX/OS relative path.
* @param options - resolution constraints.
* @returns canonical KB root, normalized relative path, canonical target relative path, and verified absolute target path.
*/
async function resolveKbPath(kb, rawRelPath, options = {}) {
	let relPath;
	try {
		relPath = normalizeRelativePath(rawRelPath, { allowEmpty: options.allowEmpty });
	} catch (error) {
		throw new KbError("kb/path-outside-root", error instanceof Error ? error.message : "Invalid path", { path: rawRelPath });
	}
	let realRoot;
	try {
		realRoot = await realpath(kb.rootPath);
	} catch (error) {
		throw new KbError("kb/path-unavailable", `Knowledge base directory is unavailable: "${kb.rootPath}"`, { kbId: kb.id }, { cause: error });
	}
	const candidate = relPath === "" ? realRoot : resolve(realRoot, ...relPath.split("/"));
	if (!isWithinRoot(realRoot, candidate)) throw new KbError("kb/path-outside-root", `Path escapes knowledge base root: "${rawRelPath}"`, { path: rawRelPath });
	try {
		const resolvedTarget = await realpath(candidate);
		if (!isWithinRoot(realRoot, resolvedTarget)) throw new KbError("kb/path-outside-root", `Symlink escapes knowledge base root: "${rawRelPath}"`, { path: rawRelPath });
		return {
			realRoot,
			relPath,
			canonicalRelPath: canonicalRelativePath(realRoot, resolvedTarget),
			absPath: resolvedTarget
		};
	} catch (error) {
		if (error instanceof KbError) throw error;
		if (options.mustExist === true) throw new KbError("doc/not-found", `File or directory not found: "${relPath}"`, {
			kbId: kb.id,
			path: relPath
		}, { cause: error });
		if ((await lstat(candidate).catch((lstatErr) => {
			if (lstatErr.code === "ENOENT" || lstatErr.code === "ENOTDIR") return null;
			throw lstatErr;
		}))?.isSymbolicLink()) throw new KbError("kb/path-outside-root", `Symlink target is unavailable or escapes knowledge base root: "${rawRelPath}"`, { path: rawRelPath }, { cause: error });
		let probe = dirname(candidate);
		let canonicalAbs = candidate;
		while (probe !== realRoot && probe !== dirname(probe)) try {
			const realAncestor = await realpath(probe);
			if (!isWithinRoot(realRoot, realAncestor)) throw new KbError("kb/path-outside-root", `Parent symlink escapes knowledge base root: "${rawRelPath}"`, { path: rawRelPath });
			const tail = relative(probe, candidate);
			canonicalAbs = tail === "" ? realAncestor : join(realAncestor, tail);
			break;
		} catch (ancestorError) {
			if (ancestorError instanceof KbError) throw ancestorError;
			if ((await lstat(probe).catch((lstatErr) => {
				if (lstatErr.code === "ENOENT" || lstatErr.code === "ENOTDIR") return null;
				throw lstatErr;
			}))?.isSymbolicLink()) throw new KbError("kb/path-outside-root", `Parent symlink target is unavailable or escapes knowledge base root: "${rawRelPath}"`, { path: rawRelPath }, { cause: ancestorError });
			probe = dirname(probe);
		}
		return {
			realRoot,
			relPath,
			canonicalRelPath: canonicalRelativePath(realRoot, canonicalAbs),
			absPath: canonicalAbs
		};
	}
}
async function withFileLock(absPath, run) {
	const key = process.platform === "linux" ? absPath : absPath.normalize().toLowerCase();
	const lock = join(tmpdir(), ".omk-lock-" + createHash("sha256").update(key).digest("hex").slice(0, 24));
	for (let attempt = 0;; attempt++) try {
		await mkdir(lock);
		break;
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
		if (attempt >= 100) throw new KbError("kb/path-unavailable", "Document is busy. Retry after the other write completes.", { lock });
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	try {
		return await run();
	} finally {
		await rmdir(lock).catch((error) => {
			console.warn("[oh-my-knowledge] Could not release file lock", error);
		});
	}
}
function isSamePath(a, b, platform = process.platform) {
	if (platform === "win32") return win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase();
	return resolve(a) === resolve(b);
}
async function inspectDirectoryStep(dirPath, stopBase) {
	let linkInfo;
	try {
		linkInfo = await lstat(dirPath);
	} catch (error) {
		const code = error.code;
		if (code === "ENOENT") return "missing";
		if (code === "ENOTDIR") throw new KbError("doc/already-exists", "A file blocks a parent directory segment", { conflict: "parent-not-directory" }, { cause: error });
		throw error;
	}
	if (linkInfo.isSymbolicLink()) {
		let resolvedTarget;
		try {
			resolvedTarget = await realpath(dirPath);
		} catch (error) {
			throw new KbError("kb/path-outside-root", "Directory symlink target cannot be resolved inside knowledge base root", {}, { cause: error });
		}
		if (stopBase !== void 0 && !isWithinRoot(stopBase, resolvedTarget)) throw new KbError("kb/path-outside-root", "Directory symlink escapes knowledge base root");
		if (!(await stat(resolvedTarget)).isDirectory()) throw new KbError("doc/already-exists", "A file already exists on the directory path", { conflict: "parent-not-directory" });
		return "directory";
	}
	if (!linkInfo.isDirectory()) throw new KbError("doc/already-exists", "A file already exists on the directory path", { conflict: "parent-not-directory" });
	return "directory";
}
/**
* Create missing directory segments one level at a time while verifying symlinks and non-directory collisions.
* Avoids recursive `mkdir` root-traversal `EISDIR` failures on Windows virtual/cloud drives (such as Google Drive `G:\`).
* Throws `KbError('doc/already-exists')` (`details.conflict = 'parent-not-directory'`) when a non-directory file blocks any segment,
* and `KbError('kb/path-outside-root')` when a directory symlink is dangling or escapes `existingBaseAbs`.
* @param targetDirAbs - target directory path to ensure; idempotent when `targetDirAbs` already exists as a directory.
* @param existingBaseAbs - when provided, normalizes as an upper containment bound where upward probing stops and symlink targets must remain; when omitted, walks upward until the nearest existing ancestor directory or filesystem root.
*/
async function ensureDirectory(targetDirAbs, existingBaseAbs) {
	const resolvedTarget = resolve(targetDirAbs);
	let stopBase;
	if (existingBaseAbs !== void 0) {
		stopBase = resolve(existingBaseAbs);
		if (!isWithinRoot(stopBase, resolvedTarget)) throw new KbError("kb/path-outside-root", "Target directory escapes expected base root");
	}
	if (await inspectDirectoryStep(resolvedTarget, stopBase) === "directory") return;
	const missing = [resolvedTarget];
	let current = dirname(resolvedTarget);
	while (current !== dirname(current)) {
		if (stopBase !== void 0) {
			if (isSamePath(current, stopBase) || !isWithinRoot(stopBase, current)) break;
		}
		if (await inspectDirectoryStep(current, stopBase) === "directory") break;
		missing.push(current);
		current = dirname(current);
	}
	for (let i = missing.length - 1; i >= 0; i -= 1) {
		const dir = missing[i];
		try {
			await mkdir(dir);
		} catch (error) {
			if (error instanceof KbError) throw error;
			const code = error.code;
			if (code === "EEXIST" || code === "EISDIR" || code === "EPERM") {
				if (await inspectDirectoryStep(dir, stopBase) === "directory") continue;
			}
			throw error;
		}
	}
}
async function removeTempQuietly(tempPath) {
	for (let attempt = 1; attempt <= 3; attempt += 1) try {
		await unlink(tempPath);
		return;
	} catch (error) {
		const code = error.code ?? "";
		if (code === "ENOENT") return;
		if (!TRANSIENT_RENAME_CODES.has(code) || attempt === 3) {
			console.warn("[oh-my-knowledge] Could not remove temporary file", error);
			return;
		}
		await new Promise((resolveTimer) => setTimeout(resolveTimer, 20 * attempt));
	}
}
/**
* Stage `data` in a sibling `.omk-tmp-*` file and publish it to `absPath` without overwriting an existing entry.
* Falls back from `link` to `copyFile(..., COPYFILE_EXCL)` and exclusive `writeFile(..., { flag: 'wx' })` when a
* virtual or FAT volume rejects hard links (including Windows `ERROR_INVALID_FUNCTION -> EISDIR`), removing any partial
* destination file if a fallback write fails mid-stream.
* Throws `KbError('doc/already-exists')` with `details.conflict = 'target'` when `absPath` already exists, or with
* `details.conflict = 'parent-not-directory'` when an ancestor segment is a regular file.
* @param absPath - verified destination file path.
* @param data - file contents to write.
* @param options - optional containment bound (`existingBaseAbs`) forwarded to {@link ensureDirectory}; when omitted, parent creation walks up to the nearest existing ancestor directory.
* @returns written byte size and modification timestamp.
*/
async function createExclusive(absPath, data, options = {}) {
	await ensureDirectory(dirname(absPath), options.existingBaseAbs);
	const temp = join(dirname(absPath), ".omk-tmp-" + randomBytes(12).toString("hex"));
	await writeFile(temp, data, { flag: "wx" }).catch(async (error) => {
		if (error.code !== "EEXIST") await rm(temp, { force: true }).catch(() => void 0);
		throw error;
	});
	try {
		const info = await stat(temp);
		return await withFileLock(absPath, async () => {
			try {
				await link(temp, absPath);
				return info;
			} catch (linkError) {
				const linkCode = linkError.code ?? "";
				if (linkCode === "EEXIST") throw new KbError("doc/already-exists", "Destination path already exists", { conflict: "target" }, { cause: linkError });
				if (await lstat(absPath).catch((lstatErr) => {
					if (lstatErr.code === "ENOENT") return null;
					throw lstatErr;
				}) !== null) throw new KbError("doc/already-exists", "Destination path already exists", { conflict: "target" }, { cause: linkError });
				if (!HARDLINK_FALLBACK_CODES.has(linkCode)) throw linkError;
				try {
					await copyFile(temp, absPath, constants.COPYFILE_EXCL);
					return await stat(absPath);
				} catch (copyError) {
					const copyCode = copyError.code ?? "";
					if (copyCode === "EEXIST") throw new KbError("doc/already-exists", "Destination path already exists", { conflict: "target" }, { cause: copyError });
					const afterCopyExisting = await lstat(absPath).catch((lstatErr) => {
						if (lstatErr.code === "ENOENT") return null;
						throw lstatErr;
					});
					if (afterCopyExisting !== null && afterCopyExisting.isDirectory()) throw new KbError("doc/already-exists", "Destination path already exists", { conflict: "target" }, { cause: copyError });
					if (!COPYFILE_FALLBACK_CODES.has(copyCode)) {
						if (afterCopyExisting !== null) await unlink(absPath).catch(() => void 0);
						throw copyError;
					}
					if (afterCopyExisting !== null) throw new KbError("doc/already-exists", "Destination path already exists", { conflict: "target" }, { cause: copyError });
					try {
						await writeFile(absPath, data, { flag: "wx" });
					} catch (writeError) {
						if ((writeError.code ?? "") === "EEXIST") throw new KbError("doc/already-exists", "Destination path already exists", { conflict: "target" }, { cause: writeError });
						await unlink(absPath).catch(() => void 0);
						throw writeError;
					}
					return await stat(absPath);
				}
			}
		});
	} finally {
		await removeTempQuietly(temp);
	}
}
/**
* Atomically write bytes to a target file via sibling temp file + rename.
* @param absPath - verified destination path.
* @param data - content to write.
* @param options - optional containment bound (`existingBaseAbs`) forwarded to {@link ensureDirectory}; when omitted, parent creation walks up to the nearest existing ancestor directory.
* @returns written byte size and modification timestamp.
*/
async function atomicWriteFile(absPath, data, options = {}) {
	await ensureDirectory(dirname(absPath), options.existingBaseAbs);
	const tempPath = join(dirname(absPath), `.omk-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
	try {
		await writeFile(tempPath, data);
		const info = await stat(tempPath);
		await renameWithRetry(tempPath, absPath);
		return info;
	} catch (error) {
		await rm(tempPath, { force: true }).catch(() => void 0);
		throw error;
	}
}
/**
* Count supported Markdown and reference files in a directory tree.
* @param nodes - tree nodes returned by {@link listKnowledgeTree}.
* @returns markdownCount and sourceCount totals.
*/
function countTreeFiles(nodes) {
	let markdownCount = 0;
	let sourceCount = 0;
	for (const node of nodes) if (node.kind === "folder") {
		const sub = countTreeFiles(node.children);
		markdownCount += sub.markdownCount;
		sourceCount += sub.sourceCount;
	} else if (node.fileKind === "markdown") markdownCount += 1;
	else sourceCount += 1;
	return {
		markdownCount,
		sourceCount
	};
}
/**
* Recursively list visible files and folders inside a knowledge base according to `visibleExtensions`.
* Always skips hidden directories/files, `node_modules`, configured `assetsDir`, and symlinks escaping the KB root
* or targeting `assetsDir`.
* @param kb - target knowledge base record.
* @param visibleExtensions - normalized lowercase extensions (or `*`) to display; defaults to built-in Markdown and reference formats.
* @returns sorted tree nodes (folders first, then files).
*/
async function listKnowledgeTree(kb, visibleExtensions = DEFAULT_VISIBLE_EXTENSIONS) {
	const { realRoot } = await resolveKbPath(kb, "", {
		allowEmpty: true,
		mustExist: true
	});
	const visitedDirs = /* @__PURE__ */ new Set([realRoot]);
	const walk = async (dirAbs, dirRel) => {
		const entries = await readdir(dirAbs, { withFileTypes: true });
		const folders = [];
		const files = [];
		for (const entry of entries) {
			if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
			const rel = dirRel === "" ? entry.name : `${dirRel}/${entry.name}`;
			if (isInsideAssetsDir(rel, kb.assetsDir)) continue;
			const abs = join(dirAbs, entry.name);
			let realEntry;
			try {
				realEntry = await realpath(abs);
			} catch (_brokenSymlink) {
				continue;
			}
			if (!isWithinRoot(realRoot, realEntry)) continue;
			const canonicalRel = canonicalRelativePath(realRoot, realEntry);
			if (isInsideAssetsDir(canonicalRel, kb.assetsDir) || isExcludedKbPath(canonicalRel)) continue;
			let info;
			try {
				info = await stat(realEntry);
			} catch (_unstatableEntry) {
				continue;
			}
			if (info.isDirectory()) {
				if (visitedDirs.has(realEntry)) continue;
				visitedDirs.add(realEntry);
				const children = await walk(realEntry, rel);
				folders.push({
					kind: "folder",
					name: entry.name,
					path: rel,
					children
				});
			} else if (info.isFile()) {
				if (!matchesExtensionAllowlist(rel, visibleExtensions) || !matchesExtensionAllowlist(canonicalRel, visibleExtensions)) continue;
				const fileKind = classifyAnyFileKind(canonicalRel);
				files.push({
					kind: "file",
					name: entry.name,
					path: rel,
					fileKind,
					readOnly: fileKind !== "markdown" && fileKind !== "text",
					size: info.size,
					mtimeMs: info.mtimeMs
				});
			}
		}
		const compareNames = (a, b) => a.name.localeCompare(b.name, void 0, {
			numeric: true,
			sensitivity: "base"
		});
		folders.sort(compareNames);
		files.sort(compareNames);
		return [...folders, ...files];
	};
	return walk(realRoot, "");
}
/**
* Recursively list files visible to AI tools inside a knowledge base: files matching `visibleExtensions`
* united with any additional files permitted by the active AI extension policy (`aiOrganizeExtensions` / `aiEditExtensions`).
* Always skips hidden directories/files, `node_modules`, `assetsDir`, and symlinks targeting `assetsDir` or outside root.
* @param kb - target knowledge base record.
* @param policy - optional active AI extension policy.
* @param visibleExtensions - normalized lowercase extensions (or `*`) visible in the KB directory; defaults to built-in formats.
* @returns sorted agent tree nodes (folders first, then files).
*/
async function listAgentKnowledgeTree(kb, policy, visibleExtensions = DEFAULT_VISIBLE_EXTENSIONS) {
	const { realRoot } = await resolveKbPath(kb, "", {
		allowEmpty: true,
		mustExist: true
	});
	const visitedDirs = /* @__PURE__ */ new Set([realRoot]);
	const walk = async (dirAbs, dirRel) => {
		const entries = await readdir(dirAbs, { withFileTypes: true });
		const folders = [];
		const files = [];
		for (const entry of entries) {
			if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
			const rel = dirRel === "" ? entry.name : `${dirRel}/${entry.name}`;
			if (isInsideAssetsDir(rel, kb.assetsDir)) continue;
			const abs = join(dirAbs, entry.name);
			let realEntry;
			try {
				realEntry = await realpath(abs);
			} catch (_brokenSymlink) {
				continue;
			}
			if (!isWithinRoot(realRoot, realEntry)) continue;
			const canonicalRel = canonicalRelativePath(realRoot, realEntry);
			if (isInsideAssetsDir(canonicalRel, kb.assetsDir) || isExcludedKbPath(canonicalRel)) continue;
			let info;
			try {
				info = await stat(realEntry);
			} catch (_unstatableEntry) {
				continue;
			}
			if (info.isDirectory()) {
				if (visitedDirs.has(realEntry)) continue;
				visitedDirs.add(realEntry);
				const children = await walk(realEntry, rel);
				folders.push({
					kind: "folder",
					name: entry.name,
					path: rel,
					children
				});
			} else if (info.isFile()) {
				const visible = matchesExtensionAllowlist(rel, visibleExtensions) && matchesExtensionAllowlist(canonicalRel, visibleExtensions);
				const editable = policy !== void 0 ? canAiEditTextPath(rel, policy) && canAiEditTextPath(canonicalRel, policy) : isMarkdownPath(rel) && isMarkdownPath(canonicalRel);
				const organizable = policy !== void 0 ? canAiOrganizePath(rel, policy) && canAiOrganizePath(canonicalRel, policy) : false;
				if (!visible && !editable && !organizable) continue;
				const fileKind = classifyAnyFileKind(canonicalRel);
				files.push({
					kind: "file",
					name: entry.name,
					path: rel,
					fileKind,
					readOnly: !editable,
					size: info.size,
					mtimeMs: info.mtimeMs
				});
			}
		}
		const compareNames = (a, b) => a.name.localeCompare(b.name, void 0, {
			numeric: true,
			sensitivity: "base"
		});
		folders.sort(compareNames);
		files.sort(compareNames);
		return [...folders, ...files];
	};
	return walk(realRoot, "");
}
/**
* Read a UTF-8 text document inside a knowledge base and compute its optimistic concurrency version.
* By default restricts to `.md`; pass `allowAnyText: true` after policy validation for custom text extensions.
* @param kb - target knowledge base.
* @param rawPath - relative path to the text file.
* @param options - optional extension policy override.
* @returns loaded document with content and version.
*/
async function readTextDoc(kb, rawPath, options = {}) {
	const { realRoot, relPath, canonicalRelPath, absPath } = await resolveKbPath(kb, rawPath, { mustExist: true });
	if (isInsideAssetsDir(relPath, kb.assetsDir) || isInsideAssetsDir(canonicalRelPath, kb.assetsDir)) throw new KbError("kb/path-outside-root", `Cannot read text files inside assets directory "${kb.assetsDir}"`, { path: relPath });
	if (options.allowAnyText === true) {
		if (isKnownBinaryExtension(relPath) || isKnownBinaryExtension(canonicalRelPath)) throw new KbError("doc/invalid-extension", `Binary file cannot be opened as UTF-8 text: "${relPath}"`, { path: relPath });
	} else if (!isMarkdownPath(relPath) || !isMarkdownPath(canonicalRelPath)) throw new KbError("doc/invalid-extension", `Only .md files can be opened as Markdown notes: "${relPath}"`, { path: relPath });
	const info = await stat(absPath);
	if (!info.isFile()) throw new KbError("doc/not-found", `Path is not a regular file: "${relPath}"`, { path: relPath });
	const rawBytes = await readFile(absPath);
	if (options.allowAnyText === true && hasBinaryNulByte(rawBytes)) throw new KbError("doc/invalid-extension", `Binary file cannot be opened as UTF-8 text: "${relPath}"`, {
		path: relPath,
		binaryDetected: true
	});
	const content = rawBytes.toString("utf8");
	const version = computeDocVersion(info.mtimeMs, info.size, content);
	return {
		kbId: kb.id,
		path: relPath,
		content,
		version,
		mtimeMs: info.mtimeMs,
		size: info.size
	};
}
/**
* Read a Markdown document and compute its optimistic concurrency version.
* @param kb - target knowledge base.
* @param rawPath - relative path to the `.md` file.
* @returns loaded Markdown document.
*/
async function readMarkdownDoc(kb, rawPath) {
	return await readTextDoc(kb, rawPath);
}
/**
* Save a UTF-8 text document with optional optimistic concurrency check (`expectedVersion`).
* By default restricts to `.md`; pass `allowAnyText: true` after policy validation for custom text extensions.
* @param kb - target knowledge base.
* @param rawPath - relative path to the file.
* @param content - full text to persist.
* @param expectedVersion - optional prior version for CAS conflict detection.
* @param options - optional extension policy override.
* @returns saved document with updated version metadata.
*/
async function saveTextDoc(kb, rawPath, content, expectedVersion, options = {}) {
	const { realRoot, relPath, canonicalRelPath, absPath } = await resolveKbPath(kb, rawPath, { mustExist: true });
	if (isInsideAssetsDir(relPath, kb.assetsDir) || isInsideAssetsDir(canonicalRelPath, kb.assetsDir)) throw new KbError("kb/path-outside-root", `Cannot edit text files inside assets directory "${kb.assetsDir}"`, { path: relPath });
	if (options.allowAnyText === true) {
		if (isKnownBinaryExtension(relPath) || isKnownBinaryExtension(canonicalRelPath)) throw new KbError("doc/invalid-extension", `Binary file cannot be edited as UTF-8 text: "${relPath}"`, { path: relPath });
	} else if (!isMarkdownPath(relPath) || !isMarkdownPath(canonicalRelPath)) throw new KbError("doc/invalid-extension", `Only .md files can be edited: "${relPath}"`, { path: relPath });
	return withFileLock(absPath, async () => {
		const current = await readTextDoc(kb, canonicalRelPath, options);
		if (expectedVersion !== void 0 && current.version !== expectedVersion) throw new KbError("doc/version-conflict", `Document "${relPath}" was modified on disk`, {
			kbId: kb.id,
			path: relPath,
			expectedVersion,
			currentVersion: current.version,
			currentContent: current.content
		});
		const info = await atomicWriteFile(absPath, content, { existingBaseAbs: realRoot });
		const version = computeDocVersion(info.mtimeMs, info.size, content);
		return {
			kbId: kb.id,
			path: relPath,
			content,
			version,
			mtimeMs: info.mtimeMs,
			size: info.size
		};
	});
}
/**
* Save a Markdown document with optional optimistic concurrency check (`expectedVersion`).
* @param kb - target knowledge base.
* @param rawPath - relative path to the `.md` file.
* @param content - full Markdown text to persist.
* @param expectedVersion - optional prior version for CAS conflict detection.
* @returns saved Markdown document with updated version metadata.
*/
async function saveMarkdownDoc(kb, rawPath, content, expectedVersion) {
	return await saveTextDoc(kb, rawPath, content, expectedVersion);
}
/**
* Create a new UTF-8 text document inside a knowledge base, refusing to overwrite existing files.
* By default restricts to `.md`; pass `allowAnyText: true` after policy validation for custom text extensions.
* @param kb - target knowledge base.
* @param rawPath - relative path for the new file.
* @param content - optional initial content.
* @param options - optional extension policy override.
* @returns newly created document metadata.
*/
async function createTextDoc(kb, rawPath, content = "", options = {}) {
	const { realRoot, relPath, canonicalRelPath, absPath } = await resolveKbPath(kb, rawPath);
	if (options.allowAnyText === true) {
		if (isKnownBinaryExtension(relPath) || isKnownBinaryExtension(canonicalRelPath)) throw new KbError("doc/invalid-extension", `Binary file cannot be created as UTF-8 text: "${relPath}"`, { path: relPath });
	} else if (!isMarkdownPath(relPath) || !isMarkdownPath(canonicalRelPath)) throw new KbError("doc/invalid-extension", `New notes must end with .md: "${relPath}"`, { path: relPath });
	if (isInsideAssetsDir(relPath, kb.assetsDir) || isInsideAssetsDir(canonicalRelPath, kb.assetsDir)) throw new KbError("kb/path-outside-root", `Cannot create text files inside assets directory "${kb.assetsDir}"`, { path: relPath });
	let info;
	try {
		info = await createExclusive(absPath, content, { existingBaseAbs: realRoot });
	} catch (error) {
		if (error instanceof KbError && error.code === "doc/already-exists") {
			let msg = `Document already exists: "${relPath}"`;
			if (error.details.conflict === "parent-not-directory") msg = `Parent path is an existing file, not a directory: "${relPath}"`;
			throw new KbError("doc/already-exists", msg, {
				kbId: kb.id,
				path: relPath,
				conflict: error.details.conflict
			}, { cause: error });
		}
		throw error;
	}
	const version = computeDocVersion(info.mtimeMs, info.size, content);
	return {
		kbId: kb.id,
		path: relPath,
		content,
		version,
		mtimeMs: info.mtimeMs,
		size: info.size
	};
}
/**
* Create a new Markdown document inside a knowledge base, refusing to overwrite existing files.
* @param kb - target knowledge base.
* @param rawPath - relative path ending in `.md`.
* @param content - optional initial content.
* @returns newly created Markdown document.
*/
async function createMarkdownDoc(kb, rawPath, content = "") {
	return await createTextDoc(kb, rawPath, content);
}
/**
* Create a subdirectory inside a knowledge base.
* Idempotent when `rawPath` already exists as a directory; throws `KbError('doc/already-exists')` when a non-directory
* file occupies `rawPath` or any ancestor segment, and `KbError('kb/path-outside-root')` on reserved `assetsDir` or root escape.
* @param kb - target knowledge base.
* @param rawPath - relative folder path.
* @returns normalized relative path of the ensured directory.
*/
async function createFolder(kb, rawPath) {
	const { realRoot, relPath, canonicalRelPath, absPath } = await resolveKbPath(kb, rawPath);
	if (isInsideAssetsDir(relPath, kb.assetsDir) || isInsideAssetsDir(canonicalRelPath, kb.assetsDir)) throw new KbError("kb/path-outside-root", `Cannot manage reserved assets directory "${kb.assetsDir}"`, { path: relPath });
	try {
		await ensureDirectory(absPath, realRoot);
	} catch (error) {
		if (error instanceof KbError && error.code === "doc/already-exists") throw new KbError("doc/already-exists", `File already exists at folder path: "${relPath}"`, {
			kbId: kb.id,
			path: relPath
		}, { cause: error });
		throw error;
	}
	return relPath;
}
/**
* Move or rename a file or folder inside a knowledge base.
* When `allowSource` is false (AI tool calls), only `.md` files may be moved.
* @param kb - target knowledge base.
* @param rawFrom - source relative path.
* @param rawTo - destination relative path.
* @param options - permission controls.
* @returns normalized source and destination paths.
*/
async function moveEntry(kb, rawFrom, rawTo, options = {}) {
	const from = await resolveKbPath(kb, rawFrom, { mustExist: true });
	const to = await resolveKbPath(kb, rawTo);
	if (from.relPath === to.relPath) return {
		fromPath: from.relPath,
		toPath: to.relPath
	};
	if (isInsideAssetsDir(from.relPath, kb.assetsDir) || isInsideAssetsDir(from.canonicalRelPath, kb.assetsDir) || isInsideAssetsDir(to.relPath, kb.assetsDir) || isInsideAssetsDir(to.canonicalRelPath, kb.assetsDir)) throw new KbError("kb/path-outside-root", "Cannot move entries into or out of assets directory", {
		fromPath: from.relPath,
		toPath: to.relPath
	});
	if (options.allowedExtensions !== void 0 && (isExcludedKbPath(from.relPath) || isExcludedKbPath(from.canonicalRelPath) || isExcludedKbPath(to.relPath) || isExcludedKbPath(to.canonicalRelPath))) throw new KbError("kb/path-outside-root", "Cannot move hidden or excluded directory entries", {
		fromPath: from.relPath,
		toPath: to.relPath
	});
	return withFileLock(from.absPath, () => moveResolved(kb, from, to, options));
}
async function moveResolved(kb, from, to, options) {
	const fromStat = await lstat(from.absPath);
	if (fromStat.isFile()) {
		const fromExt = lowerExtension(from.relPath);
		const fromCanonicalExt = lowerExtension(from.canonicalRelPath);
		const toExt = lowerExtension(to.relPath);
		const toCanonicalExt = lowerExtension(to.canonicalRelPath);
		if (options.allowAnyExtension === true) {
			if (fromExt !== toExt || fromCanonicalExt !== toCanonicalExt) throw new KbError("doc/invalid-extension", `Destination must preserve file extension (${fromCanonicalExt || "none"}): "${to.relPath}"`, {
				fromPath: from.relPath,
				toPath: to.relPath
			});
		} else if (options.allowedExtensions !== void 0) {
			if (!matchesExtensionAllowlist(from.relPath, options.allowedExtensions) || !matchesExtensionAllowlist(from.canonicalRelPath, options.allowedExtensions)) {
				if (options.allowSource === true) throw new KbError("doc/invalid-extension", `File "${from.relPath}" is not permitted by configured visible file extensions`, { path: from.relPath });
				throw new KbError("kb/source-read-only", `File "${from.relPath}" is not permitted by configured AI move/delete extensions`, { path: from.relPath });
			}
			if (!matchesExtensionAllowlist(to.relPath, options.allowedExtensions) || !matchesExtensionAllowlist(to.canonicalRelPath, options.allowedExtensions)) {
				if (options.allowSource === true) throw new KbError("doc/invalid-extension", `Destination "${to.relPath}" is not permitted by configured visible file extensions`, { path: to.relPath });
				throw new KbError("kb/source-read-only", `Destination "${to.relPath}" is not permitted by configured AI move/delete extensions`, { path: to.relPath });
			}
			if (fromExt !== toExt || fromCanonicalExt !== toCanonicalExt) throw new KbError("doc/invalid-extension", `Destination must preserve file extension (${fromCanonicalExt || "none"}): "${to.relPath}"`, {
				fromPath: from.relPath,
				toPath: to.relPath
			});
		} else {
			const fromKind = classifyFileKind(from.relPath);
			const fromCanonicalKind = classifyFileKind(from.canonicalRelPath);
			if (fromKind === void 0 || fromCanonicalKind === void 0 || fromKind !== fromCanonicalKind) throw new KbError("doc/invalid-extension", `Unsupported file type: "${from.relPath}"`, { path: from.relPath });
			if (fromKind !== "markdown" && options.allowSource !== true) throw new KbError("kb/source-read-only", `Reference file "${from.relPath}" is read-only for AI tools`, { path: from.relPath });
			const toKind = classifyFileKind(to.relPath);
			const toCanonicalKind = classifyFileKind(to.canonicalRelPath);
			if (toKind !== fromKind || toCanonicalKind !== fromKind) throw new KbError("doc/invalid-extension", `Destination must preserve file type (${fromKind}): "${to.relPath}"`, {
				fromPath: from.relPath,
				toPath: to.relPath
			});
		}
	} else if (fromStat.isDirectory()) {
		if (options.allowSource !== true) throw new KbError("kb/source-read-only", "AI tools may only move individual files permitted by configured extensions", { path: from.relPath });
		if (!(from.relPath.toLowerCase() === to.relPath.toLowerCase()) && isWithinRoot(from.absPath, to.absPath)) throw new KbError("kb/bad-request", "Cannot move a folder into itself", {
			fromPath: from.relPath,
			toPath: to.relPath
		});
	}
	let caseOnlyRename = false;
	try {
		const toStat = await lstat(to.absPath);
		if (from.relPath.toLowerCase() === to.relPath.toLowerCase() && fromStat.dev === toStat.dev && fromStat.ino === toStat.ino) caseOnlyRename = true;
		else throw new KbError("doc/already-exists", `Target already exists: "${to.relPath}"`, { path: to.relPath });
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	if (caseOnlyRename) {
		const targetAbsPath = resolveCaseOnlyTargetPath(from.absPath, to.relPath);
		if (targetAbsPath === from.absPath) return {
			fromPath: from.relPath,
			toPath: to.relPath
		};
		const stagingPath = join(dirname(targetAbsPath), `.omk-rename-${process.pid}-${randomBytes(6).toString("hex")}`);
		await renameWithRetry(from.absPath, stagingPath);
		try {
			await renameWithRetry(stagingPath, targetAbsPath);
		} catch (error) {
			await renameWithRetry(stagingPath, from.absPath).catch(() => void 0);
			throw error;
		}
	} else {
		await ensureDirectory(dirname(to.absPath), to.realRoot);
		await withFileLock(to.absPath, async () => {
			try {
				await lstat(to.absPath);
				throw new KbError("doc/already-exists", "Move destination already exists", { path: to.relPath });
			} catch (error) {
				if (error.code !== "ENOENT") throw error;
			}
			await renameWithRetry(from.absPath, to.absPath);
		});
	}
	return {
		fromPath: from.relPath,
		toPath: to.relPath
	};
}
/**
* Delete a file or directory inside a knowledge base.
* When `allowSource` is false (AI tool calls), only `.md` files may be deleted.
* @param kb - target knowledge base.
* @param rawPath - relative path to delete.
* @param options - permission and recursion controls.
* @returns deleted normalized path and file kind if it was a file.
*/
async function deleteEntry(kb, rawPath, options = {}) {
	const target = await resolveKbPath(kb, rawPath, { mustExist: true });
	if (isInsideAssetsDir(target.relPath, kb.assetsDir) || isInsideAssetsDir(target.canonicalRelPath, kb.assetsDir)) throw new KbError("kb/path-outside-root", "Cannot delete reserved assets directory entries directly", { path: target.relPath });
	if (options.allowedExtensions !== void 0 && (isExcludedKbPath(target.relPath) || isExcludedKbPath(target.canonicalRelPath))) throw new KbError("kb/path-outside-root", "Cannot delete hidden or excluded directory entries", { path: target.relPath });
	const info = await stat(target.absPath);
	if (info.isFile()) {
		if (options.allowedExtensions !== void 0) {
			if (!matchesExtensionAllowlist(target.relPath, options.allowedExtensions) || !matchesExtensionAllowlist(target.canonicalRelPath, options.allowedExtensions)) {
				if (options.allowSource === true) throw new KbError("doc/invalid-extension", `File "${target.relPath}" is not permitted by configured visible file extensions`, { path: target.relPath });
				throw new KbError("kb/source-read-only", `File "${target.relPath}" is not permitted by configured AI move/delete extensions`, { path: target.relPath });
			}
		} else {
			const isMd = isMarkdownPath(target.relPath) && isMarkdownPath(target.canonicalRelPath);
			const isSource = classifySourceKind(target.relPath) !== void 0 && classifySourceKind(target.canonicalRelPath) !== void 0;
			if (!isMd && !isSource) throw new KbError("doc/invalid-extension", `Unsupported file cannot be deleted via KB API: "${target.relPath}"`, { path: target.relPath });
			if (!isMd && options.allowSource !== true) throw new KbError("kb/source-read-only", `Reference file "${target.relPath}" is read-only for AI tools`, { path: target.relPath });
		}
		await withFileLock(target.absPath, async () => {
			const approved = options.approved;
			if (approved !== void 0) {
				const current = await stat(target.absPath);
				if (approved.absPath !== target.absPath || current.size !== approved.size || computeDocVersion(current.mtimeMs, current.size, await readFile(target.absPath)) !== approved.version) throw new KbError("doc/version-conflict", "The file changed after the deletion preview. Request approval again.");
				approved.signal.throwIfAborted();
			}
			await unlink(target.absPath);
		});
		return {
			path: target.relPath,
			isDirectory: false
		};
	}
	if (info.isDirectory()) {
		if (options.allowSource !== true) throw new KbError("kb/source-read-only", "AI tools may not delete folders", { path: target.relPath });
		if (options.recursive !== true) {
			if ((await readdir(target.absPath)).length > 0) throw new KbError("kb/bad-request", `Folder "${target.relPath}" is not empty`, { path: target.relPath });
		}
		await rm(target.absPath, {
			recursive: true,
			force: false
		});
		return {
			path: target.relPath,
			isDirectory: true
		};
	}
	throw new KbError("doc/not-found", `Unsupported entry type: "${target.relPath}"`, { path: target.relPath });
}
// src/shared/protocol.ts
/** Authenticated Connection RPC channel owned by oh-my-knowledge. */
const KB_RPC_CHANNEL = "/oh-my-knowledge";
/** Authenticated Fetch routes owned by oh-my-knowledge. */
const KB_FETCH_ROUTES = {
	rpc: "/api/oh-my-knowledge/rpc",
	asset: "/api/oh-my-knowledge/asset",
	uploadImage: "/api/oh-my-knowledge/upload",
	uploadSource: "/api/oh-my-knowledge/source-upload",
	source: "/api/oh-my-knowledge/source",
	sourcePdf: "/api/oh-my-knowledge/source-pdf",
	versionBlob: "/api/oh-my-knowledge/version-blob",
	events: "/api/oh-my-knowledge/events"
};
/** RPC method names exposed on {@link KB_RPC_CHANNEL}. */
const KB_RPC_METHODS = {
	ping: "ping",
	kbList: "kb.list",
	kbCreate: "kb.create",
	kbMount: "kb.mount",
	kbUpdate: "kb.update",
	kbRemove: "kb.remove",
	docTree: "doc.tree",
	docRead: "doc.read",
	docSave: "doc.save",
	docCreate: "doc.create",
	docMkdir: "doc.mkdir",
	docMove: "doc.move",
	docDelete: "doc.delete",
	sourceExtracted: "source.extracted",
	sourceTablePage: "source.tablePage",
	searchQuery: "search.query",
	searchReindex: "search.reindex",
	bindingsSet: "bindings.set",
	kbSessionGetOrCreate: "kbSession.getOrCreate",
	kbSessionCreateNew: "kbSession.createNew",
	kbSessionSetEditorContext: "kbSession.setEditorContext",
	editsRevert: "edits.revert",
	editsStatus: "edits.status",
	versionsList: "versions.list",
	versionsRead: "versions.read",
	versionsCreate: "versions.create",
	versionsRestore: "versions.restore",
	settingsGet: "settings.get",
	settingsUpdate: "settings.update",
	settingsReset: "settings.reset",
	pluginUpdateCheck: "plugin.update.check",
	pluginUpdateStart: "plugin.update.start",
	pluginUpdateStatus: "plugin.update.status"
};
z.object({
	plugin: z.literal("oh-my-knowledge"),
	version: z.string(),
	defaultRoot: z.string(),
	defaultAssetsDir: z.string(),
	maxImageBytes: z.number().int().positive(),
	maxSourceFileBytes: z.number().int().positive(),
	maxIndexedTableRows: z.number().int().positive(),
	readyAt: z.number().int().nonnegative()
});
const tagsInputSchema = z.union([z.string().max(500), z.array(z.string().max(64)).max(40)]);
const kbCreateRequestSchema = z.object({
	name: z.string().trim().min(1).max(120),
	description: z.string().trim().max(500).optional(),
	tags: tagsInputSchema.optional(),
	assetsDir: z.string().trim().min(1).max(120).optional(),
	initReadme: z.boolean().optional()
});
const rootPathSchema = z.string().refine((path) => path.trim() !== "");
const kbMountRequestSchema = z.object({
	name: z.string().trim().min(1).max(120).optional(),
	rootPath: rootPathSchema,
	description: z.string().trim().max(500).optional(),
	tags: tagsInputSchema.optional(),
	assetsDir: z.string().trim().min(1).max(120).optional()
});
const kbUpdateRequestSchema = z.object({
	kbId: z.string().min(1),
	name: z.string().trim().min(1).max(120).optional(),
	description: z.string().trim().max(500).optional(),
	tags: tagsInputSchema.optional(),
	rootPath: rootPathSchema.optional(),
	assetsDir: z.string().trim().min(1).max(120).optional()
});
const kbRemoveRequestSchema = z.object({
	kbId: z.string().min(1),
	deleteFiles: z.boolean().optional()
});
const docTreeRequestSchema = z.object({ kbId: z.string().min(1) });
const docReadRequestSchema = z.object({
	kbId: z.string().min(1),
	path: z.string().min(1)
});
const docSaveRequestSchema = z.object({
	kbId: z.string().min(1),
	path: z.string().min(1),
	content: z.string(),
	expectedVersion: z.string().optional(),
	saveOrigin: z.enum(["auto", "manual"]).optional()
});
const docCreateRequestSchema = z.object({
	kbId: z.string().min(1),
	path: z.string().min(1),
	content: z.string().optional()
});
const docMkdirRequestSchema = z.object({
	kbId: z.string().min(1),
	path: z.string().min(1)
});
const docMoveRequestSchema = z.object({
	kbId: z.string().min(1),
	fromPath: z.string().min(1),
	toPath: z.string().min(1)
});
const docDeleteRequestSchema = z.object({
	kbId: z.string().min(1),
	path: z.string().min(1),
	recursive: z.boolean().optional()
});
const sourceExtractedRequestSchema = z.object({
	kbId: z.string().min(1),
	path: z.string().min(1)
});
const sourceTablePageRequestSchema = z.object({
	kbId: z.string().min(1),
	path: z.string().min(1),
	sheet: z.string().optional(),
	rowOffset: z.number().int().nonnegative().optional(),
	pageSize: z.number().int().positive().max(1e3).optional()
});
const knowledgeFileKindSchema = z.enum([
	"markdown",
	"pdf",
	"word",
	"excel",
	"csv",
	"ppt",
	"text",
	"image",
	"file"
]);
const searchQueryRequestSchema = z.object({
	query: z.string().max(400),
	kbIds: z.array(z.string().min(1)).optional(),
	fileKinds: z.array(knowledgeFileKindSchema).optional(),
	limit: z.number().int().positive().max(100).optional()
});
const searchReindexRequestSchema = z.object({
	kbId: z.string().min(1).optional(),
	path: z.string().min(1).optional(),
	force: z.boolean().optional()
}).refine((req) => req.path === void 0 || req.kbId !== void 0, {
	message: "kbId is required when path is specified",
	path: ["kbId"]
});
const bindingsSetRequestSchema = z.object({
	sessionId: z.string().min(1),
	kbIds: z.array(z.string().min(1))
});
const kbSessionRequestSchema = z.object({
	kbId: z.string().min(1),
	docPath: z.string().min(1).optional()
});
const kbSessionContextRequestSchema = z.object({
	sessionId: z.string().min(1),
	context: z.object({
		path: z.string().min(1),
		fileKind: knowledgeFileKindSchema,
		selection: z.object({
			startLine: z.number().int().positive(),
			endLine: z.number().int().positive(),
			text: z.string().max(8e3)
		}).nullable().optional()
	}).nullable()
});
const editsRevertRequestSchema = z.object({
	editId: z.string().min(1),
	force: z.boolean().optional()
});
const editsStatusRequestSchema = z.object({ editId: z.string().min(1) });
const fileVersionSourceSchema = z.enum([
	"auto-save",
	"manual-save",
	"snapshot",
	"ai-edit",
	"upload-overwrite",
	"pre-restore"
]);
const fileVersionEncodingSchema = z.enum(["utf8", "binary"]);
const fileVersionEntrySchema = z.object({
	versionId: z.string().min(1),
	hash: z.string().min(1),
	size: z.number().int().nonnegative(),
	encoding: fileVersionEncodingSchema,
	createdAt: z.number().int().nonnegative(),
	source: fileVersionSourceSchema,
	words: z.number().int().nonnegative().optional(),
	lines: z.number().int().nonnegative().optional(),
	label: z.string().max(120).optional()
});
const versionsListRequestSchema = z.object({
	kbId: z.string().min(1),
	path: z.string().min(1)
});
z.object({
	versions: z.array(fileVersionEntrySchema),
	maxVersions: z.number().int().positive(),
	versionsDir: z.string()
});
const versionsReadRequestSchema = z.object({
	kbId: z.string().min(1),
	path: z.string().min(1),
	versionId: z.string().min(1)
});
z.object({
	entry: fileVersionEntrySchema,
	content: z.string().nullable()
});
const versionsCreateRequestSchema = z.object({
	kbId: z.string().min(1),
	path: z.string().min(1),
	label: z.string().trim().max(120).optional()
});
z.object({
	entry: fileVersionEntrySchema,
	created: z.boolean()
});
const versionsRestoreRequestSchema = z.object({
	kbId: z.string().min(1),
	path: z.string().min(1),
	versionId: z.string().min(1),
	expectedVersion: z.string().optional(),
	force: z.boolean().optional()
});
z.object({
	restoredPath: z.string(),
	version: z.string(),
	size: z.number().int().nonnegative(),
	mtimeMs: z.number(),
	backupEntry: fileVersionEntrySchema.nullable()
});
const settingsUpdateRequestSchema = z.object({
	visibleExtensions: z.union([z.string().max(1e3), z.array(z.string().max(64)).max(200)]).optional(),
	aiOrganizeExtensions: z.union([z.string().max(1e3), z.array(z.string().max(64)).max(200)]).optional(),
	aiEditExtensions: z.union([z.string().max(1e3), z.array(z.string().max(64)).max(200)]).optional(),
	versionsDir: z.string().max(1e3).optional(),
	maxFileVersions: z.number().int().min(1).max(100).optional()
});
z.object({
	visibleExtensions: z.array(z.string()),
	aiOrganizeExtensions: z.array(z.string()),
	aiEditExtensions: z.array(z.string()),
	versionsDir: z.string(),
	maxFileVersions: z.number().int().positive(),
	defaults: z.object({
		visibleExtensions: z.array(z.string()),
		aiOrganizeExtensions: z.array(z.string()),
		aiEditExtensions: z.array(z.string()),
		versionsDir: z.string(),
		maxFileVersions: z.number().int().positive()
	})
});
const pluginUpdateSourceKindSchema = z.enum([
	"git",
	"registry",
	"local",
	"unavailable"
]);
const pluginUpdateCheckRequestSchema = z.object({ force: z.boolean().optional() });
z.object({
	packageName: z.string(),
	currentVersion: z.string(),
	currentCommit: z.string().nullable(),
	sourceKind: pluginUpdateSourceKindSchema,
	sourceLabel: z.string(),
	sourceSpec: z.string().nullable(),
	updateAvailable: z.boolean(),
	canUpdate: z.boolean(),
	latestVersion: z.string().nullable(),
	latestCommit: z.string().nullable(),
	targetSpec: z.string().nullable(),
	checkedAt: z.number().int().nonnegative(),
	fromCache: z.boolean(),
	error: z.string().nullable()
});
const pluginUpdateStepSchema = z.enum([
	"idle",
	"checking",
	"removing",
	"installing",
	"restoring",
	"completed",
	"restart-required",
	"failed"
]);
const pluginUpdateStartRequestSchema = z.object({});
z.object({
	running: z.boolean(),
	step: pluginUpdateStepSchema,
	sourceKind: pluginUpdateSourceKindSchema,
	fromVersion: z.string(),
	fromCommit: z.string().nullable(),
	toVersion: z.string().nullable(),
	toCommit: z.string().nullable(),
	logs: z.array(z.string()),
	restartRequired: z.boolean(),
	restoredPrevious: z.boolean(),
	error: z.string().nullable(),
	startedAt: z.number().int().nonnegative().nullable(),
	finishedAt: z.number().int().nonnegative().nullable()
});
// src/shared/projection.ts
/** Projection key exposed to browser clients via `useProjection('ohMyKnowledge')`. */
const KB_PROJECTION_KEY = "ohMyKnowledge";
// src/agent/session-records.ts
function hasRecordApi(api) {
	return "appendPluginRecord" in api && typeof api.appendPluginRecord === "function" && "pluginRecordOf" in api && typeof api.pluginRecordOf === "function";
}
async function loadRecordApi() {
	if (hasRecordApi(session)) return session;
	const store = await import("@deepseek-ai/dsh-session-store");
	if (!hasRecordApi(store)) throw new TypeError("The installed DSH runtime lacks session record support.");
	return store;
}
// src/agent/projection.ts
/** Durable plugin record type tags written to the Session log (ignorable by older readers). */
const KB_RECORD_TYPES = {
	bindings: "plugin:oh-my-knowledge/bindings",
	editorSession: "plugin:oh-my-knowledge/editor-session",
	editorContext: "plugin:oh-my-knowledge/editor-context"
};
const editorContextSchema = z.object({
	path: z.string(),
	fileKind: knowledgeFileKindSchema,
	selection: z.object({
		startLine: z.number().int().positive(),
		endLine: z.number().int().positive(),
		text: z.string().max(8e3)
	}).nullable().optional()
});
const kbProjectionViewSchema = z.object({
	mode: z.enum(["qa", "kb-editor"]),
	kbIds: z.array(z.string()),
	editorKbId: z.string().nullable(),
	editorContext: editorContextSchema.nullable()
});
const kbProjectionStateSchema = kbProjectionViewSchema;
const bindingsRecordSchema = z.object({ kbIds: z.array(z.string()) });
const editorSessionRecordSchema = z.object({ editorKbId: z.string() });
/** Copy a string so V8 sliced substrings cannot retain a large parent document in Session memory. */
function detachString(value) {
	return value.length === 0 ? "" : Buffer.from(value, "utf16le").toString("utf16le");
}
function sameStringArray(a, b) {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
	return true;
}
function sameEditorContext(a, b) {
	if (a === b) return true;
	if (a === null || b === null) return false;
	if (a.path !== b.path || a.fileKind !== b.fileKind) return false;
	const sa = a.selection ?? null;
	const sb = b.selection ?? null;
	if (sa === sb) return true;
	if (sa === null || sb === null) return false;
	return sa.startLine === sb.startLine && sa.endLine === sb.endLine && sa.text === sb.text;
}
function detachEditorContext(ctx) {
	if (ctx === null) return null;
	return {
		path: detachString(ctx.path),
		fileKind: ctx.fileKind,
		selection: ctx.selection != null ? {
			startLine: ctx.selection.startLine,
			endLine: ctx.selection.endLine,
			text: detachString(ctx.selection.text.slice(0, 8e3))
		} : null
	};
}
const INITIAL_PROJECTION_STATE = Object.freeze({
	mode: "qa",
	kbIds: [],
	editorKbId: null,
	editorContext: null
});
/**
* Pure fold function mapping one durable plugin record onto the Session's KB projection state.
* Preserves exact `state` reference (`Object.is`) whenever projected values do not change.
* @param state - previous projection state.
* @param record - decoded plugin record `{ type, data }`.
* @returns next projection state (or `state` when unchanged).
*/
function foldKbRecord(state, record) {
	if (record.type === KB_RECORD_TYPES.bindings) {
		const parsed = bindingsRecordSchema.safeParse(record.data);
		if (!parsed.success) return state;
		const unique = state.mode === "kb-editor" && state.editorKbId !== null ? [state.editorKbId, ...new Set(parsed.data.kbIds.filter((id) => id !== state.editorKbId))] : [...new Set(parsed.data.kbIds)];
		if (sameStringArray(state.kbIds, unique)) return state;
		return {
			...state,
			kbIds: unique
		};
	}
	if (record.type === KB_RECORD_TYPES.editorSession) {
		const parsed = editorSessionRecordSchema.safeParse(record.data);
		if (!parsed.success) return state;
		const nextKbIds = state.mode === "kb-editor" && state.editorKbId === parsed.data.editorKbId ? [parsed.data.editorKbId, ...state.kbIds.filter((id) => id !== parsed.data.editorKbId)] : [parsed.data.editorKbId];
		if (state.mode === "kb-editor" && state.editorKbId === parsed.data.editorKbId && sameStringArray(state.kbIds, nextKbIds)) return state;
		return {
			...state,
			mode: "kb-editor",
			editorKbId: parsed.data.editorKbId,
			kbIds: nextKbIds
		};
	}
	if (record.type === KB_RECORD_TYPES.editorContext) {
		const rawContext = record.data !== null && typeof record.data === "object" && "context" in record.data ? record.data.context : record.data;
		if (rawContext === null) return state.editorContext === null ? state : {
			...state,
			editorContext: null
		};
		const parsed = editorContextSchema.safeParse(rawContext);
		if (!parsed.success) return state;
		const nextCtx = detachEditorContext(parsed.data);
		if (sameEditorContext(state.editorContext, nextCtx)) return state;
		return {
			...state,
			editorContext: nextCtx
		};
	}
	return state;
}
/**
* Create the DSH `ProjectionDefinition` for `ohMyKnowledge`.
* @returns projection definition ready for `ctx.sessionProjections.register`.
*/
function createKbProjection({ pluginRecordOf }) {
	return {
		key: KB_PROJECTION_KEY,
		stateVersion: 1,
		stateSchema: kbProjectionStateSchema,
		wire: {
			viewSchema: kbProjectionViewSchema,
			view: (state) => state,
			summary: false
		},
		init: () => INITIAL_PROJECTION_STATE,
		apply: (state, event) => {
			const record = pluginRecordOf(event);
			if (record === void 0) return state;
			if (!record.type.startsWith("plugin:oh-my-knowledge/")) return state;
			return foldKbRecord(state, record);
		}
	};
}
/** Reader/writer facade over `ctx.sessionProjections` with bounded pending-session queue for draft conversations. */
var KbSessionStateService = class KbSessionStateService {
	records;
	reader;
	pendingBindings = /* @__PURE__ */ new Map();
	constructor(records, reader) {
		this.records = records;
		this.reader = reader;
	}
	/** Only expose consumers after the host has registered the authoritative projection. */
	static async register(ctx) {
		const records = await loadRecordApi();
		const registration = ctx.sessionProjections.register(createKbProjection(records));
		let active = true;
		ctx.effect(() => async () => {
			active = false;
			await (await Promise.resolve(registration).catch(() => void 0))?.dispose();
		}, "oh-my-knowledge: session projection");
		const handle = await registration;
		if (!active) throw new DOMException("Plugin unloaded during projection registration", "AbortError");
		const service = new KbSessionStateService(records, handle);
		service.listen(ctx);
		return service;
	}
	listen(ctx) {
		ctx.on("agent/created", ({ agent: { session } }) => {
			const pending = this.pendingBindings.get(session.id);
			if (pending !== void 0) this.setBindings(session, pending);
		});
		ctx.on("session/disposed", (session) => {
			this.pendingBindings.delete(session.id);
		});
	}
	/**
	* Queue KB bindings for a draft/unopened session ID until `agent/created` fires.
	* Bounded to 100 entries to prevent unbounded memory growth from abandoned drafts.
	* @param sessionId - target Session ID not yet materialized in `SessionStore`.
	* @param kbIds - validated attached KB IDs.
	* @returns projected view matching the queued bindings.
	*/
	setPendingBindings(sessionId, kbIds) {
		const unique = [...new Set(kbIds.map((id) => detachString(id)))];
		if (unique.length === 0) this.pendingBindings.delete(sessionId);
		else {
			if (this.pendingBindings.size >= 100 && !this.pendingBindings.has(sessionId)) {
				const oldestKey = this.pendingBindings.keys().next().value;
				if (oldestKey !== void 0) this.pendingBindings.delete(oldestKey);
			}
			this.pendingBindings.set(sessionId, unique);
		}
		return {
			mode: "qa",
			kbIds: unique,
			editorKbId: null,
			editorContext: null
		};
	}
	stateOf(session) {
		return this.reader.stateOf(session);
	}
	/**
	* Append a durable bindings update to a Session so Model-visible state stays logged.
	* @param session - target Session.
	* @param kbIds - ordered attached KB identifiers.
	*/
	setBindings(session, kbIds) {
		const rawUnique = [...new Set(kbIds.map((id) => detachString(id)))];
		this.pendingBindings.delete(session.id);
		const current = this.stateOf(session);
		const unique = current.mode === "kb-editor" && current.editorKbId !== null ? [current.editorKbId, ...rawUnique.filter((id) => id !== current.editorKbId)] : rawUnique;
		if (sameStringArray(current.kbIds, unique)) return current;
		this.records.appendPluginRecord(session, KB_RECORD_TYPES.bindings, { kbIds: unique });
		return this.stateOf(session);
	}
	/**
	* Mark a Session as an isolated Knowledge Base editor session bound to one KB.
	* @param session - newly created side Session.
	* @param editorKbId - knowledge base ID owned by this editor session.
	*/
	markEditorSession(session, editorKbId) {
		const cleanId = detachString(editorKbId);
		this.records.appendPluginRecord(session, KB_RECORD_TYPES.editorSession, { editorKbId: cleanId });
		return this.stateOf(session);
	}
	/**
	* Record the active document/reference and optional text selection for a KB editor session.
	* @param session - KB editor Session.
	* @param context - active file/selection context or null.
	*/
	setEditorContext(session, context) {
		const cleanContext = detachEditorContext(context);
		const current = this.stateOf(session);
		if (sameEditorContext(current.editorContext, cleanContext)) return current;
		this.records.appendPluginRecord(session, KB_RECORD_TYPES.editorContext, { context: cleanContext });
		return this.stateOf(session);
	}
};
// src/agent/editor-tools.ts
/** Cap per-field diff text stored inside durable Session `presentationMeta` (full snapshot lives in `KbUndoLog`). */
const MAX_META_CONTENT_CHARS = 12e3;
/** Maximum byte size for treating a deleted file as inline UTF-8 text in undo-log.json (larger files use blob backup). */
const MAX_INLINE_TEXT_UNDO_BYTES = 2097152;
/** Default cap for binary undo blob backups when not supplied by plugin config. */
const DEFAULT_MAX_DELETE_BACKUP_BYTES = 52428800;
const DEFAULT_POLICY = {
	aiOrganizeExtensions: DEFAULT_AI_ORGANIZE_EXTENSIONS,
	aiEditExtensions: DEFAULT_AI_EDIT_EXTENSIONS
};
function formatByteSize(bytes) {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / 1048576).toFixed(1)} MB`;
}
function buildBoundedEditMeta(input) {
	const beforeTruncated = input.beforeContent.length > MAX_META_CONTENT_CHARS;
	const afterTruncated = input.afterContent.length > MAX_META_CONTENT_CHARS;
	const beforeSlice = beforeTruncated ? `${input.beforeContent.slice(0, MAX_META_CONTENT_CHARS)}\n…[truncated]` : input.beforeContent;
	const afterSlice = afterTruncated ? `${input.afterContent.slice(0, MAX_META_CONTENT_CHARS)}\n…[truncated]` : input.afterContent;
	return {
		editId: detachString(input.editId),
		kbId: input.kbId,
		op: input.op,
		path: detachString(input.path),
		...input.fromPath !== void 0 ? { fromPath: detachString(input.fromPath) } : {},
		beforeContent: detachString(beforeSlice),
		afterContent: detachString(afterSlice),
		...beforeTruncated || afterTruncated ? { truncated: true } : {}
	};
}
const editOutput = {
	schema: {
		type: "object",
		additionalProperties: false,
		properties: {
			content: {
				type: "string",
				required: true
			},
			meta: {
				type: "json",
				required: true
			}
		}
	},
	render: (_args, value) => [{
		type: "text",
		text: value.content
	}],
	presentationMeta: (_args, value) => ({ kbEdit: value.meta })
};
function assertCanEditText(path, policy) {
	if (!canAiEditTextPath(path, policy)) {
		if (isKnownBinaryExtension(path) && policy.aiEditExtensions.includes("*")) throw new KbToolError("KB_BINARY_NOT_EDITABLE", `Binary file "${path}" cannot be modified by UTF-8 text-editing tools. Use kb_move or kb_delete if its extension is enabled in plugin settings.`);
		throw new KbToolError("KB_SOURCE_READ_ONLY", `Text-editing tools are currently restricted to [${formatExtensionList(policy.aiEditExtensions)}]. Configure allowed suffixes in plugin settings: "${path}"`);
	}
}
function assertCanOrganize(path, policy) {
	if (!canAiOrganizePath(path, policy)) throw new KbToolError("KB_SOURCE_READ_ONLY", `Move/delete tools are currently restricted to [${formatExtensionList(policy.aiOrganizeExtensions)}]. Configure allowed suffixes in plugin settings: "${path}"`);
}
/**
* Create the 5 write tools scoped to a single Knowledge Base editor session:
* `kb_edit`, `kb_write`, `kb_create`, `kb_move`, and `kb_delete`.
* Each tool enforces the live user-configured suffix allowlists (`aiEditExtensions` / `aiOrganizeExtensions`),
* always blocks known binary formats from UTF-8 text editing, and preserves file extensions on `kb_move`.
* @param deps - scoped KB ID, Host services, policy reader, undo log, and delete confirmation hook.
* @returns array of DSH ToolDefinitions.
*/
function createKbEditorWriteTools(deps) {
	const { kbId, registry, undoLog, events, watcher } = deps;
	const readPolicy = async () => await deps.getAiPolicy?.() ?? DEFAULT_POLICY;
	const maxDeleteBackupBytes = deps.maxDeleteBackupBytes ?? DEFAULT_MAX_DELETE_BACKUP_BYTES;
	return [
		defineTool({
			name: "kb_edit",
			description: "Apply an exact search-and-replace edit to an existing allowed text document (default .md; configurable in plugin settings) in the current knowledge base. Saves immediately and records an undo snapshot.",
			parameters: {
				path: {
					type: "string",
					required: true,
					description: "Relative path to the allowed text file (default .md)."
				},
				oldText: {
					type: "string",
					required: true,
					description: "Exact existing text block to replace (must match uniquely unless replaceAll is true)."
				},
				newText: {
					type: "string",
					required: true,
					description: "Replacement text."
				},
				replaceAll: {
					type: "boolean",
					description: "Replace every occurrence of oldText (default false)."
				}
			},
			output: editOutput,
			async execute(args, exec) {
				if (args.oldText === "") throw new ToolArgsError(["oldText must not be empty; use kb_write to overwrite an entire document"]);
				try {
					const policy = await readPolicy();
					assertCanEditText(args.path, policy);
					const kb = await registry.get(kbId);
					const resolved = await resolveKbPath(kb, args.path, { mustExist: true });
					if (isInsideAssetsDir(resolved.relPath, kb.assetsDir) || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir)) throw new KbToolError("KB_PATH_OUTSIDE_ROOT", `Cannot edit files inside reserved assets directory "${kb.assetsDir}".`);
					assertCanEditText(resolved.canonicalRelPath, policy);
					const current = await readTextDoc(kb, resolved.relPath, { allowAnyText: true });
					const occurrences = current.content.split(args.oldText).length - 1;
					if (occurrences === 0) throw new KbToolError("KB_EDIT_MATCH_FAILED", `oldText was not found in "${current.path}". Read the document first with kb_read to verify exact text.`);
					if (occurrences > 1 && args.replaceAll !== true) throw new KbToolError("KB_EDIT_MATCH_FAILED", `oldText matched ${occurrences} locations in "${current.path}". Provide more surrounding context or set replaceAll=true.`);
					const nextContent = args.replaceAll === true ? current.content.replaceAll(args.oldText, () => args.newText) : current.content.replace(args.oldText, () => args.newText);
					const { entry, result: saved } = await undoLog.commit({
						kbId: kb.id,
						op: "edit",
						path: current.path,
						beforeContent: current.content,
						afterContent: nextContent
					}, () => {
						exec.signal.throwIfAborted();
						watcher.markInternalWrite(kb.id, current.path);
						return saveTextDoc(kb, current.path, nextContent, current.version, { allowAnyText: true });
					});
					await deps.onContentUpdated?.(kb.id, saved.path, current.content);
					events.emit({
						type: "doc/changed",
						kbId: kb.id,
						path: saved.path,
						origin: "ai",
						version: saved.version
					});
					deps.onDocumentChanged?.(kb.id, saved.path);
					const meta = buildBoundedEditMeta({
						editId: entry.editId,
						kbId: kb.id,
						op: "edit",
						path: saved.path,
						beforeContent: current.content,
						afterContent: saved.content
					});
					return {
						content: `Edited "${saved.path}" successfully (editId: ${entry.editId}).`,
						meta
					};
				} catch (error) {
					throw toKbToolError(error, exec.signal);
				}
			},
			presentCall: (args) => ({
				card: "generic",
				title: `Edit ${args.path}`,
				kind: "edit",
				rawInput: args.path
			})
		}),
		defineTool({
			name: "kb_write",
			description: "Overwrite an entire existing allowed text document (default .md; configurable in plugin settings) in the current knowledge base. Saves immediately and records an undo snapshot.",
			parameters: {
				path: {
					type: "string",
					required: true,
					description: "Relative path to the existing allowed text file."
				},
				content: {
					type: "string",
					required: true,
					description: "Full new text content."
				}
			},
			output: editOutput,
			async execute(args, exec) {
				try {
					const policy = await readPolicy();
					assertCanEditText(args.path, policy);
					const kb = await registry.get(kbId);
					const resolved = await resolveKbPath(kb, args.path, { mustExist: true });
					if (isInsideAssetsDir(resolved.relPath, kb.assetsDir) || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir)) throw new KbToolError("KB_PATH_OUTSIDE_ROOT", `Cannot edit files inside reserved assets directory "${kb.assetsDir}".`);
					assertCanEditText(resolved.canonicalRelPath, policy);
					const current = await readTextDoc(kb, resolved.relPath, { allowAnyText: true });
					const { entry, result: saved } = await undoLog.commit({
						kbId: kb.id,
						op: "write",
						path: current.path,
						beforeContent: current.content,
						afterContent: args.content
					}, () => {
						exec.signal.throwIfAborted();
						watcher.markInternalWrite(kb.id, current.path);
						return saveTextDoc(kb, current.path, args.content, current.version, { allowAnyText: true });
					});
					await deps.onContentUpdated?.(kb.id, saved.path, current.content);
					events.emit({
						type: "doc/changed",
						kbId: kb.id,
						path: saved.path,
						origin: "ai",
						version: saved.version
					});
					deps.onDocumentChanged?.(kb.id, saved.path);
					const meta = buildBoundedEditMeta({
						editId: entry.editId,
						kbId: kb.id,
						op: "write",
						path: saved.path,
						beforeContent: current.content,
						afterContent: saved.content
					});
					return {
						content: `Saved "${saved.path}" (${saved.size} bytes, editId: ${entry.editId}).`,
						meta
					};
				} catch (error) {
					throw toKbToolError(error, exec.signal);
				}
			},
			presentCall: (args) => ({
				card: "generic",
				title: `Write ${args.path}`,
				kind: "edit",
				rawInput: args.path
			})
		}),
		defineTool({
			name: "kb_create",
			description: "Create a new allowed text document (default .md; configurable in plugin settings) in the current knowledge base (refuses to overwrite existing files).",
			parameters: {
				path: {
					type: "string",
					required: true,
					description: "Relative path for the new file (e.g. notes/summary.md)."
				},
				content: {
					type: "string",
					required: true,
					description: "Initial file content."
				}
			},
			output: editOutput,
			async execute(args, exec) {
				try {
					const policy = await readPolicy();
					assertCanEditText(args.path, policy);
					const kb = await registry.get(kbId);
					const resolved = await resolveKbPath(kb, args.path);
					if (isInsideAssetsDir(resolved.relPath, kb.assetsDir) || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir)) throw new KbToolError("KB_PATH_OUTSIDE_ROOT", `Cannot create files inside reserved assets directory "${kb.assetsDir}".`);
					assertCanEditText(resolved.canonicalRelPath, policy);
					const { entry, result: created } = await undoLog.commit({
						kbId: kb.id,
						op: "create",
						path: resolved.relPath,
						beforeContent: null,
						afterContent: args.content
					}, () => {
						exec.signal.throwIfAborted();
						watcher.markInternalWrite(kb.id, resolved.relPath);
						return createTextDoc(kb, resolved.relPath, args.content, { allowAnyText: true });
					});
					events.emit({
						type: "tree/changed",
						kbId: kb.id,
						path: created.path
					});
					deps.onDocumentChanged?.(kb.id, created.path);
					const meta = buildBoundedEditMeta({
						editId: entry.editId,
						kbId: kb.id,
						op: "create",
						path: created.path,
						beforeContent: "",
						afterContent: created.content
					});
					return {
						content: `Created "${created.path}" (editId: ${entry.editId}).`,
						meta
					};
				} catch (error) {
					throw toKbToolError(error, exec.signal);
				}
			},
			presentCall: (args) => ({
				card: "generic",
				title: `Create ${args.path}`,
				kind: "edit",
				rawInput: args.path
			})
		}),
		defineTool({
			name: "kb_move",
			description: "Rename or move a file with an allowed extension (default .md; configurable in plugin settings) within the current knowledge base while preserving its file extension.",
			parameters: {
				fromPath: {
					type: "string",
					required: true,
					description: "Current relative path of the file."
				},
				toPath: {
					type: "string",
					required: true,
					description: "Destination relative path with the same file extension."
				}
			},
			output: editOutput,
			async execute(args, exec) {
				try {
					const policy = await readPolicy();
					assertCanOrganize(args.fromPath, policy);
					assertCanOrganize(args.toPath, policy);
					const fromExt = lowerExtension(args.fromPath);
					if (fromExt !== lowerExtension(args.toPath)) throw new KbToolError("KB_INVALID_EXTENSION", `kb_move must preserve file extension (${fromExt || "none"}): "${args.fromPath}" → "${args.toPath}"`);
					const kb = await registry.get(kbId);
					const from = await resolveKbPath(kb, args.fromPath, { mustExist: true });
					const to = await resolveKbPath(kb, args.toPath);
					const { entry, result: moved } = await undoLog.commit({
						kbId: kb.id,
						op: "move",
						path: to.relPath,
						fromPath: from.relPath,
						beforeContent: null,
						afterContent: null
					}, () => {
						exec.signal.throwIfAborted();
						watcher.markInternalWrite(kb.id, args.fromPath);
						watcher.markInternalWrite(kb.id, args.toPath);
						return moveEntry(kb, from.relPath, to.relPath, { allowedExtensions: policy.aiOrganizeExtensions });
					});
					await deps.onPathMoved?.(kb.id, moved.fromPath, moved.toPath);
					events.emit({
						type: "tree/changed",
						kbId: kb.id,
						path: moved.toPath
					});
					deps.onDocumentChanged?.(kb.id);
					const meta = buildBoundedEditMeta({
						editId: entry.editId,
						kbId: kb.id,
						op: "move",
						path: moved.toPath,
						fromPath: moved.fromPath,
						beforeContent: moved.fromPath,
						afterContent: moved.toPath
					});
					return {
						content: `Moved "${moved.fromPath}" to "${moved.toPath}" (editId: ${entry.editId}).`,
						meta
					};
				} catch (error) {
					throw toKbToolError(error, exec.signal);
				}
			},
			presentCall: (args) => ({
				card: "generic",
				title: `Move ${args.fromPath}`,
				kind: "edit",
				rawInput: `${args.fromPath} → ${args.toPath}`
			})
		}),
		defineTool({
			name: "kb_delete",
			description: "Delete a file with an allowed extension (default .md; configurable in plugin settings) in the current knowledge base. Always requires explicit user confirmation and records a recoverable undo snapshot.",
			parameters: { path: {
				type: "string",
				required: true,
				description: "Relative path of the file to delete."
			} },
			output: editOutput,
			async execute(args, exec) {
				try {
					const policy = await readPolicy();
					assertCanOrganize(args.path, policy);
					const kb = await registry.get(kbId);
					const resolved = await resolveKbPath(kb, args.path, { mustExist: true });
					if (isInsideAssetsDir(resolved.relPath, kb.assetsDir) || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir)) throw new KbToolError("KB_PATH_OUTSIDE_ROOT", `Cannot delete files inside reserved assets directory "${kb.assetsDir}".`);
					assertCanOrganize(resolved.canonicalRelPath, policy);
					const info = await stat(resolved.absPath);
					if (!info.isFile()) throw new KbToolError("KB_SOURCE_READ_ONLY", `AI tools may only delete regular files, not directories: "${resolved.relPath}"`);
					if (info.size > maxDeleteBackupBytes) throw new KbToolError("KB_BACKUP_TOO_LARGE", "File exceeds the undo backup limit of " + formatByteSize(maxDeleteBackupBytes) + ". Deletion refused.");
					const rawBytes = await readFile(resolved.absPath, { signal: exec.signal });
					if (rawBytes.length !== info.size) throw new KbToolError("KB_DOC_CONFLICT", "File changed while reading the deletion preview.");
					const version = computeDocVersion(info.mtimeMs, info.size, rawBytes);
					const decoded = !isKnownBinaryExtension(resolved.relPath) && !isKnownBinaryExtension(resolved.canonicalRelPath) && info.size <= MAX_INLINE_TEXT_UNDO_BYTES && !hasBinaryNulByte(rawBytes) ? rawBytes.toString("utf8") : null;
					const textContent = decoded !== null && rawBytes.equals(Buffer.from(decoded)) ? decoded : null;
					const binarySummary = `[Binary file: ${resolved.relPath} (${formatByteSize(info.size)})]`;
					const outcome = await deps.confirmDelete?.({
						kbId: kb.id,
						path: resolved.relPath,
						preview: textContent?.slice(0, 300) ?? binarySummary,
						signal: exec.signal,
						agent: exec.agent,
						callId: exec.callId
					});
					exec.signal.throwIfAborted();
					if (outcome !== "approved") throw new KbToolError("KB_DELETE_UNCONFIRMED", `Deletion of "${resolved.relPath}" requires one-time approval from the host.`);
					const { entry } = await undoLog.commit({
						kbId: kb.id,
						op: "delete",
						path: resolved.relPath,
						beforeContent: textContent,
						...textContent === null ? { beforeBytes: rawBytes } : {},
						afterContent: null
					}, async () => {
						const liveKb = await registry.get(kbId);
						const currentPolicy = await readPolicy();
						assertCanOrganize(resolved.relPath, currentPolicy);
						assertCanOrganize(resolved.canonicalRelPath, currentPolicy);
						exec.signal.throwIfAborted();
						watcher.markInternalWrite(kb.id, resolved.relPath);
						return deleteEntry(liveKb, resolved.relPath, {
							allowedExtensions: currentPolicy.aiOrganizeExtensions,
							approved: {
								absPath: resolved.absPath,
								version,
								size: info.size,
								signal: exec.signal
							}
						});
					});
					await deps.onPathDeleted?.(kb.id, resolved.relPath);
					events.emit({
						type: "tree/changed",
						kbId: kb.id,
						path: resolved.relPath
					});
					deps.onDocumentChanged?.(kb.id, resolved.relPath);
					const meta = buildBoundedEditMeta({
						editId: entry.editId,
						kbId: kb.id,
						op: "delete",
						path: resolved.relPath,
						beforeContent: textContent ?? binarySummary,
						afterContent: ""
					});
					return {
						content: `Deleted "${resolved.relPath}" (recoverable via editId: ${entry.editId}).`,
						meta
					};
				} catch (error) {
					throw toKbToolError(error, exec.signal);
				}
			},
			presentCall: (args) => ({
				card: "generic",
				title: `Delete ${args.path}`,
				kind: "edit",
				rawInput: args.path
			})
		})
	];
}
// src/agent/kb-session.ts
const MAX_IDLE_EDITOR_HANDLES = 8;
function tryNormalizePersistedPath(rawPath) {
	try {
		return normalizeRelativePath(rawPath);
	} catch (_invalidPath) {
		return null;
	}
}
function normalizeOptionalDocPath(raw) {
	if (raw === void 0) return void 0;
	try {
		return normalizeRelativePath(raw);
	} catch (error) {
		throw new KbError("kb/path-outside-root", error instanceof Error ? error.message : String(error), { path: raw }, { cause: error });
	}
}
function scopeKeyOf(kbId, docPath) {
	return docPath === void 0 ? `${kbId}\0` : `${kbId}\0${docPath}`;
}
function matchesPathOrDescendant$1(candidate, prefix) {
	return candidate === prefix || candidate.startsWith(`${prefix}/`);
}
function rewritePathPrefix$1(candidate, fromPrefix, toPrefix) {
	if (candidate === fromPrefix) return toPrefix;
	if (candidate.startsWith(`${fromPrefix}/`)) return `${toPrefix}${candidate.slice(fromPrefix.length)}`;
	return candidate;
}
function isUnsupportedSideOriginError(error) {
	return error instanceof Error && /session header origin must be "subagent"/i.test(error.message);
}
/**
* Manages Knowledge Base AI editing Sessions (`origin: 'side'` on DSH >=0.2.3, omitted on DSH <=0.2.2)
* using DSH's default Agent preset so external plugins, skills, MCP, and standard tools work just like
* a regular new conversation, with KB write tools overlaid onto `agent.ctx`.
*/
var KbEditorSessionService = class {
	ctx;
	deps;
	activeByKb = /* @__PURE__ */ new Map();
	historyByKb = /* @__PURE__ */ new Map();
	activeByKbFile = /* @__PURE__ */ new Map();
	historyByKbFile = /* @__PURE__ */ new Map();
	ownedHandles = /* @__PURE__ */ new Map();
	inflightByScope = /* @__PURE__ */ new Map();
	attachedContexts = /* @__PURE__ */ new WeakSet();
	supportsSideOrigin = true;
	loaded = false;
	disposed = false;
	writeQueue = Promise.resolve();
	storePath;
	constructor(ctx, storageDir, deps) {
		this.ctx = ctx;
		this.deps = deps;
		this.storePath = join(storageDir, "kb-sessions.json");
		this.installLifecycleHooks();
	}
	enqueue(fn) {
		const next = this.writeQueue.then(fn, fn);
		this.writeQueue = next.then(() => void 0, () => void 0);
		return next;
	}
	installLifecycleHooks() {
		this.ctx.on("agent/created", ({ agent }) => {
			const state = this.deps.sessionState.stateOf(agent.session);
			if (state.mode === "kb-editor" && state.editorKbId !== null) this.attachEditorTools(agent.ctx, agent.session.id, state.editorKbId);
		});
		this.ctx.on("agent/disposed", ({ agent }) => {
			this.ownedHandles.delete(agent.session.id);
		});
	}
	/** Stop admitting new editor sessions and await disposal of every owned AgentHandle. */
	async disposeAll() {
		this.disposed = true;
		await this.writeQueue;
		await this.releaseHandles(() => true);
	}
	async releaseHandles(matches) {
		const disposals = [];
		for (const [id, entry] of this.ownedHandles) {
			if (!matches(id, entry)) continue;
			this.ownedHandles.delete(id);
			disposals.push(entry.handle.dispose());
		}
		const results = await Promise.allSettled(disposals);
		for (const result of results) if (result.status === "rejected") this.ctx.logger.warn("Could not dispose knowledge base agent", result.reason);
	}
	/** Removal is serialized with create/resume so an in-flight agent cannot outlive its KB. */
	disposeForKnowledgeBase(kbId) {
		return this.enqueue(async () => {
			await this.ensureLoaded();
			this.activeByKb.delete(kbId);
			this.historyByKb.delete(kbId);
			this.activeByKbFile.delete(kbId);
			this.historyByKbFile.delete(kbId);
			await this.releaseHandles((_id, entry) => entry.kbId === kbId);
			await this.persist();
		});
	}
	touchOwnedHandle(sessionId) {
		const existing = this.ownedHandles.get(sessionId);
		if (existing === void 0) return;
		this.ownedHandles.delete(sessionId);
		this.ownedHandles.set(sessionId, existing);
	}
	async evictExcessIdleHandles(protectedSessionId) {
		const idleCandidates = [];
		for (const [id, entry] of this.ownedHandles) {
			if (entry.detached) continue;
			if (entry.handle.agent.status === "running") continue;
			idleCandidates.push(id);
		}
		const excess = idleCandidates.length - MAX_IDLE_EDITOR_HANDLES;
		if (excess <= 0) return;
		const toEvict = /* @__PURE__ */ new Set();
		for (const id of idleCandidates) {
			if (toEvict.size >= excess) break;
			if (id === protectedSessionId) continue;
			toEvict.add(id);
		}
		if (toEvict.size === 0) return;
		await this.releaseHandles((id) => toEvict.has(id));
	}
	/**
	* Migrate per-file session bindings when a file or folder is renamed or moved inside a knowledge base.
	* Rewrites both exact path matches and all descendant paths under a moved directory.
	* Rolls back in-memory maps if persisting `kb-sessions.json` fails.
	* @param kbId - owning knowledge base ID.
	* @param fromPath - previous POSIX relative path.
	* @param toPath - new POSIX relative path.
	*/
	renamePath(kbId, fromPath, toPath) {
		if (this.disposed) return Promise.resolve();
		let from;
		let to;
		try {
			from = normalizeOptionalDocPath(fromPath);
			to = normalizeOptionalDocPath(toPath);
		} catch (error) {
			return Promise.reject(error);
		}
		if (from === void 0 || to === void 0 || from === to) return Promise.resolve();
		return this.enqueue(async () => {
			if (this.disposed) return;
			await this.ensureLoaded();
			if (this.disposed) return;
			const activeMap = this.activeByKbFile.get(kbId);
			const historyMap = this.historyByKbFile.get(kbId);
			const prevActiveSnapshot = activeMap !== void 0 ? new Map(activeMap) : void 0;
			const prevHistorySnapshot = historyMap !== void 0 ? new Map([...historyMap.entries()].map(([k, ids]) => [k, [...ids]])) : void 0;
			let changed = false;
			const overwrittenSessionIds = /* @__PURE__ */ new Set();
			if (activeMap !== void 0) {
				const moved = [];
				for (const [path, sessionId] of activeMap) if (matchesPathOrDescendant$1(path, from)) moved.push([
					path,
					rewritePathPrefix$1(path, from, to),
					sessionId
				]);
				if (moved.length > 0) {
					changed = true;
					const movedIds = new Set(moved.map(([, , id]) => id));
					for (const [oldPath] of moved) activeMap.delete(oldPath);
					for (const [, nextPath, sessionId] of moved) {
						const displaced = activeMap.get(nextPath);
						if (displaced !== void 0 && !movedIds.has(displaced)) overwrittenSessionIds.add(displaced);
						activeMap.set(nextPath, sessionId);
					}
				}
			}
			if (historyMap !== void 0) {
				const moved = [];
				for (const [path, ids] of historyMap) if (matchesPathOrDescendant$1(path, from)) moved.push([
					path,
					rewritePathPrefix$1(path, from, to),
					ids
				]);
				if (moved.length > 0) {
					changed = true;
					const movedIds = new Set(moved.flatMap(([, , ids]) => ids));
					for (const [oldPath] of moved) historyMap.delete(oldPath);
					for (const [, nextPath, ids] of moved) {
						const displaced = historyMap.get(nextPath);
						if (displaced !== void 0) {
							for (const id of displaced) if (!movedIds.has(id)) overwrittenSessionIds.add(id);
						}
						historyMap.set(nextPath, ids);
					}
				}
			}
			if (changed) try {
				await this.persist();
			} catch (error) {
				if (prevActiveSnapshot === void 0) this.activeByKbFile.delete(kbId);
				else this.activeByKbFile.set(kbId, prevActiveSnapshot);
				if (prevHistorySnapshot === void 0) this.historyByKbFile.delete(kbId);
				else this.historyByKbFile.set(kbId, prevHistorySnapshot);
				throw error;
			}
			for (const entry of this.ownedHandles.values()) if (entry.kbId === kbId && entry.docPath !== void 0 && matchesPathOrDescendant$1(entry.docPath, from)) entry.docPath = rewritePathPrefix$1(entry.docPath, from, to);
			if (overwrittenSessionIds.size > 0) await this.releaseHandles((id, entry) => entry.kbId === kbId && overwrittenSessionIds.has(id));
		});
	}
	/**
	* Remove per-file session bindings and release their owned AgentHandles when a file or folder is deleted.
	* When `options.keepSessionId` is supplied (for an AI tool deleting its own file mid-turn), that handle stays
	* alive until plugin teardown instead of self-disposing during its active tool execution.
	* Rolls back in-memory maps if persisting `kb-sessions.json` fails.
	* @param kbId - owning knowledge base ID.
	* @param path - deleted POSIX relative file or directory path.
	* @param options - optional handle exemption for the currently executing session.
	*/
	deletePath(kbId, path, options) {
		if (this.disposed) return Promise.resolve();
		let target;
		try {
			target = normalizeOptionalDocPath(path);
		} catch (error) {
			return Promise.reject(error);
		}
		if (target === void 0) return Promise.resolve();
		return this.enqueue(async () => {
			if (this.disposed) return;
			await this.ensureLoaded();
			if (this.disposed) return;
			const activeMap = this.activeByKbFile.get(kbId);
			const historyMap = this.historyByKbFile.get(kbId);
			const prevActiveSnapshot = activeMap !== void 0 ? new Map(activeMap) : void 0;
			const prevHistorySnapshot = historyMap !== void 0 ? new Map([...historyMap.entries()].map(([k, ids]) => [k, [...ids]])) : void 0;
			let changed = false;
			const removedIds = /* @__PURE__ */ new Set();
			if (activeMap !== void 0) {
				for (const [entryPath, sessionId] of [...activeMap.entries()]) if (matchesPathOrDescendant$1(entryPath, target)) {
					activeMap.delete(entryPath);
					removedIds.add(sessionId);
					changed = true;
				}
				if (activeMap.size === 0) this.activeByKbFile.delete(kbId);
			}
			if (historyMap !== void 0) {
				for (const [entryPath, ids] of [...historyMap.entries()]) if (matchesPathOrDescendant$1(entryPath, target)) {
					historyMap.delete(entryPath);
					for (const id of ids) removedIds.add(id);
					changed = true;
				}
				if (historyMap.size === 0) this.historyByKbFile.delete(kbId);
			}
			if (changed) try {
				await this.persist();
			} catch (error) {
				if (prevActiveSnapshot === void 0) this.activeByKbFile.delete(kbId);
				else this.activeByKbFile.set(kbId, prevActiveSnapshot);
				if (prevHistorySnapshot === void 0) this.historyByKbFile.delete(kbId);
				else this.historyByKbFile.set(kbId, prevHistorySnapshot);
				throw error;
			}
			const keepSessionId = options?.keepSessionId;
			if (keepSessionId !== void 0) {
				const kept = this.ownedHandles.get(keepSessionId);
				if (kept !== void 0 && kept.kbId === kbId && kept.docPath !== void 0 && matchesPathOrDescendant$1(kept.docPath, target)) {
					kept.docPath = void 0;
					kept.detached = true;
				}
			}
			await this.releaseHandles((id, entry) => {
				if (entry.kbId !== kbId) return false;
				if (keepSessionId !== void 0 && id === keepSessionId) return false;
				if (removedIds.has(id)) return true;
				return entry.docPath !== void 0 && matchesPathOrDescendant$1(entry.docPath, target);
			});
		});
	}
	resolveDefaultAgentOptions() {
		const readSelection = () => {
			const defaults = this.ctx.get("agentDefaultModel");
			if (defaults === void 0 || typeof defaults.currentSelection !== "function") return void 0;
			return defaults.currentSelection();
		};
		if (readSelection() === void 0) return void 0;
		return {
			get provider() {
				return readSelection()?.provider;
			},
			get model() {
				return readSelection()?.model;
			},
			get reasoningEffort() {
				return readSelection()?.reasoningEffort;
			}
		};
	}
	installEditorModelSelection(agentCtx) {
		if (typeof agentCtx.on === "function") installModelSelection(agentCtx);
	}
	/**
	* Mirror `ApiSessionAgentController.composeAgent(undefined)` so KB editor sessions mount
	* the same default Agent preset (skills, MCP, external plugins, standard tools) as ordinary
	* new conversations, falling back cleanly when a deployment composes no preset roster.
	*/
	async composeEditorPreset() {
		const presets = this.ctx.get("agentPresets");
		if (presets === void 0 || typeof presets.resolve !== "function" || typeof presets.mount !== "function") return { mount: async () => {} };
		try {
			const resolved = await presets.resolve(void 0);
			return {
				agentPreset: resolved.id,
				mount: async (agentCtx) => {
					await presets.mount(agentCtx, resolved.id);
				}
			};
		} catch (error) {
			this.ctx.logger?.warn?.("Could not resolve default agent preset for KB editor session; continuing with root composition", error);
			return { mount: async () => {} };
		}
	}
	attachEditorTools(agentCtx, sessionId, kbId) {
		if (this.attachedContexts.has(agentCtx)) return;
		this.attachedContexts.add(agentCtx);
		const tools = createKbEditorWriteTools({
			kbId,
			registry: this.deps.registry,
			undoLog: this.deps.undoLog,
			events: this.deps.events,
			watcher: this.deps.watcher,
			getAiPolicy: this.deps.getAiPolicy,
			maxDeleteBackupBytes: this.deps.maxDeleteBackupBytes,
			onDocumentChanged: this.deps.onDocumentChanged,
			onContentUpdated: async (targetKbId, updatedPath, beforeContent) => {
				if (this.deps.versions === void 0) return;
				try {
					await this.deps.versions.captureSnapshot({
						kbId: targetKbId,
						path: updatedPath,
						bytes: Buffer.from(beforeContent, "utf8"),
						source: "ai-edit"
					});
				} catch (error) {
					this.ctx.logger?.warn?.("Could not capture file version snapshot after AI edit", {
						kbId: targetKbId,
						path: updatedPath,
						error
					});
				}
			},
			onPathMoved: async (targetKbId, fromPath, toPath) => {
				try {
					await this.renamePath(targetKbId, fromPath, toPath);
				} catch (error) {
					this.ctx.logger?.warn?.("Could not migrate per-file AI session bindings after kb_move", {
						kbId: targetKbId,
						fromPath,
						toPath,
						error
					});
				}
				if (this.deps.versions !== void 0) try {
					await this.deps.versions.renamePath(targetKbId, fromPath, toPath);
				} catch (error) {
					this.ctx.logger?.warn?.("Could not migrate file version history after kb_move", {
						kbId: targetKbId,
						fromPath,
						toPath,
						error
					});
				}
			},
			onPathDeleted: async (targetKbId, deletedPath) => {
				try {
					await this.deletePath(targetKbId, deletedPath, { keepSessionId: sessionId });
				} catch (error) {
					this.ctx.logger?.warn?.("Could not clean up per-file AI session bindings after kb_delete", {
						kbId: targetKbId,
						path: deletedPath,
						error
					});
				}
				if (this.deps.versions !== void 0) try {
					await this.deps.versions.deletePath(targetKbId, deletedPath);
				} catch (error) {
					this.ctx.logger?.warn?.("Could not clean up file version history after kb_delete", {
						kbId: targetKbId,
						path: deletedPath,
						error
					});
				}
			},
			confirmDelete: async ({ path, preview, signal, agent, callId }) => {
				const approvalSvc = this.ctx.get("approval");
				const targetAgent = agent ?? this.ctx.get("agents")?.get(sessionId);
				if (approvalSvc === void 0 || targetAgent === void 0) return "unavailable";
				const outcome = await approvalSvc.request({
					agent: targetAgent,
					toolName: "kb_delete",
					...callId !== void 0 ? { callId } : {},
					reason: `Delete "${path}".\n\nPreview:\n${preview}`,
					signal
				});
				if (outcome === "allowed-once") return "approved";
				if (outcome === "unavailable") return "unavailable";
				return "declined";
			}
		});
		agentCtx.inject(["tools"], (scope) => {
			for (const tool of tools) scope.effect(() => scope.tools.register(tool), `oh-my-knowledge: editor tool ${tool.name}`);
		});
	}
	async ensureLoaded() {
		if (this.loaded) return;
		let raw;
		try {
			raw = await readFile(this.storePath, "utf8");
		} catch (error) {
			if (error.code === "ENOENT") {
				this.loaded = true;
				return;
			}
			throw error;
		}
		const parsed = JSON.parse(raw);
		if (parsed.activeByKb) for (const [k, v] of Object.entries(parsed.activeByKb)) this.activeByKb.set(k, v);
		if (parsed.historyByKb) for (const [k, v] of Object.entries(parsed.historyByKb)) this.historyByKb.set(k, v);
		if (parsed.activeByKbFile) for (const [kbKey, files] of Object.entries(parsed.activeByKbFile)) {
			if (typeof files !== "object" || files === null) continue;
			const map = /* @__PURE__ */ new Map();
			for (const [rawPath, sessionId] of Object.entries(files)) {
				if (typeof sessionId !== "string" || sessionId === "") continue;
				const normalized = tryNormalizePersistedPath(rawPath);
				if (normalized !== null) map.set(normalized, sessionId);
			}
			if (map.size > 0) this.activeByKbFile.set(kbKey, map);
		}
		if (parsed.historyByKbFile) for (const [kbKey, files] of Object.entries(parsed.historyByKbFile)) {
			if (typeof files !== "object" || files === null) continue;
			const map = /* @__PURE__ */ new Map();
			for (const [rawPath, ids] of Object.entries(files)) {
				if (!Array.isArray(ids)) continue;
				const validIds = ids.filter((id) => typeof id === "string" && id !== "");
				if (validIds.length === 0) continue;
				const normalized = tryNormalizePersistedPath(rawPath);
				if (normalized !== null) map.set(normalized, validIds);
			}
			if (map.size > 0) this.historyByKbFile.set(kbKey, map);
		}
		this.loaded = true;
	}
	async persist() {
		const activeByKbFile = {};
		for (const [kbId, files] of this.activeByKbFile) if (files.size > 0) activeByKbFile[kbId] = Object.fromEntries(files.entries());
		const historyByKbFile = {};
		for (const [kbId, files] of this.historyByKbFile) if (files.size > 0) historyByKbFile[kbId] = Object.fromEntries(files.entries());
		const payload = {
			version: 1,
			activeByKb: Object.fromEntries(this.activeByKb.entries()),
			historyByKb: Object.fromEntries(this.historyByKb.entries()),
			...Object.keys(activeByKbFile).length > 0 ? { activeByKbFile } : {},
			...Object.keys(historyByKbFile).length > 0 ? { historyByKbFile } : {}
		};
		await mkdir(dirname(this.storePath), { recursive: true });
		await atomicWriteFile(this.storePath, JSON.stringify(payload, null, 2) + "\n");
	}
	readActiveSessionId(kbId, docPath) {
		if (docPath === void 0) return this.activeByKb.get(kbId);
		return this.activeByKbFile.get(kbId)?.get(docPath);
	}
	readHistory(kbId, docPath) {
		if (docPath === void 0) return this.historyByKb.get(kbId) ?? [];
		return this.historyByKbFile.get(kbId)?.get(docPath) ?? [];
	}
	writeScopeSession(kbId, docPath, sessionId, history) {
		if (docPath === void 0) {
			if (sessionId === void 0) this.activeByKb.delete(kbId);
			else this.activeByKb.set(kbId, sessionId);
			if (history.length === 0) this.historyByKb.delete(kbId);
			else this.historyByKb.set(kbId, history);
			return;
		}
		let activeMap = this.activeByKbFile.get(kbId);
		if (sessionId === void 0) {
			activeMap?.delete(docPath);
			if (activeMap !== void 0 && activeMap.size === 0) this.activeByKbFile.delete(kbId);
		} else {
			if (activeMap === void 0) {
				activeMap = /* @__PURE__ */ new Map();
				this.activeByKbFile.set(kbId, activeMap);
			}
			activeMap.set(docPath, sessionId);
		}
		let historyMap = this.historyByKbFile.get(kbId);
		if (history.length === 0) {
			historyMap?.delete(docPath);
			if (historyMap !== void 0 && historyMap.size === 0) this.historyByKbFile.delete(kbId);
		} else {
			if (historyMap === void 0) {
				historyMap = /* @__PURE__ */ new Map();
				this.historyByKbFile.set(kbId, historyMap);
			}
			historyMap.set(docPath, history);
		}
	}
	/**
	* Return the active isolated AI editing session for a knowledge base or a specific file within it,
	* deduplicating concurrent callers for the same `(kbId, docPath)` scope.
	* When `docPath` is provided, resumes that file's most recent conversation or creates a new one if absent.
	* When `docPath` is omitted, uses the knowledge-base-level fallback session.
	* @param kbId - target knowledge base ID.
	* @param docPath - optional POSIX relative path of the file inside the knowledge base.
	* @returns session ID and history list for this scope.
	*/
	getOrCreate(kbId, docPath) {
		if (this.disposed) return Promise.reject(new KbError("kb/path-unavailable", "Knowledge Base editor session service is disposed"));
		let normalizedPath;
		try {
			normalizedPath = normalizeOptionalDocPath(docPath);
		} catch (error) {
			return Promise.reject(error);
		}
		const scopeKey = scopeKeyOf(kbId, normalizedPath);
		const existingInflight = this.inflightByScope.get(scopeKey);
		if (existingInflight !== void 0) return existingInflight;
		const task = this.enqueue(async () => {
			await this.deps.getAiPolicy?.();
			await this.ensureLoaded();
			await this.deps.registry.get(kbId);
			if (this.disposed) throw new KbError("kb/path-unavailable", "Knowledge Base editor session service is disposed");
			const existingId = this.readActiveSessionId(kbId, normalizedPath);
			if (existingId !== void 0) {
				const agents = this.ctx.get("agents");
				const existingHistory = this.readHistory(kbId, normalizedPath);
				const history = existingHistory.length > 0 ? existingHistory : [existingId];
				if (agents?.get(existingId) !== void 0) {
					this.touchOwnedHandle(existingId);
					return {
						sessionId: existingId,
						history
					};
				}
				if (agents !== void 0) try {
					const agentOptions = this.resolveDefaultAgentOptions();
					const preset = await this.composeEditorPreset();
					const resumed = await agents.resume({
						resumeSessionId: existingId,
						...agentOptions !== void 0 ? { agentOptions } : {},
						setup: async (agentCtx, agent) => {
							this.installEditorModelSelection(agentCtx);
							await preset.mount(agentCtx);
							this.attachEditorTools(agentCtx, agent.session.id, kbId);
						}
					});
					if (this.disposed) {
						await resumed.dispose();
						throw new KbError("kb/path-unavailable", "Knowledge Base editor session service is disposed");
					}
					this.ownedHandles.delete(resumed.agent.session.id);
					this.ownedHandles.set(resumed.agent.session.id, {
						kbId,
						...normalizedPath !== void 0 ? { docPath: normalizedPath } : {},
						handle: resumed
					});
					await this.evictExcessIdleHandles(resumed.agent.session.id);
					return {
						sessionId: existingId,
						history
					};
				} catch (error) {
					if (error instanceof KbError) throw error;
				}
			}
			return await this.createNewInternal(kbId, normalizedPath);
		}).finally(() => {
			this.inflightByScope.delete(scopeKey);
		});
		this.inflightByScope.set(scopeKey, task);
		return task;
	}
	/**
	* Create a brand new side Session (`origin: 'side'`, default Agent preset) for editing a KB or a specific file.
	* Updates the active session pointer for `(kbId, docPath)` while leaving other files' live sessions untouched.
	* @param kbId - target knowledge base ID.
	* @param docPath - optional POSIX relative path of the file inside the knowledge base.
	* @returns newly created session ID and updated session history for this scope.
	*/
	async createNew(kbId, docPath) {
		if (this.disposed) throw new KbError("kb/path-unavailable", "Knowledge Base editor session service is disposed");
		const normalizedPath = normalizeOptionalDocPath(docPath);
		return this.enqueue(async () => {
			await this.deps.getAiPolicy?.();
			await this.ensureLoaded();
			return this.createNewInternal(kbId, normalizedPath);
		});
	}
	async createNewInternal(kbId, docPath) {
		if (this.disposed) throw new KbError("kb/path-unavailable", "Knowledge Base editor session service is disposed");
		const kb = await this.deps.registry.get(kbId);
		const agents = this.ctx.get("agents");
		if (agents === void 0) throw new KbError("kb/path-unavailable", "DSH agents service is not available in this Host composition");
		const sessionId = `session-${randomUUID()}`;
		const agentOptions = this.resolveDefaultAgentOptions();
		const preset = await this.composeEditorPreset();
		const createWithOrigin = (useSideOrigin) => agents.create({
			sessionId,
			...agentOptions !== void 0 ? { agentOptions } : {},
			meta: {
				...useSideOrigin ? { origin: "side" } : {},
				...preset.agentPreset !== void 0 ? { agentPreset: preset.agentPreset } : {},
				cwd: kb.rootPath
			},
			setup: async (agentCtx, agent) => {
				this.installEditorModelSelection(agentCtx);
				await preset.mount(agentCtx);
				this.deps.sessionState.markEditorSession(agent.session, kbId);
				this.attachEditorTools(agentCtx, agent.session.id, kbId);
			}
		});
		let handle;
		if (this.supportsSideOrigin) try {
			handle = await createWithOrigin(true);
		} catch (error) {
			if (!isUnsupportedSideOriginError(error)) throw error;
			this.supportsSideOrigin = false;
			handle = await createWithOrigin(false);
		}
		else handle = await createWithOrigin(false);
		if (this.disposed) {
			await handle.dispose();
			throw new KbError("kb/path-unavailable", "Knowledge Base editor session service is disposed");
		}
		const previous = this.readActiveSessionId(kbId, docPath);
		const prevHistory = this.readHistory(kbId, docPath);
		const nextHistory = [sessionId, ...prevHistory.filter((id) => id !== sessionId)].slice(0, 20);
		this.writeScopeSession(kbId, docPath, sessionId, nextHistory);
		try {
			await this.persist();
		} catch (error) {
			this.writeScopeSession(kbId, docPath, previous, prevHistory);
			await handle.dispose();
			throw error;
		}
		this.ownedHandles.delete(handle.agent.session.id);
		this.ownedHandles.set(handle.agent.session.id, {
			kbId,
			...docPath !== void 0 ? { docPath } : {},
			handle
		});
		await this.releaseHandles((id, entry) => !entry.detached && entry.kbId === kbId && entry.docPath === docPath && !nextHistory.includes(id));
		await this.evictExcessIdleHandles(handle.agent.session.id);
		return {
			sessionId,
			history: nextHistory
		};
	}
	/**
	* Update the active file & text selection context for a live KB editor Session.
	* Rejects non-editor sessions so editor selection updates cannot pollute Main Chat logs.
	* @param sessionId - KB editor Session ID.
	* @param context - active open file + optional text selection, or null.
	*/
	setEditorContext(sessionId, context) {
		const agent = this.ctx.get("agents")?.get(sessionId);
		if (agent === void 0) return;
		if (this.deps.sessionState.stateOf(agent.session).mode !== "kb-editor") return;
		this.deps.sessionState.setEditorContext(agent.session, context);
	}
};
// src/agent/tools.ts
const MAX_READ_CHARS = 18e3;
const textOutput = {
	schema: {
		type: "object",
		additionalProperties: false,
		properties: { content: {
			type: "string",
			required: true
		} }
	},
	render: (_args, value) => [{
		type: "text",
		text: value.content
	}]
};
const renderPageOutput = {
	schema: {
		type: "object",
		additionalProperties: false,
		properties: {
			summary: {
				type: "string",
				required: true
			},
			attachments: {
				type: "json",
				required: true
			}
		}
	},
	render: (_args, value) => {
		const blocks = [{
			type: "text",
			text: value.summary
		}];
		if (Array.isArray(value.attachments)) {
			for (const item of value.attachments) if (typeof item === "object" && item !== null && "attachmentId" in item) blocks.push({
				type: "image",
				attachment: item
			});
		}
		return blocks;
	}
};
function authorizedKbIdsFor(session, deps) {
	if (deps.fixedKbId !== void 0) return [deps.fixedKbId];
	if (session === void 0) return [];
	const state = deps.sessionState.stateOf(session);
	if (state.mode === "kb-editor" && state.editorKbId !== null) return [state.editorKbId];
	return state.kbIds;
}
function tryDecodePercentPath(raw) {
	if (!/%[0-9A-Fa-f]{2}/.test(raw)) return void 0;
	try {
		const decoded = raw.split("/").map((segment) => decodeURIComponent(segment)).join("/");
		return decoded === raw ? void 0 : decoded;
	} catch (_malformedEscape) {
		return;
	}
}
async function resolveToolFilePath(kb, rawPath) {
	const decoded = tryDecodePercentPath(rawPath);
	if (decoded === void 0) return rawPath;
	try {
		await resolveKbPath(kb, rawPath, { mustExist: true });
		return rawPath;
	} catch (error) {
		if (error instanceof KbError && error.code === "doc/not-found") try {
			return (await resolveKbPath(kb, decoded, { mustExist: true })).relPath;
		} catch (_decodedMissing) {
			return rawPath;
		}
		return rawPath;
	}
}
function findDirSubtree(nodes, dirPath) {
	if (dirPath === "") return nodes;
	for (const node of nodes) if (node.kind === "folder") {
		if (node.path === dirPath) return node.children;
		if (dirPath.startsWith(`${node.path}/`)) return findDirSubtree(node.children, dirPath);
	}
}
/**
* Create the 4 read-only Knowledge Base tools (`kb_list`, `kb_search`, `kb_read`, `kb_render_page`).
* Every tool enforces strict session-level authorization and throws structured `HarnessError` instances on failure.
* @param deps - Host services and optional fixed KB scope.
* @returns array of DSH ToolDefinitions.
*/
function createReadOnlyKbTools(deps) {
	const resolvePolicy = async () => deps.getAiPolicy !== void 0 ? await deps.getAiPolicy() : void 0;
	const resolveVisibleExtensions = async () => deps.getVisibleExtensions !== void 0 ? await deps.getVisibleExtensions() : DEFAULT_VISIBLE_EXTENSIONS;
	return [
		defineTool({
			name: "kb_list",
			description: "List attached knowledge bases, or list files matching the configured visible directory file types and AI extension settings inside an attached knowledge base directory.",
			parameters: {
				kbId: {
					type: "string",
					description: "Optional attached knowledge base ID. Omit to list attached knowledge bases."
				},
				dirPath: {
					type: "string",
					description: "Optional relative folder path inside the knowledge base."
				}
			},
			output: textOutput,
			async execute(args, exec) {
				try {
					const allowed = authorizedKbIdsFor(exec.agent?.session, deps);
					if (allowed.length === 0) return { content: JSON.stringify({
						attachedKnowledgeBases: [],
						notice: "No knowledge bases are attached to this conversation."
					}) };
					if (args.kbId === void 0 || args.kbId.trim() === "") {
						const filtered = (await deps.registry.list()).filter((kb) => allowed.includes(kb.id)).map((kb) => ({
							id: kb.id,
							name: kb.name,
							tags: kb.tags,
							description: kb.description,
							available: kb.available,
							markdownCount: kb.markdownCount,
							sourceCount: kb.sourceCount
						}));
						return { content: JSON.stringify({ attachedKnowledgeBases: filtered }, null, 2) };
					}
					const targetId = args.kbId.trim();
					if (!allowed.includes(targetId)) throw new KbToolError("KB_NOT_ATTACHED", `Knowledge base "${targetId}" is not attached to this conversation.`);
					const kb = await deps.registry.get(targetId);
					const [policy, visibleExtensions] = await Promise.all([resolvePolicy(), resolveVisibleExtensions()]);
					const tree = await listAgentKnowledgeTree(kb, policy, visibleExtensions);
					let dir = (args.dirPath ?? "").trim().replace(/^\/+|\/+$/g, "");
					let entries = findDirSubtree(tree, dir);
					if (entries === void 0) {
						const decoded = tryDecodePercentPath(dir);
						if (decoded !== void 0) {
							const fallbackEntries = findDirSubtree(tree, decoded);
							if (fallbackEntries !== void 0) {
								dir = decoded;
								entries = fallbackEntries;
							}
						}
					}
					if (entries === void 0) throw new KbToolError("KB_DOC_NOT_FOUND", `Directory "${dir}" does not exist in knowledge base "${kb.name}".`);
					const summary = entries.map((node) => node.kind === "folder" ? {
						kind: "folder",
						name: node.name,
						path: node.path,
						childCount: node.children.length
					} : {
						kind: "file",
						name: node.name,
						path: node.path,
						fileKind: node.fileKind,
						readOnly: node.readOnly,
						size: node.size
					});
					return { content: JSON.stringify({
						kbId: kb.id,
						kbName: kb.name,
						dirPath: dir,
						entries: summary
					}, null, 2) };
				} catch (error) {
					throw toKbToolError(error, exec.signal);
				}
			},
			presentCall: (args) => ({
				card: "generic",
				title: "List knowledge base",
				kind: "read",
				rawInput: args.kbId ? `${args.kbId}${args.dirPath ? `/${args.dirPath}` : ""}` : "attached knowledge bases"
			})
		}),
		defineTool({
			name: "kb_search",
			description: "Full-text search across Markdown notes, visible plain-text/code files, and extracted PDF/Word/Excel/CSV/PPT reference files in the attached knowledge bases.",
			parameters: {
				query: {
					type: "string",
					required: true,
					description: "Keywords or \"exact phrase\" to search for."
				},
				kbIds: {
					type: "array",
					items: { type: "string" },
					description: "Optional subset of attached knowledge base IDs."
				},
				fileKinds: {
					type: "array",
					items: {
						type: "string",
						enum: [
							"markdown",
							"text",
							"pdf",
							"word",
							"excel",
							"csv",
							"ppt"
						]
					},
					description: "Optional file type filter."
				},
				limit: {
					type: "number",
					description: "Maximum hits to return (1–30, default 10)."
				}
			},
			output: textOutput,
			async execute(args, exec) {
				if (args.query.trim() === "") throw new ToolArgsError(["query must be a non-empty string"]);
				try {
					const allowed = authorizedKbIdsFor(exec.agent?.session, deps);
					if (allowed.length === 0) return { content: JSON.stringify({
						hits: [],
						notice: "No knowledge bases are attached to this conversation."
					}) };
					const requestedIds = Array.isArray(args.kbIds) && args.kbIds.length > 0 ? args.kbIds : allowed;
					for (const id of requestedIds) if (!allowed.includes(id)) throw new KbToolError("KB_NOT_ATTACHED", `Knowledge base "${id}" is not attached to this conversation.`);
					const hits = await deps.searchIndex.search({
						query: args.query,
						kbIds: requestedIds,
						fileKinds: args.fileKinds,
						limit: Math.min(30, Math.max(1, Math.trunc(args.limit ?? 10)))
					}, exec.signal);
					return { content: JSON.stringify({ hits: hits.map((h) => ({
						kbId: h.kbId,
						kbName: h.kbName,
						path: h.path,
						fileKind: h.fileKind,
						title: h.title,
						...h.line !== void 0 ? { line: h.line } : {},
						...h.page !== void 0 ? { page: h.page } : {},
						...h.sheet !== void 0 ? { sheet: h.sheet } : {},
						...h.row !== void 0 ? { row: h.row } : {},
						citation: h.line !== void 0 ? `kb://${h.kbId}/${encodeURIComponent(h.path)}#L${h.line}` : h.page !== void 0 ? `kb://${h.kbId}/${encodeURIComponent(h.path)}#page=${h.page}` : h.sheet !== void 0 ? `kb://${h.kbId}/${encodeURIComponent(h.path)}#sheet=${encodeURIComponent(h.sheet)}` : h.row !== void 0 ? `kb://${h.kbId}/${encodeURIComponent(h.path)}#row=${h.row}` : `kb://${h.kbId}/${encodeURIComponent(h.path)}`,
						snippet: h.snippets[0]?.text ?? ""
					})) }, null, 2) };
				} catch (error) {
					throw toKbToolError(error, exec.signal);
				}
			},
			presentCall: (args) => ({
				card: "generic",
				title: "Search knowledge base",
				kind: "search",
				rawInput: args.query
			})
		}),
		defineTool({
			name: "kb_read",
			description: "Read a Markdown note or visible plain-text/code file (by line range), or a reference file (PDF/Word/PPT by page range, Excel by sheet, CSV/TSV by row range) from an attached knowledge base.",
			parameters: {
				kbId: {
					type: "string",
					required: true,
					description: "Attached knowledge base ID."
				},
				path: {
					type: "string",
					required: true,
					description: "Relative file path inside the knowledge base."
				},
				startLine: {
					type: "number",
					description: "1-based start line for Markdown or plain-text files."
				},
				endLine: {
					type: "number",
					description: "1-based inclusive end line for Markdown or plain-text files."
				},
				pageStart: {
					type: "number",
					description: "1-based start page for PDF/Word/PPT files."
				},
				pageEnd: {
					type: "number",
					description: "1-based inclusive end page for PDF/Word/PPT files."
				},
				sheet: {
					type: "string",
					description: "Worksheet name for Excel files."
				},
				rowStart: {
					type: "number",
					description: "1-based start row for Excel or CSV/TSV files."
				},
				rowEnd: {
					type: "number",
					description: "1-based inclusive end row for Excel or CSV/TSV files."
				}
			},
			output: textOutput,
			async execute(args, exec) {
				if (args.kbId.trim() === "" || args.path.trim() === "") throw new ToolArgsError(["kbId and path must be non-empty strings"]);
				try {
					const allowed = authorizedKbIdsFor(exec.agent?.session, deps);
					const kbId = args.kbId.trim();
					if (!allowed.includes(kbId)) throw new KbToolError("KB_NOT_ATTACHED", `Knowledge base "${kbId}" is not attached to this conversation.`);
					const kb = await deps.registry.get(kbId);
					const targetPath = await resolveToolFilePath(kb, args.path);
					const fileKind = classifyFileKind(targetPath);
					if (fileKind === void 0) {
						const [policy, visibleExtensions] = await Promise.all([resolvePolicy(), resolveVisibleExtensions()]);
						if (isExcludedKbPath(targetPath)) throw new KbToolError("KB_PATH_OUTSIDE_ROOT", `Cannot read hidden or excluded file: "${targetPath}".`);
						const canReadCustomText = (candidate) => {
							if (isKnownBinaryExtension(candidate)) return false;
							if (policy !== void 0 && canAiEditTextPath(candidate, policy)) return true;
							return classifyAnyFileKind(candidate) === "text" && matchesExtensionAllowlist(candidate, visibleExtensions);
						};
						if (!canReadCustomText(targetPath)) throw new KbToolError("KB_INVALID_EXTENSION", `Unsupported file type: "${targetPath}"`);
						const resolved = await resolveKbPath(kb, targetPath, { mustExist: true });
						if (isInsideAssetsDir(resolved.relPath, kb.assetsDir) || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir) || isExcludedKbPath(resolved.relPath) || isExcludedKbPath(resolved.canonicalRelPath)) throw new KbToolError("KB_PATH_OUTSIDE_ROOT", `Cannot read hidden, ignored, or assets file: "${resolved.relPath}".`);
						if (!canReadCustomText(resolved.canonicalRelPath)) throw new KbToolError("KB_INVALID_EXTENSION", `Unsupported file type: "${targetPath}"`);
						const doc = await readTextDoc(kb, resolved.relPath, { allowAnyText: true });
						const lines = doc.content.replace(/\r\n/g, "\n").split("\n");
						const start = Math.max(1, Math.trunc(args.startLine ?? 1));
						const end = Math.min(lines.length, Math.trunc(args.endLine ?? Math.min(lines.length, start + 250)));
						const numbered = lines.slice(start - 1, end).map((text, idx) => `${start + idx}: ${text}`).join("\n");
						const truncated = numbered.length > MAX_READ_CHARS;
						const body = truncated ? `${numbered.slice(0, MAX_READ_CHARS)}\n...[truncated]` : numbered;
						return { content: JSON.stringify({
							kbId: kb.id,
							path: doc.path,
							fileKind: "text",
							totalLines: lines.length,
							startLine: start,
							endLine: end,
							truncated,
							text: body
						}, null, 2) };
					}
					if (fileKind === "markdown") {
						const doc = await readMarkdownDoc(kb, targetPath);
						const lines = doc.content.replace(/\r\n/g, "\n").split("\n");
						const start = Math.max(1, Math.trunc(args.startLine ?? 1));
						const end = Math.min(lines.length, Math.trunc(args.endLine ?? Math.min(lines.length, start + 250)));
						const numbered = lines.slice(start - 1, end).map((text, idx) => `${start + idx}: ${text}`).join("\n");
						const truncated = numbered.length > MAX_READ_CHARS;
						const body = truncated ? `${numbered.slice(0, MAX_READ_CHARS)}\n...[truncated]` : numbered;
						return { content: JSON.stringify({
							kbId: kb.id,
							path: doc.path,
							fileKind: "markdown",
							totalLines: lines.length,
							startLine: start,
							endLine: end,
							truncated,
							text: body
						}, null, 2) };
					}
					if (fileKind === "csv" || fileKind === "excel" && (args.sheet !== void 0 || args.rowStart !== void 0)) {
						const rowStart = Math.max(1, Math.trunc(args.rowStart ?? 1));
						const pageSize = Math.min(200, Math.max(1, Math.trunc((args.rowEnd ?? rowStart + 99) - rowStart + 1)));
						const table = await deps.extractor.readTablePage(kb, targetPath, {
							sheet: args.sheet,
							rowOffset: rowStart - 1,
							pageSize
						});
						const formatted = table.rows.map((r, i) => `${rowStart + i}: ${r.join(" | ")}`).join("\n");
						return { content: JSON.stringify({
							kbId: kb.id,
							path: targetPath,
							fileKind,
							sheet: table.sheet,
							sheets: table.sheets,
							encoding: table.encoding,
							totalRows: table.totalRows,
							rowStart,
							rowEnd: rowStart + table.rows.length - 1,
							text: formatted.slice(0, MAX_READ_CHARS)
						}, null, 2) };
					}
					const extracted = await deps.extractor.extract(kb, targetPath, exec.signal);
					const pStart = Math.max(1, Math.trunc(args.pageStart ?? 1));
					const pEnd = Math.trunc(args.pageEnd ?? pStart + 5);
					const selected = extracted.sections.filter((sec) => {
						if (sec.locator.kind === "page") return sec.locator.page >= pStart && sec.locator.page <= pEnd;
						return true;
					});
					const chunks = [];
					let used = 0;
					for (const sec of selected) {
						const block = `${sec.locator.kind === "page" ? `[Page ${sec.locator.page}]${sec.title ? ` ${sec.title}` : ""}` : sec.locator.kind === "sheet" ? `[Sheet: ${sec.locator.sheet}]` : `[Rows ${sec.locator.rowStart}-${sec.locator.rowEnd}]`}\n${sec.text}`;
						if (used + block.length > MAX_READ_CHARS) {
							chunks.push(`${block.slice(0, Math.max(0, MAX_READ_CHARS - used))}\n...[truncated]`);
							break;
						}
						chunks.push(block);
						used += block.length + 2;
					}
					return { content: JSON.stringify({
						kbId: kb.id,
						path: targetPath,
						fileKind,
						pageCount: extracted.pageCount,
						lowTextPages: extracted.lowTextPages,
						sheets: extracted.sheets?.map((s) => s.name),
						text: chunks.join("\n\n")
					}, null, 2) };
				} catch (error) {
					throw toKbToolError(error, exec.signal);
				}
			},
			presentCall: (args) => ({
				card: "generic",
				title: "Read knowledge base file",
				kind: "read",
				rawInput: `${args.path}${args.pageStart ? ` p.${args.pageStart}` : args.sheet ? ` [${args.sheet}]` : ""}`
			})
		}),
		defineTool({
			name: "kb_render_page",
			description: "Render selected pages (1–4) of a PDF, Word, or PowerPoint file in an attached knowledge base into PNG images for visual inspection when `kb_read` reports scanned `lowTextPages` or chart slides.",
			parameters: {
				kbId: {
					type: "string",
					required: true,
					description: "Attached knowledge base ID."
				},
				path: {
					type: "string",
					required: true,
					description: "Relative path to the PDF/Word/PPT file."
				},
				pages: {
					type: "array",
					required: true,
					items: { type: "number" },
					description: "1-based page numbers to render (1 to 4 pages)."
				}
			},
			output: renderPageOutput,
			async execute(args, exec) {
				if (args.pages.length === 0) throw new ToolArgsError(["pages must contain at least one 1-based page number"]);
				try {
					const allowed = authorizedKbIdsFor(exec.agent?.session, deps);
					const kbId = args.kbId.trim();
					if (!allowed.includes(kbId)) throw new KbToolError("KB_NOT_ATTACHED", `Knowledge base "${kbId}" is not attached to this conversation.`);
					const kb = await deps.registry.get(kbId);
					const targetPath = await resolveToolFilePath(kb, args.path);
					const images = await deps.extractor.renderPageImages(kb, targetPath, args.pages, exec.signal);
					const attachments = [];
					if (deps.saveImage !== void 0) for (const img of images) {
						const ref = await deps.saveImage({
							data: Buffer.from(img.base64, "base64"),
							mediaType: "image/png",
							name: `${targetPath.replaceAll("/", "_")}_p${img.page}.png`
						});
						if (ref !== void 0) attachments.push({
							attachmentId: ref.attachmentId,
							mediaType: ref.mediaType,
							bytes: ref.bytes,
							width: ref.width,
							height: ref.height,
							...ref.name === void 0 ? {} : { name: ref.name }
						});
					}
					return {
						summary: `Rendered ${images.length} page(s) of "${targetPath}" (${images.map((i) => `p.${i.page}`).join(", ")}).${attachments.length === 0 ? " Attachment store unavailable; images were not persisted." : ""}`,
						attachments
					};
				} catch (error) {
					throw toKbToolError(error, exec.signal);
				}
			},
			presentCall: (args) => ({
				card: "generic",
				title: "Render document page",
				kind: "read",
				rawInput: `${args.path} (${args.pages.join(", ")})`
			})
		})
	];
}
// src/agent/qa-binding.ts
const KB_MENTION_PROMPT_GUIDANCE = "When the user message cites `@[name](kb://<kbId>/<encodedPath>)` (file) or `@[name/](kb://<kbId>/<encodedDir>/)` (folder), URL-decode the path and prioritize inspecting that file with `kb_read` or listing/searching that folder with `kb_list` / `kb_search`.";
/**
* Install main-Chat read-only Knowledge Base tools and dynamic per-session context injection.
* Sessions with no attached knowledge bases receive zero extra system prompt tokens.
* Per DSH Core Guideline P.1, single-tool parameter details live on each tool's schema description;
* this context section carries only attached KB inventory, cross-tool workflow, and `kb://` citation rules.
* @param ctx - Host Cordis context.
* @param deps - Host services.
*/
function installMainChatQaBinding(ctx, deps) {
	const saveImage = async (input) => {
		const attachments = ctx.get("attachments");
		if (attachments?.saveImage === void 0) return void 0;
		return await attachments.saveImage(input);
	};
	const readOnlyTools = createReadOnlyKbTools({
		...deps,
		getAiPolicy: deps.loadAiPolicy ?? deps.getAiPolicy,
		getVisibleExtensions: deps.loadVisibleExtensions ?? deps.getVisibleExtensions,
		saveImage
	});
	const readOnlyToolNames = readOnlyTools.map((tool) => tool.name);
	ctx.inject(["tools"], (scope) => {
		for (const tool of readOnlyTools) scope.effect(() => scope.tools.register(tool), `oh-my-knowledge: tool ${tool.name}`);
		const hiddenMasks = /* @__PURE__ */ new WeakMap();
		const syncAgentVisibility = (agent) => {
			const state = deps.sessionState.stateOf(agent.session);
			const needsKbTools = state.mode === "kb-editor" || state.kbIds.length > 0;
			const existingMask = hiddenMasks.get(agent);
			if (needsKbTools) {
				if (existingMask !== void 0) {
					hiddenMasks.delete(agent);
					existingMask();
				}
			} else if (existingMask === void 0 && agent.ctx.get("tools") !== void 0) try {
				hiddenMasks.set(agent, agent.ctx.tools.restrict({ deny: readOnlyToolNames }));
			} catch (_unscopedAgentCtx) {}
		};
		scope.on("agent/created", ({ agent }) => {
			syncAgentVisibility(agent);
		});
		scope.on("session/event", (session, event) => {
			const record = deps.sessionState.records.pluginRecordOf(event);
			if (record === void 0 || record.type !== KB_RECORD_TYPES.bindings && record.type !== KB_RECORD_TYPES.editorSession) return;
			const agent = scope.get("agents")?.get(session.id);
			if (agent !== void 0) syncAgentVisibility(agent);
		});
		scope.on("agent/disposed", ({ agent }) => {
			hiddenMasks.delete(agent);
		});
	});
	ctx.inject(["systemPrompt"], (scope) => {
		if (typeof scope.on === "function") {
			const clearSidechatPolicy = (assembly, context) => {
				const session = context?.session;
				if (session === void 0 || !Array.isArray(assembly?.sections)) return;
				if (deps.sessionState.stateOf(session).mode !== "kb-editor") return;
				for (const section of assembly.sections) if (section.name === "sidechat:policy") {
					section.text = "";
					section.replacement = "";
				}
			};
			scope.on("system-prompt/assemble", (async (assembly, context, next) => {
				clearSidechatPolicy(assembly, context);
				const result = typeof next === "function" ? await next() : assembly;
				clearSidechatPolicy(assembly, context);
				return result;
			}));
		}
		scope.effect(() => scope.systemPrompt.context({
			name: "oh-my-knowledge:context",
			order: 115,
			interpolate: false,
			text: ({ agent }) => {
				if (agent === void 0) return "";
				const state = deps.sessionState.stateOf(agent.session);
				if (state.mode === "kb-editor" && state.editorKbId !== null) {
					const all = deps.registry.listSync();
					const kb = all.find((item) => item.id === state.editorKbId);
					if (kb === void 0) return "";
					const policy = deps.getAiPolicy?.() ?? {
						aiOrganizeExtensions: DEFAULT_AI_ORGANIZE_EXTENSIONS,
						aiEditExtensions: DEFAULT_AI_EDIT_EXTENSIONS
					};
					const lines = [
						"## Knowledge Base Editor Mode",
						`Active knowledge base (writable): "${kb.name}" (id: ${kb.id}, notes: ${kb.markdownCount}, read-only references: ${kb.sourceCount}).`,
						kb.tags.length > 0 ? `Tags: ${kb.tags.join(", ")}` : "",
						kb.description ? `Description: ${kb.description}` : "",
						"Prefer `kb_read` / `kb_list` / `kb_search` and `kb_create` / `kb_write` / `kb_edit` / `kb_move` / `kb_delete` when working with files in the active knowledge base so changes include diff previews, undo support, and suffix safeguards. Other available tools (skills, MCP, external plugins, web search, etc.) may be used freely as needed.",
						`Allowed suffixes for kb_* text editing (kb_create/kb_write/kb_edit): [${formatExtensionList(policy.aiEditExtensions)}] (binary formats are never text-editable).`,
						`Allowed suffixes for kb_* moving/deleting (kb_move/kb_delete): [${formatExtensionList(policy.aiOrganizeExtensions)}] (kb_move preserves file extension; kb_delete requires confirmation).`,
						"Read a document with `kb_read` before editing it with `kb_edit` or `kb_write`. Reference files (PDF/Word/Excel/CSV/PPT) cannot be text-edited directly; synthesize summaries into Markdown notes.",
						KB_MENTION_PROMPT_GUIDANCE
					].filter(Boolean);
					const extraReferenceKbs = all.filter((item) => item.id !== state.editorKbId && state.kbIds.includes(item.id));
					if (extraReferenceKbs.length > 0) {
						lines.push("### Additional Attached Knowledge Bases (Read-Only Reference)");
						for (const refKb of extraReferenceKbs) lines.push(`- "${refKb.name}" (id: ${refKb.id}${refKb.tags.length > 0 ? `, tags: [${refKb.tags.join(", ")}]` : ""}, notes: ${refKb.markdownCount}, references: ${refKb.sourceCount})${refKb.description ? `: ${refKb.description}` : ""}`);
						lines.push("Cite reference passages with clickable links: `[Title](kb://<kbId>/<encodedPath>#L<line>)` for Markdown, `#page=<N>` for PDF/Word/PPT, `#sheet=<name>` for Excel, or `#row=<N>` for CSV/TSV.");
					}
					if (state.editorContext !== null) {
						lines.push(`Currently open in user's editor: "${state.editorContext.path}" (${state.editorContext.fileKind}).`);
						if (state.editorContext.selection != null && state.editorContext.selection.text.trim() !== "") lines.push(`User's current selection (lines ${state.editorContext.selection.startLine}–${state.editorContext.selection.endLine}):\n\`\`\`\n${state.editorContext.selection.text}\n\`\`\``);
					}
					return lines.join("\n");
				}
				if (state.kbIds.length === 0) return "";
				const attached = deps.registry.listSync().filter((kb) => state.kbIds.includes(kb.id));
				if (attached.length === 0) return "";
				return [
					"## Attached Knowledge Bases",
					...attached.map((kb) => `- "${kb.name}" (id: ${kb.id}${kb.tags.length > 0 ? `, tags: [${kb.tags.join(", ")}]` : ""}, notes: ${kb.markdownCount}, references: ${kb.sourceCount})${kb.description ? `: ${kb.description}` : ""}`),
					"Locate relevant files with `kb_search` or `kb_list` before reading passages with `kb_read` (or `kb_render_page` when `kb_read` reports `lowTextPages`).",
					KB_MENTION_PROMPT_GUIDANCE,
					"Cite sources with clickable links: `[Title](kb://<kbId>/<encodedPath>#L<line>)` for Markdown, `#page=<N>` for PDF/Word/PPT, `#sheet=<name>` for Excel, or `#row=<N>` for CSV/TSV."
				].join("\n");
			}
		}), "oh-my-knowledge: system prompt context");
	});
}
// src/extract/csv.ts
const CSV_CHUNK_ROWS = 100;
/**
* Detect and decode CSV/TSV text bytes across UTF-8 BOM, UTF-16 LE/BE BOM, strict UTF-8, and GB18030/GBK.
* @param bytes - raw file bytes.
* @returns decoded text and detected encoding label.
*/
function decodeTabularText(bytes) {
	const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (buf.length >= 3 && buf[0] === 239 && buf[1] === 187 && buf[2] === 191) return {
		text: buf.subarray(3).toString("utf8"),
		encoding: "utf-8-bom"
	};
	if (buf.length >= 2 && buf[0] === 255 && buf[1] === 254) return {
		text: iconv.decode(buf.subarray(2), "utf16-le"),
		encoding: "utf-16le"
	};
	if (buf.length >= 2 && buf[0] === 254 && buf[1] === 255) return {
		text: iconv.decode(buf.subarray(2), "utf16-be"),
		encoding: "utf-16be"
	};
	try {
		return {
			text: new TextDecoder("utf-8", { fatal: true }).decode(buf),
			encoding: "utf-8"
		};
	} catch {
		return {
			text: iconv.decode(buf, "gb18030"),
			encoding: "gb18030"
		};
	}
}
function parseDelimitedRows(text, isTsv) {
	return Papa.parse(text, {
		delimiter: isTsv ? "	" : ",",
		skipEmptyLines: "greedy",
		dynamicTyping: false
	}).data.map((row) => row.map((cell) => (cell ?? "").toString()));
}
/**
* Extract structured row-block sections from a CSV or TSV file with automatic encoding detection.
* @param bytes - raw CSV/TSV bytes.
* @param sha256 - file digest.
* @param options - delimiter selection and indexing row cap.
* @returns {@link ExtractedSourceDocument}.
*/
function extractCsvBytes(bytes, sha256, options) {
	const { text, encoding } = decodeTabularText(bytes);
	const allRows = parseDelimitedRows(text, options.isTsv);
	const totalRows = allRows.length;
	const indexedCount = Math.min(totalRows, options.maxIndexedRows);
	const truncatedRows = totalRows > options.maxIndexedRows;
	const headers = allRows[0] ?? [];
	const sections = [];
	for (let start = 0; start < indexedCount; start += CSV_CHUNK_ROWS) {
		const end = Math.min(start + CSV_CHUNK_ROWS, indexedCount);
		const blockText = allRows.slice(start, end).map((r) => r.join(" | ")).join("\n");
		sections.push({
			locator: {
				kind: "rows",
				rowStart: start + 1,
				rowEnd: end,
				totalRows
			},
			title: `Rows ${start + 1}–${end}`,
			text: blockText
		});
	}
	return {
		version: 1,
		fileKind: "csv",
		sha256,
		size: bytes.byteLength,
		encoding,
		lowTextPages: [],
		sheets: [{
			name: options.isTsv ? "TSV" : "CSV",
			rowCount: totalRows,
			columnCount: headers.length,
			headers
		}],
		totalRows,
		truncatedRows,
		sections,
		extractedAt: Date.now()
	};
}
/**
* Read a paginated slice of rows from a CSV or TSV file for preview or AI reading.
* @param bytes - raw CSV/TSV bytes.
* @param options - delimiter, row offset, and page size.
* @returns paginated {@link TablePageData}.
*/
function readCsvTablePage(bytes, options) {
	const { text, encoding } = decodeTabularText(bytes);
	const allRows = parseDelimitedRows(text, options.isTsv);
	const rowOffset = Math.max(0, options.rowOffset ?? 0);
	const pageSize = Math.min(Math.max(1, options.pageSize ?? 200), 1e3);
	const slice = allRows.slice(rowOffset, rowOffset + pageSize);
	const rawLines = text.replace(/\r\n/g, "\n").split("\n").slice(rowOffset, rowOffset + pageSize).join("\n");
	return {
		fileKind: "csv",
		encoding,
		totalRows: allRows.length,
		rowOffset,
		rows: slice,
		rawPreview: rawLines,
		truncated: rowOffset + slice.length < allRows.length
	};
}
// src/extract/docx.ts
function decodeXmlEntities$2(raw) {
	return raw.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16))).replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number.parseInt(dec, 10)));
}
function extractParagraphText(paragraphXml) {
	const parts = [];
	const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\/>/g;
	let match;
	while ((match = tokenRe.exec(paragraphXml)) !== null) if (match[1] !== void 0) parts.push(decodeXmlEntities$2(match[1]));
	else if (match[0].startsWith("<w:tab")) parts.push("	");
	else parts.push("\n");
	return parts.join("").trim();
}
/**
* Extract paragraphs, headings, and table rows from a `.docx` OOXML archive without external native dependencies.
* @param bytes - raw DOCX bytes.
* @param sha256 - file digest.
* @returns {@link ExtractedSourceDocument}.
*/
function extractDocxBytes(bytes, sha256) {
	const docEntry = unzipSync(bytes)["word/document.xml"];
	if (docEntry === void 0) return {
		version: 1,
		fileKind: "word",
		sha256,
		size: bytes.byteLength,
		pageCount: 0,
		lowTextPages: [],
		sections: [],
		extractedAt: Date.now()
	};
	const xml = strFromU8(docEntry);
	const paragraphs = [];
	const pRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g;
	let match;
	while ((match = pRe.exec(xml)) !== null) {
		const inner = match[1] ?? "";
		const text = extractParagraphText(inner);
		if (text === "") continue;
		const headingStyle = /<w:pStyle\s+[^>]*w:val="(?:Heading|Title)(\d)?"/i.exec(inner);
		if (headingStyle !== null) {
			const level = Math.min(6, Math.max(1, Number(headingStyle[1] ?? "1")));
			paragraphs.push(`${"#".repeat(level)} ${text}`);
		} else paragraphs.push(text);
	}
	const sections = [];
	let buffer = [];
	let bufferLen = 0;
	let page = 1;
	const flush = () => {
		if (buffer.length === 0) return;
		sections.push({
			locator: {
				kind: "page",
				page
			},
			title: `Section ${page}`,
			text: buffer.join("\n\n")
		});
		page += 1;
		buffer = [];
		bufferLen = 0;
	};
	for (const para of paragraphs) {
		if (bufferLen > 0 && bufferLen + para.length > 3500) flush();
		buffer.push(para);
		bufferLen += para.length + 2;
	}
	flush();
	return {
		version: 1,
		fileKind: "word",
		sha256,
		size: bytes.byteLength,
		pageCount: sections.length,
		lowTextPages: [],
		sections,
		extractedAt: Date.now()
	};
}
// src/extract/excel.ts
const MAX_COLUMNS = 200;
const MAX_ENTRY_DECOMPRESSED_BYTES = 134217728;
const MAX_TOTAL_DECOMPRESSED_BYTES = 268435456;
const EXCEL_DAY_MS = 864e5;
const MAX_EXCEL_SERIAL = 2958465;
const SKIPPED_ARCHIVE_SEGMENTS = [
	"/media/",
	"/drawings/",
	"/embeddings/",
	"/theme/",
	"/printersettings/",
	"/charts/",
	"/chartsheets/",
	"/diagrams/",
	"/docprops/",
	"/customxml/",
	"/ctrlprops/",
	"/activex/",
	"/pivottables/",
	"/pivotcache/"
];
function normalizeZipPath(rawPath) {
	return rawPath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
}
function resolveRelativeZipPath(baseDir, target) {
	const cleaned = target.replace(/\\/g, "/");
	let joined;
	if (cleaned.startsWith("/")) joined = cleaned.slice(1);
	else if (baseDir === "") joined = cleaned;
	else joined = `${baseDir}/${cleaned}`;
	const segments = [];
	for (const part of joined.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") segments.pop();
		else segments.push(part);
	}
	return segments.join("/").toLowerCase();
}
function parentDirOf(normalizedPath) {
	const idx = normalizedPath.lastIndexOf("/");
	return idx === -1 ? "" : normalizedPath.slice(0, idx);
}
function baseNameOf(normalizedPath) {
	const idx = normalizedPath.lastIndexOf("/");
	return idx === -1 ? normalizedPath : normalizedPath.slice(idx + 1);
}
function shouldInflateEntry(file) {
	const normalized = normalizeZipPath(file.name);
	if (normalized === "" || normalized.endsWith("/")) return false;
	if (!normalized.endsWith(".xml") && !normalized.endsWith(".rels")) return false;
	if (normalized === "[content_types].xml" || normalized.endsWith("/calcchain.xml")) return false;
	const padded = `/${normalized}`;
	for (const segment of SKIPPED_ARCHIVE_SEGMENTS) if (padded.includes(segment)) return false;
	return true;
}
function stripNamespacePrefix(name) {
	const idx = name.indexOf(":");
	return idx === -1 ? name : name.slice(idx + 1);
}
function decodeXmlEntities$1(raw) {
	if (!raw.includes("&")) return raw;
	return raw.replace(/&(?:lt|gt|amp|quot|apos|#x([0-9a-fA-F]+)|#(\d+));/g, (match, hex, dec) => {
		if (match === "&lt;") return "<";
		if (match === "&gt;") return ">";
		if (match === "&amp;") return "&";
		if (match === "&quot;") return "\"";
		if (match === "&apos;") return "'";
		const codePoint = hex !== void 0 ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? "", 10);
		if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 1114111) return match;
		return String.fromCodePoint(codePoint);
	});
}
function decodeOoxmlText(raw) {
	return (raw.includes("_x") ? raw.replace(/_x([0-9a-fA-F]{4})_/g, (_m, hex) => String.fromCharCode(Number.parseInt(hex, 16))) : raw).replace(/\r\n?/g, "\n");
}
function scanXml(xml, handlers) {
	const len = xml.length;
	let pos = 0;
	while (pos < len) {
		const lt = xml.indexOf("<", pos);
		if (lt === -1) {
			if (pos < len) handlers.onText?.(xml.slice(pos), false);
			break;
		}
		if (lt > pos) handlers.onText?.(xml.slice(pos, lt), false);
		const next = xml.charCodeAt(lt + 1);
		if (next === 47) {
			const gt = xml.indexOf(">", lt + 2);
			if (gt === -1) break;
			const rawName = xml.slice(lt + 2, gt).trim();
			handlers.onCloseTag?.(stripNamespacePrefix(rawName));
			pos = gt + 1;
			continue;
		}
		if (next === 63) {
			const end = xml.indexOf("?>", lt + 2);
			if (end === -1) break;
			pos = end + 2;
			continue;
		}
		if (next === 33) {
			if (xml.startsWith("<!--", lt)) {
				const end = xml.indexOf("-->", lt + 4);
				if (end === -1) break;
				pos = end + 3;
				continue;
			}
			if (xml.startsWith("<![CDATA[", lt)) {
				const end = xml.indexOf("]]>", lt + 9);
				if (end === -1) break;
				handlers.onText?.(xml.slice(lt + 9, end), true);
				pos = end + 3;
				continue;
			}
			let i = lt + 2;
			let bracketDepth = 0;
			let quote = 0;
			while (i < len) {
				const ch = xml.charCodeAt(i);
				if (quote !== 0) {
					if (ch === quote) quote = 0;
				} else if (ch === 34 || ch === 39) quote = ch;
				else if (ch === 91) bracketDepth += 1;
				else if (ch === 93) {
					if (bracketDepth > 0) bracketDepth -= 1;
				} else if (ch === 62 && bracketDepth === 0) break;
				i += 1;
			}
			pos = i < len ? i + 1 : len;
			continue;
		}
		let tagEnd = lt + 1;
		let quote = 0;
		while (tagEnd < len) {
			const ch = xml.charCodeAt(tagEnd);
			if (quote !== 0) {
				if (ch === quote) quote = 0;
			} else if (ch === 34 || ch === 39) quote = ch;
			else if (ch === 62) break;
			tagEnd += 1;
		}
		if (tagEnd >= len) break;
		let contentEnd = tagEnd;
		while (contentEnd > lt + 1 && xml.charCodeAt(contentEnd - 1) <= 32) contentEnd -= 1;
		const selfClosing = contentEnd > lt + 1 && xml.charCodeAt(contentEnd - 1) === 47;
		if (selfClosing) contentEnd -= 1;
		let nameEnd = lt + 1;
		while (nameEnd < contentEnd && xml.charCodeAt(nameEnd) > 32) nameEnd += 1;
		const localName = stripNamespacePrefix(xml.slice(lt + 1, nameEnd));
		const rawAttrs = nameEnd < contentEnd ? xml.slice(nameEnd, contentEnd) : "";
		handlers.onOpenTag?.(localName, rawAttrs, selfClosing);
		if (selfClosing) handlers.onCloseTag?.(localName);
		pos = tagEnd + 1;
	}
}
function parseXmlAttributes(rawAttrs) {
	const attrs = /* @__PURE__ */ new Map();
	const len = rawAttrs.length;
	let i = 0;
	while (i < len) {
		while (i < len && rawAttrs.charCodeAt(i) <= 32) i += 1;
		if (i >= len) break;
		const nameStart = i;
		while (i < len && rawAttrs.charCodeAt(i) > 32 && rawAttrs.charCodeAt(i) !== 61) i += 1;
		const fullName = rawAttrs.slice(nameStart, i);
		while (i < len && rawAttrs.charCodeAt(i) <= 32) i += 1;
		if (i >= len || rawAttrs.charCodeAt(i) !== 61) continue;
		i += 1;
		while (i < len && rawAttrs.charCodeAt(i) <= 32) i += 1;
		if (i >= len) break;
		const quote = rawAttrs.charCodeAt(i);
		let rawValue = "";
		if (quote === 34 || quote === 39) {
			i += 1;
			const valStart = i;
			const endQuote = rawAttrs.indexOf(quote === 34 ? "\"" : "'", valStart);
			if (endQuote === -1) break;
			rawValue = rawAttrs.slice(valStart, endQuote);
			i = endQuote + 1;
		} else {
			const valStart = i;
			while (i < len && rawAttrs.charCodeAt(i) > 32) i += 1;
			rawValue = rawAttrs.slice(valStart, i);
		}
		const decoded = decodeXmlEntities$1(rawValue);
		attrs.set(fullName, decoded);
		const localName = stripNamespacePrefix(fullName);
		if (localName !== fullName && !attrs.has(localName)) attrs.set(localName, decoded);
	}
	return attrs;
}
function parseRelationships(xml) {
	const rels = /* @__PURE__ */ new Map();
	scanXml(xml, { onOpenTag(localName, rawAttrs) {
		if (localName !== "Relationship") return;
		const attrs = parseXmlAttributes(rawAttrs);
		const id = attrs.get("Id");
		const target = attrs.get("Target");
		if (id === void 0 || target === void 0) return;
		const type = attrs.get("Type") ?? "";
		const external = (attrs.get("TargetMode") ?? "").toLowerCase() === "external";
		rels.set(id, {
			target,
			type,
			external
		});
	} });
	return rels;
}
function resolveArchiveBytes(archive, path) {
	const direct = archive.get(path);
	if (direct !== void 0) return direct;
	if (path.includes("%")) try {
		return archive.get(decodeURIComponent(path).toLowerCase());
	} catch (_invalidPercentEncoding) {}
}
function readArchiveText(archive, path) {
	const bytes = resolveArchiveBytes(archive, path);
	if (bytes === void 0) return void 0;
	return strFromU8(bytes);
}
function openWorkbook(bytes) {
	if (bytes.byteLength < 4) throw new KbError("source/extract-failed", "Empty or truncated XLSX workbook");
	if (bytes[0] === 208 && bytes[1] === 207 && bytes[2] === 17 && bytes[3] === 224) throw new KbError("source/extract-failed", "Password-protected or legacy binary Excel workbook is not supported");
	let totalDeclaredBytes = 0;
	let unzipped;
	try {
		unzipped = unzipSync(bytes, { filter(file) {
			if (!shouldInflateEntry(file)) return false;
			if (file.originalSize > MAX_ENTRY_DECOMPRESSED_BYTES) throw new KbError("source/extract-failed", `Workbook XML entry "${file.name}" exceeds maximum safe size`);
			totalDeclaredBytes += file.originalSize;
			if (totalDeclaredBytes > MAX_TOTAL_DECOMPRESSED_BYTES) throw new KbError("source/extract-failed", "Workbook XML exceeds maximum safe decompressed size");
			return true;
		} });
	} catch (error) {
		if (error instanceof KbError) throw error;
		throw new KbError("source/extract-failed", `Invalid XLSX archive: ${error instanceof Error ? error.message : String(error)}`, {}, { cause: error });
	}
	const archive = /* @__PURE__ */ new Map();
	let totalActualBytes = 0;
	for (const [entryName, entryBytes] of Object.entries(unzipped)) {
		if (entryBytes.byteLength > MAX_ENTRY_DECOMPRESSED_BYTES) throw new KbError("source/extract-failed", `Workbook XML entry "${entryName}" exceeds maximum safe size`);
		totalActualBytes += entryBytes.byteLength;
		if (totalActualBytes > MAX_TOTAL_DECOMPRESSED_BYTES) throw new KbError("source/extract-failed", "Workbook XML exceeds maximum safe decompressed size");
		archive.set(normalizeZipPath(entryName), entryBytes);
	}
	let workbookPath = "xl/workbook.xml";
	const rootRelsXml = readArchiveText(archive, "_rels/.rels");
	if (rootRelsXml !== void 0) {
		const rootRels = parseRelationships(rootRelsXml);
		for (const rel of rootRels.values()) if (!rel.external && rel.type.toLowerCase().endsWith("/officedocument")) {
			workbookPath = resolveRelativeZipPath("", rel.target);
			break;
		}
	}
	const workbookXml = readArchiveText(archive, workbookPath);
	if (workbookXml === void 0) throw new KbError("source/extract-failed", "Invalid XLSX archive: missing workbook.xml");
	const wbDir = parentDirOf(workbookPath);
	const wbBase = baseNameOf(workbookPath);
	const wbRelsXml = readArchiveText(archive, wbDir === "" ? `_rels/${wbBase}.rels` : `${wbDir}/_rels/${wbBase}.rels`);
	const wbRels = wbRelsXml !== void 0 ? parseRelationships(wbRelsXml) : /* @__PURE__ */ new Map();
	let sharedStringsPath = resolveRelativeZipPath(wbDir, "sharedStrings.xml");
	let stylesPath = resolveRelativeZipPath(wbDir, "styles.xml");
	for (const rel of wbRels.values()) {
		if (rel.external) continue;
		const lowerType = rel.type.toLowerCase();
		if (lowerType.endsWith("/sharedstrings")) sharedStringsPath = resolveRelativeZipPath(wbDir, rel.target);
		else if (lowerType.endsWith("/styles")) stylesPath = resolveRelativeZipPath(wbDir, rel.target);
	}
	const rawSheets = [];
	let date1904 = false;
	let inSheets = false;
	scanXml(workbookXml, {
		onOpenTag(localName, rawAttrs) {
			if (localName === "sheets") {
				inSheets = true;
				return;
			}
			if (localName === "workbookPr") {
				const val = (parseXmlAttributes(rawAttrs).get("date1904") ?? "").toLowerCase();
				if (val === "1" || val === "true") date1904 = true;
				return;
			}
			if (inSheets && localName === "sheet") {
				const attrs = parseXmlAttributes(rawAttrs);
				const name = attrs.get("name");
				if (name === void 0) return;
				const relId = attrs.get("r:id") ?? attrs.get("id");
				rawSheets.push({
					name,
					relId
				});
			}
		},
		onCloseTag(localName) {
			if (localName === "sheets") inSheets = false;
		}
	});
	const sheets = [];
	for (let i = 0; i < rawSheets.length; i += 1) {
		const rawSheet = rawSheets[i];
		let targetPath;
		if (rawSheet.relId !== void 0) {
			const rel = wbRels.get(rawSheet.relId);
			if (rel !== void 0) {
				if (rel.external) continue;
				const lowerType = rel.type.toLowerCase();
				if (lowerType.endsWith("/chartsheet") || lowerType.endsWith("/dialogsheet")) continue;
				targetPath = resolveRelativeZipPath(wbDir, rel.target);
			}
		}
		if (targetPath === void 0) {
			const fallback = resolveRelativeZipPath(wbDir, `worksheets/sheet${i + 1}.xml`);
			if (resolveArchiveBytes(archive, fallback) !== void 0) targetPath = fallback;
		}
		if (targetPath !== void 0 && resolveArchiveBytes(archive, targetPath) !== void 0) sheets.push({
			name: rawSheet.name,
			path: targetPath
		});
	}
	return {
		archive,
		sheets,
		sharedStringsPath,
		stylesPath,
		date1904
	};
}
function parseSharedStrings(archive, path) {
	const xml = readArchiveText(archive, path);
	if (xml === void 0) return [];
	const strings = [];
	let inSi = false;
	let inT = false;
	let phoneticDepth = 0;
	let currentParts = [];
	scanXml(xml, {
		onOpenTag(localName) {
			if (localName === "si") {
				inSi = true;
				currentParts = [];
			} else if (inSi && localName === "rPh") phoneticDepth += 1;
			else if (inSi && phoneticDepth === 0 && localName === "t") inT = true;
		},
		onText(rawText, isCdata) {
			if (!inT) return;
			currentParts.push(isCdata ? rawText : decodeXmlEntities$1(rawText));
		},
		onCloseTag(localName) {
			if (localName === "t" && inT) inT = false;
			else if (localName === "rPh" && phoneticDepth > 0) phoneticDepth -= 1;
			else if (localName === "si" && inSi) {
				strings.push(decodeOoxmlText(currentParts.join("")));
				inSi = false;
			}
		}
	});
	return strings;
}
function isBuiltInDateNumFmt(numFmtId) {
	if (numFmtId >= 14 && numFmtId <= 22) return true;
	if (numFmtId >= 27 && numFmtId <= 36) return true;
	if (numFmtId >= 45 && numFmtId <= 47) return true;
	if (numFmtId >= 50 && numFmtId <= 58) return true;
	return false;
}
function isBuiltInTimeOnlyNumFmt(numFmtId) {
	return numFmtId >= 18 && numFmtId <= 21 || numFmtId >= 45 && numFmtId <= 47;
}
function isBuiltInElapsedTimeNumFmt(numFmtId) {
	return numFmtId === 46;
}
function classifyDateFormatCode(formatCode) {
	let sectionEnd = formatCode.length;
	let inQuotes = false;
	for (let i = 0; i < formatCode.length; i += 1) {
		const ch = formatCode[i];
		if (ch === "\\") {
			i += 1;
			continue;
		}
		if (ch === "\"") inQuotes = !inQuotes;
		else if (ch === ";" && !inQuotes) {
			sectionEnd = i;
			break;
		}
	}
	const stripped = formatCode.slice(0, sectionEnd).replace(/"[^"]*"/g, "").replace(/\\./g, "").replace(/_./g, "").replace(/\*./g, "").replace(/\[(?![hmsHMS]+\])[^\]]*\]/g, "");
	const elapsed = /\[[hms]+\]/i.test(stripped);
	const hasAmPm = /am\/pm|a\/p/i.test(stripped);
	let hasDatePart = /[年月日]/.test(stripped);
	let hasTimePart = elapsed || hasAmPm || /[时分秒]/.test(stripped);
	let hasMonthToken = false;
	const runs = stripped.replace(/am\/pm|a\/p/gi, " ").match(/[a-z]+/gi) ?? [];
	for (const run of runs) {
		if (!/^(?:y{2,4}|m{1,5}|d{1,4}|h{1,2}|s{1,2})+$/i.test(run)) continue;
		if (/[yd]/i.test(run)) hasDatePart = true;
		if (/[hs]/i.test(run)) hasTimePart = true;
		if (/m/i.test(run)) hasMonthToken = true;
	}
	if (!hasDatePart && !hasTimePart && !hasMonthToken) return {
		isDate: false,
		timeOnly: false,
		elapsed: false
	};
	return {
		isDate: true,
		timeOnly: hasTimePart && !hasDatePart,
		elapsed
	};
}
function parseStyles(archive, path) {
	const dateStyles = /* @__PURE__ */ new Set();
	const timeOnlyStyles = /* @__PURE__ */ new Set();
	const elapsedTimeStyles = /* @__PURE__ */ new Set();
	const xml = readArchiveText(archive, path);
	if (xml === void 0) return {
		dateStyles,
		timeOnlyStyles,
		elapsedTimeStyles
	};
	const customNumFmts = /* @__PURE__ */ new Map();
	const cellXfNumFmtIds = [];
	let inNumFmts = false;
	let inCellXfs = false;
	scanXml(xml, {
		onOpenTag(localName, rawAttrs) {
			if (localName === "numFmts") {
				inNumFmts = true;
				return;
			}
			if (localName === "cellXfs") {
				inCellXfs = true;
				return;
			}
			if (inNumFmts && localName === "numFmt") {
				const attrs = parseXmlAttributes(rawAttrs);
				const id = Number.parseInt(attrs.get("numFmtId") ?? "", 10);
				const code = attrs.get("formatCode");
				if (Number.isInteger(id) && code !== void 0) customNumFmts.set(id, code);
				return;
			}
			if (inCellXfs && localName === "xf") {
				const attrs = parseXmlAttributes(rawAttrs);
				const id = Number.parseInt(attrs.get("numFmtId") ?? "0", 10);
				cellXfNumFmtIds.push(Number.isInteger(id) ? id : 0);
			}
		},
		onCloseTag(localName) {
			if (localName === "numFmts") inNumFmts = false;
			else if (localName === "cellXfs") inCellXfs = false;
		}
	});
	for (let styleIdx = 0; styleIdx < cellXfNumFmtIds.length; styleIdx += 1) {
		const numFmtId = cellXfNumFmtIds[styleIdx];
		const customCode = customNumFmts.get(numFmtId);
		if (customCode !== void 0) {
			const classified = classifyDateFormatCode(customCode);
			if (classified.isDate) {
				dateStyles.add(styleIdx);
				if (classified.timeOnly) timeOnlyStyles.add(styleIdx);
				if (classified.elapsed) elapsedTimeStyles.add(styleIdx);
			}
		} else if (isBuiltInDateNumFmt(numFmtId)) {
			dateStyles.add(styleIdx);
			if (isBuiltInTimeOnlyNumFmt(numFmtId)) timeOnlyStyles.add(styleIdx);
			if (isBuiltInElapsedTimeNumFmt(numFmtId)) elapsedTimeStyles.add(styleIdx);
		}
	}
	return {
		dateStyles,
		timeOnlyStyles,
		elapsedTimeStyles
	};
}
function pad2(n) {
	return n < 10 ? `0${n}` : String(n);
}
function formatExcelDate(serial, date1904, timeOnly, elapsed) {
	if (!Number.isFinite(serial) || serial < 0 || serial > MAX_EXCEL_SERIAL) return String(serial);
	if (elapsed || timeOnly && serial < 1 || !date1904 && serial < 1) {
		const totalSeconds = Math.round(serial * 86400);
		const hours = Math.floor(totalSeconds / 3600);
		const minutes = Math.floor(totalSeconds % 3600 / 60);
		const seconds = totalSeconds % 60;
		return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
	}
	let epochMs;
	if (date1904) epochMs = Date.UTC(1904, 0, 1);
	else if (serial < 60) epochMs = Date.UTC(1899, 11, 31);
	else epochMs = Date.UTC(1899, 11, 30);
	const date = new Date(epochMs + Math.round(serial * EXCEL_DAY_MS));
	if (Number.isNaN(date.getTime())) return String(serial);
	if (date.getUTCHours() === 0 && date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0) return date.toISOString().slice(0, 10);
	return date.toISOString();
}
function parseCellColumnIndex(cellRef, fallbackCol) {
	if (cellRef === void 0 || cellRef === "") return fallbackCol;
	let col = 0;
	for (let i = 0; i < cellRef.length; i += 1) {
		const code = cellRef.charCodeAt(i);
		if (code >= 65 && code <= 90) col = col * 26 + (code - 64);
		else if (code >= 97 && code <= 122) col = col * 26 + (code - 96);
		else break;
		if (col > MAX_COLUMNS) return col;
	}
	return col > 0 ? col : fallbackCol;
}
function parseWorksheetRows(xml, sharedStrings, styles, date1904, limit) {
	const rows = [];
	let totalRows = 0;
	let columnCount = 0;
	let inSheetData = false;
	let inRow = false;
	let rowValues = [];
	let rowHasValue = false;
	let lastCol = 0;
	let inCell = false;
	let skipCell = false;
	let cellCol = 0;
	let cellType = "";
	let cellStyle = -1;
	let inValue = false;
	let inInlineStr = false;
	let inInlineT = false;
	let phoneticDepth = 0;
	let valueParts = [];
	let inlineParts = [];
	scanXml(xml, {
		onOpenTag(localName, rawAttrs) {
			if (localName === "sheetData") {
				inSheetData = true;
				return;
			}
			if (!inSheetData) return;
			if (localName === "row") {
				inRow = true;
				rowHasValue = false;
				lastCol = 0;
				rowValues = [];
				return;
			}
			if (!inRow) return;
			if (localName === "c") {
				inCell = true;
				inValue = false;
				inInlineStr = false;
				inInlineT = false;
				phoneticDepth = 0;
				if (rows.length >= limit && rowHasValue) {
					skipCell = true;
					return;
				}
				const attrs = rawAttrs !== "" ? parseXmlAttributes(rawAttrs) : void 0;
				const col = parseCellColumnIndex(attrs?.get("r"), lastCol + 1);
				lastCol = col;
				cellCol = col;
				if (col > MAX_COLUMNS) {
					skipCell = true;
					return;
				}
				skipCell = false;
				cellType = attrs?.get("t") ?? "";
				const rawStyle = attrs?.get("s");
				cellStyle = rawStyle !== void 0 ? Number.parseInt(rawStyle, 10) : -1;
				valueParts = [];
				inlineParts = [];
				return;
			}
			if (!inCell || skipCell) return;
			if (localName === "v") inValue = true;
			else if (localName === "is") inInlineStr = true;
			else if (inInlineStr && localName === "rPh") phoneticDepth += 1;
			else if (inInlineStr && phoneticDepth === 0 && localName === "t") inInlineT = true;
		},
		onText(rawText, isCdata) {
			if (!inCell || skipCell) return;
			if (inValue) valueParts.push(isCdata ? rawText : decodeXmlEntities$1(rawText));
			else if (inInlineT) inlineParts.push(isCdata ? rawText : decodeXmlEntities$1(rawText));
		},
		onCloseTag(localName) {
			if (localName === "sheetData") {
				inSheetData = false;
				return;
			}
			if (!inSheetData) return;
			if (localName === "v" && inValue) {
				inValue = false;
				return;
			}
			if (localName === "t" && inInlineT) {
				inInlineT = false;
				return;
			}
			if (localName === "rPh" && phoneticDepth > 0) {
				phoneticDepth -= 1;
				return;
			}
			if (localName === "is" && inInlineStr) {
				inInlineStr = false;
				return;
			}
			if (localName === "c" && inCell) {
				inCell = false;
				if (skipCell) {
					skipCell = false;
					return;
				}
				let cellText = "";
				if (cellType === "s") {
					const idx = Number.parseInt(valueParts.join("").trim(), 10);
					if (Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length) cellText = sharedStrings[idx] ?? "";
				} else if (cellType === "inlineStr") cellText = decodeOoxmlText(inlineParts.join(""));
				else if (cellType === "str") cellText = decodeOoxmlText(valueParts.join(""));
				else if (cellType === "b") {
					const rawBool = valueParts.join("").trim().toLowerCase();
					if (rawBool === "1" || rawBool === "true") cellText = "true";
					else if (rawBool === "0" || rawBool === "false") cellText = "false";
					else cellText = rawBool;
				} else if (cellType === "e" || cellType === "d") cellText = valueParts.join("").trim();
				else {
					const rawNum = valueParts.join("").trim();
					if (rawNum !== "") {
						const num = Number(rawNum);
						if (Number.isFinite(num)) {
							if (cellStyle >= 0 && styles.dateStyles.has(cellStyle)) cellText = formatExcelDate(num, date1904, styles.timeOnlyStyles.has(cellStyle), styles.elapsedTimeStyles.has(cellStyle));
							else cellText = String(num);
						} else cellText = rawNum;
					}
				}
				if (cellText !== "") {
					rowHasValue = true;
					if (rows.length < limit) {
						while (rowValues.length < cellCol - 1) rowValues.push("");
						rowValues[cellCol - 1] = cellText;
					}
				}
				return;
			}
			if (localName === "row" && inRow) {
				inRow = false;
				if (!rowHasValue) return;
				totalRows += 1;
				if (rows.length >= limit) return;
				while (rowValues.length > 0 && rowValues[rowValues.length - 1] === "") rowValues.pop();
				if (rowValues.length > columnCount) columnCount = rowValues.length;
				rows.push(rowValues);
			}
		}
	});
	return {
		rows,
		totalRows,
		columnCount
	};
}
/**
* Extract structured per-sheet text and metadata from an `.xlsx` OOXML workbook.
* Rejects with `KbError('source/extract-failed')` when the archive is corrupted, encrypted, or exceeds XML size caps.
* @param bytes - raw XLSX bytes.
* @param sha256 - content hash.
* @param maxIndexedRows - per-sheet row cap for indexing.
* @returns {@link ExtractedSourceDocument}.
*/
async function extractXlsxBytes(bytes, sha256, maxIndexedRows) {
	const workbook = openWorkbook(bytes);
	const sharedStrings = parseSharedStrings(workbook.archive, workbook.sharedStringsPath);
	const styles = parseStyles(workbook.archive, workbook.stylesPath);
	const sheets = [];
	const sections = [];
	let totalRowsAll = 0;
	let truncatedRows = false;
	for (const sheet of workbook.sheets) {
		const sheetXml = readArchiveText(workbook.archive, sheet.path);
		if (sheetXml === void 0) continue;
		const { rows, totalRows, columnCount } = parseWorksheetRows(sheetXml, sharedStrings, styles, workbook.date1904, maxIndexedRows);
		totalRowsAll += totalRows;
		if (totalRows > maxIndexedRows) truncatedRows = true;
		const headers = rows[0] ?? [];
		sheets.push({
			name: sheet.name,
			rowCount: totalRows,
			columnCount,
			headers
		});
		sections.push({
			locator: {
				kind: "sheet",
				sheet: sheet.name,
				rowCount: totalRows
			},
			title: sheet.name,
			text: rows.map((r) => r.join(" | ")).join("\n")
		});
	}
	return {
		version: 1,
		fileKind: "excel",
		sha256,
		size: bytes.byteLength,
		lowTextPages: [],
		sheets,
		totalRows: totalRowsAll,
		truncatedRows,
		sections,
		extractedAt: Date.now()
	};
}
/**
* Read a paginated slice of rows from one worksheet of an `.xlsx` OOXML workbook.
* Falls back to the first worksheet when `options.sheet` is omitted or absent, returns empty rows when no worksheets
* exist, and rejects with `KbError('source/extract-failed')` on malformed, encrypted, or oversized archives.
* @param bytes - raw XLSX bytes.
* @param options - requested sheet name, row offset, and page size.
* @returns {@link TablePageData}.
*/
async function readXlsxTablePage(bytes, options) {
	const workbook = openWorkbook(bytes);
	const sheetNames = workbook.sheets.map((s) => s.name);
	const activeSheet = (options.sheet !== void 0 ? workbook.sheets.find((s) => s.name === options.sheet) : void 0) ?? workbook.sheets[0];
	if (activeSheet === void 0) return {
		fileKind: "excel",
		sheets: [],
		totalRows: 0,
		rowOffset: 0,
		rows: []
	};
	const sheetXml = readArchiveText(workbook.archive, activeSheet.path);
	if (sheetXml === void 0) return {
		fileKind: "excel",
		sheet: activeSheet.name,
		sheets: sheetNames,
		totalRows: 0,
		rowOffset: 0,
		rows: []
	};
	const sharedStrings = parseSharedStrings(workbook.archive, workbook.sharedStringsPath);
	const styles = parseStyles(workbook.archive, workbook.stylesPath);
	const rowOffset = Math.max(0, options.rowOffset ?? 0);
	const pageSize = Math.min(Math.max(1, options.pageSize ?? 200), 1e3);
	const { rows, totalRows } = parseWorksheetRows(sheetXml, sharedStrings, styles, workbook.date1904, rowOffset + pageSize);
	const slice = rows.slice(rowOffset, rowOffset + pageSize);
	return {
		fileKind: "excel",
		sheet: activeSheet.name,
		sheets: sheetNames,
		totalRows,
		rowOffset,
		rows: slice,
		truncated: rowOffset + slice.length < totalRows
	};
}
// src/extract/pdf.ts
const LOW_TEXT_THRESHOLD$1 = 20;
/**
* Extract page-by-page text from PDF bytes using `pdfjs-dist` legacy Node build,
* flagging sparse/scanned pages in `lowTextPages`.
* @param bytes - raw PDF bytes.
* @param sha256 - file digest.
* @param fileKind - logical source kind (`pdf`, or `word`/`ppt` when converted via office-kit).
* @returns {@link ExtractedSourceDocument}.
*/
async function extractPdfBytes(bytes, sha256, fileKind = "pdf") {
	const loadingTask = (await import("pdfjs-dist/legacy/build/pdf.mjs")).getDocument({
		data: new Uint8Array(bytes),
		useSystemFonts: true,
		disableFontFace: true,
		verbosity: 0
	});
	const doc = await loadingTask.promise;
	try {
		const sections = [];
		const lowTextPages = [];
		for (let pageNum = 1; pageNum <= doc.numPages; pageNum += 1) {
			const page = await doc.getPage(pageNum);
			const content = await page.getTextContent();
			const parts = [];
			for (const rawItem of content.items) {
				const item = rawItem;
				if (typeof item.str === "string") {
					parts.push(item.str);
					if (item.hasEOL === true) parts.push("\n");
					else parts.push(" ");
				}
			}
			const text = parts.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
			const lowText = text.replace(/\s+/g, "").length < LOW_TEXT_THRESHOLD$1;
			if (lowText) lowTextPages.push(pageNum);
			sections.push({
				locator: {
					kind: "page",
					page: pageNum
				},
				title: `Page ${pageNum}`,
				text,
				...lowText ? { lowText: true } : {}
			});
			page.cleanup();
		}
		return {
			version: 1,
			fileKind,
			sha256,
			size: bytes.byteLength,
			pageCount: doc.numPages,
			lowTextPages,
			sections,
			extractedAt: Date.now()
		};
	} finally {
		await loadingTask.destroy();
	}
}
// src/extract/pptx.ts
const LOW_TEXT_THRESHOLD = 20;
function decodeXmlEntities(raw) {
	return raw.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16))).replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number.parseInt(dec, 10)));
}
function extractDrawingText(xml) {
	const lines = [];
	const paraRe = /<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/g;
	let pMatch;
	while ((pMatch = paraRe.exec(xml)) !== null) {
		const runs = [];
		const tRe = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g;
		let tMatch;
		while ((tMatch = tRe.exec(pMatch[1] ?? "")) !== null) runs.push(decodeXmlEntities(tMatch[1] ?? ""));
		const joined = runs.join("").trim();
		if (joined !== "") lines.push(joined);
	}
	return lines.join("\n");
}
/**
* Extract slide text and speaker notes per slide from a `.pptx` OOXML archive.
* Flags slides with sparse text (image/diagram-heavy slides) in `lowTextPages`.
* @param bytes - raw PPTX bytes.
* @param sha256 - file digest.
* @returns {@link ExtractedSourceDocument}.
*/
function extractPptxBytes(bytes, sha256) {
	const archive = unzipSync(bytes);
	const slideEntries = Object.keys(archive).map((name) => {
		const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name);
		return m !== null ? {
			name,
			slideNumber: Number(m[1])
		} : null;
	}).filter((item) => item !== null).sort((a, b) => a.slideNumber - b.slideNumber);
	const sections = [];
	const lowTextPages = [];
	for (const { name, slideNumber } of slideEntries) {
		const slideText = extractDrawingText(strFromU8(archive[name]));
		const notesBytes = archive[`ppt/notesSlides/notesSlide${slideNumber}.xml`];
		const notesText = notesBytes !== void 0 ? extractDrawingText(strFromU8(notesBytes)) : "";
		const combined = notesText !== "" ? `${slideText}${slideText !== "" ? "\n\n" : ""}[Notes]\n${notesText}` : slideText;
		const lowText = combined.replace(/\s+/g, "").length < LOW_TEXT_THRESHOLD;
		if (lowText) lowTextPages.push(slideNumber);
		const firstLine = slideText.split("\n", 1)[0]?.trim();
		sections.push({
			locator: {
				kind: "page",
				page: slideNumber
			},
			title: firstLine && firstLine.length > 0 ? firstLine.slice(0, 80) : `Slide ${slideNumber}`,
			text: combined,
			...lowText ? { lowText: true } : {}
		});
	}
	return {
		version: 1,
		fileKind: "ppt",
		sha256,
		size: bytes.byteLength,
		pageCount: slideEntries.length,
		lowTextPages,
		sections,
		extractedAt: Date.now()
	};
}
// src/extract/service.ts
/**
* Extracts structured text from PDF / Word / Excel / CSV·TSV / PPT reference documents
* and caches results by content SHA-256 in the plugin's private cache directory (zero intrusion in KB folders).
* Integrates with DSH's optional `ctx.officeKit` for Office-to-PDF preview and on-demand page image rendering.
*/
var SourceExtractorService = class {
	cacheDir;
	config;
	getOfficeKit;
	inMemory = /* @__PURE__ */ new Map();
	constructor(cacheDir, config, getOfficeKit) {
		this.cacheDir = cacheDir;
		this.config = config;
		this.getOfficeKit = getOfficeKit;
	}
	cacheFileFor(sha256) {
		return join(this.cacheDir, "extracted", `${sha256}.json`);
	}
	async readCached(sha256) {
		const hit = this.inMemory.get(sha256);
		if (hit !== void 0) return hit;
		let raw;
		try {
			raw = await readFile(this.cacheFileFor(sha256), "utf8");
		} catch (_cacheMiss) {
			return;
		}
		try {
			const parsed = JSON.parse(raw);
			if (parsed.version === 1 && parsed.sha256 === sha256) {
				this.inMemory.set(sha256, parsed);
				return parsed;
			}
		} catch (_corruptCache) {}
	}
	async writeCached(doc) {
		this.inMemory.set(doc.sha256, doc);
		const dir = join(this.cacheDir, "extracted");
		try {
			await mkdir(dir, { recursive: true });
		} catch (_mkdirFailed) {
			return;
		}
		try {
			await atomicWriteFile(this.cacheFileFor(doc.sha256), JSON.stringify(doc));
		} catch (_writeFailed) {}
	}
	buildOfficeSource(kb, relPath, absPath, size, mtimeMs) {
		const version = `${Math.trunc(mtimeMs)}:${size}`;
		return {
			key: `omk:${kb.id}:${relPath}`,
			version,
			bytes: size,
			read: async (signal, maxBytes) => {
				signal.throwIfAborted();
				const info = await stat(absPath);
				const currentVersion = `${Math.trunc(info.mtimeMs)}:${info.size}`;
				if (info.size > maxBytes) throw new KbError("source/too-large", `File exceeds converter capacity (${maxBytes} bytes)`);
				const bytes = await readFile(absPath);
				signal.throwIfAborted();
				return {
					bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
					version: currentVersion
				};
			}
		};
	}
	/**
	* Extract (or return cached) structured sections for a reference document inside a knowledge base.
	* @param kb - target knowledge base.
	* @param rawPath - relative path to the reference document.
	* @param signal - optional cancellation signal.
	* @returns structured {@link ExtractedSourceDocument}.
	*/
	async extract(kb, rawPath, signal) {
		const target = await resolveKbPath(kb, rawPath, { mustExist: true });
		const fileKind = classifySourceKind(target.relPath);
		if (fileKind === void 0) throw new KbError("source/unsupported-type", `Not a supported reference file: "${target.relPath}"`);
		const info = await stat(target.absPath);
		if (!info.isFile()) throw new KbError("doc/not-found", `Reference file not found: "${target.relPath}"`);
		if (info.size > this.config.maxSourceFileBytes) throw new KbError("source/too-large", `File exceeds maximum allowed size (${this.config.maxSourceFileBytes} bytes)`);
		const rawBuffer = await readFile(target.absPath);
		signal?.throwIfAborted();
		const bytes = new Uint8Array(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const cached = await this.readCached(sha256);
		if (cached !== void 0) return cached;
		const ext = lowerExtension(target.relPath);
		let extracted;
		try {
			if (ext === ".pdf") extracted = await extractPdfBytes(bytes, sha256, "pdf");
			else if (ext === ".csv" || ext === ".tsv") extracted = extractCsvBytes(bytes, sha256, {
				isTsv: ext === ".tsv",
				maxIndexedRows: this.config.maxIndexedTableRows
			});
			else if (ext === ".xlsx") extracted = await extractXlsxBytes(bytes, sha256, this.config.maxIndexedTableRows);
			else if (ext === ".docx") extracted = extractDocxBytes(bytes, sha256);
			else if (ext === ".pptx") extracted = extractPptxBytes(bytes, sha256);
			else if (ext === ".doc" || ext === ".ppt" || ext === ".xls") {
				const kit = this.getOfficeKit?.();
				if (kit === void 0) extracted = {
					version: 1,
					fileKind,
					sha256,
					size: bytes.byteLength,
					pageCount: 0,
					lowTextPages: [],
					sections: [{
						locator: {
							kind: "page",
							page: 1
						},
						title: target.relPath,
						text: `Legacy binary Office file (${ext}). Enable DSH office-kit for full text extraction and PDF preview.`,
						lowText: true
					}],
					extractedAt: Date.now()
				};
				else {
					const officeExt = ext.slice(1);
					extracted = await extractPdfBytes((await kit.convert({
						extension: officeExt,
						priority: "background",
						source: this.buildOfficeSource(kb, target.relPath, target.absPath, info.size, info.mtimeMs)
					}, signal)).pdf, sha256, fileKind);
				}
			} else throw new KbError("source/unsupported-type", `Unsupported extension: "${ext}"`);
		} catch (error) {
			if (error instanceof KbError) throw error;
			throw new KbError("source/extract-failed", `Failed to extract "${target.relPath}": ${error instanceof Error ? error.message : String(error)}`, { path: target.relPath }, { cause: error });
		}
		await this.writeCached(extracted);
		return extracted;
	}
	/**
	* Read paginated table rows for Excel (`.xlsx`) or CSV/TSV reference files.
	* @param kb - target knowledge base.
	* @param rawPath - relative file path.
	* @param options - sheet name, row offset, and page size.
	* @returns {@link TablePageData}.
	*/
	async readTablePage(kb, rawPath, options = {}) {
		const target = await resolveKbPath(kb, rawPath, { mustExist: true });
		const ext = lowerExtension(target.relPath);
		if ((await stat(target.absPath)).size > this.config.maxSourceFileBytes) throw new KbError("source/too-large", `File exceeds limit (${this.config.maxSourceFileBytes} bytes)`);
		const rawBuffer = await readFile(target.absPath);
		const bytes = new Uint8Array(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength);
		try {
			if (ext === ".csv" || ext === ".tsv") return readCsvTablePage(bytes, {
				isTsv: ext === ".tsv",
				rowOffset: options.rowOffset,
				pageSize: options.pageSize
			});
			if (ext === ".xlsx") return await readXlsxTablePage(bytes, options);
		} catch (error) {
			if (error instanceof KbError) throw error;
			throw new KbError("source/extract-failed", `Failed to read table "${target.relPath}": ${error instanceof Error ? error.message : String(error)}`, { path: target.relPath }, { cause: error });
		}
		throw new KbError("source/preview-unavailable", `Tabular preview is only available for .xlsx, .csv, and .tsv files`);
	}
	/**
	* Convert a Word or PowerPoint document to PDF bytes via DSH's optional `ctx.officeKit` for high-fidelity preview.
	* @param kb - target knowledge base.
	* @param rawPath - relative path to `.doc`/`.docx`/`.ppt`/`.pptx`.
	* @param signal - cancellation signal.
	* @returns PDF byte array.
	*/
	async convertToPreviewPdf(kb, rawPath, signal) {
		const target = await resolveKbPath(kb, rawPath, { mustExist: true });
		const ext = lowerExtension(target.relPath);
		if (ext === ".pdf") {
			const buf = await readFile(target.absPath);
			return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
		}
		if (![
			".doc",
			".docx",
			".ppt",
			".pptx"
		].includes(ext)) throw new KbError("source/preview-unavailable", `PDF conversion is only supported for Word and PowerPoint documents`);
		const kit = this.getOfficeKit?.();
		if (kit === void 0) throw new KbError("source/preview-unavailable", "DSH office-kit is not available in this Host composition");
		const info = await stat(target.absPath);
		try {
			return (await kit.convert({
				extension: ext.slice(1),
				priority: "foreground",
				source: this.buildOfficeSource(kb, target.relPath, target.absPath, info.size, info.mtimeMs)
			}, signal)).pdf;
		} catch (error) {
			throw new KbError("source/preview-unavailable", `Office PDF conversion failed: ${error instanceof Error ? error.message : String(error)}`, { path: target.relPath }, { cause: error });
		}
	}
	/**
	* Render selected pages of a PDF, Word, or PowerPoint file into PNG images for visual AI inspection (`kb_render_page`).
	* @param kb - target knowledge base.
	* @param rawPath - relative path to the file.
	* @param pages - 1-based page numbers (capped at 4 pages per call).
	* @param signal - cancellation signal.
	* @returns PNG image buffers encoded as base64.
	*/
	async renderPageImages(kb, rawPath, pages, signal) {
		const target = await resolveKbPath(kb, rawPath, { mustExist: true });
		const ext = lowerExtension(target.relPath);
		if (![
			".pdf",
			".doc",
			".docx",
			".ppt",
			".pptx"
		].includes(ext)) throw new KbError("source/render-unavailable", `Visual page rendering is only supported for PDF, Word, and PowerPoint files`);
		const kit = this.getOfficeKit?.();
		if (kit === void 0) throw new KbError("source/render-unavailable", "Visual page rendering requires DSH office-kit (not mounted in this Host)");
		const uniquePages = [...new Set(pages.filter((p) => Number.isInteger(p) && p >= 1))].slice(0, 4);
		if (uniquePages.length === 0) throw new KbError("kb/bad-request", "Provide at least one valid 1-based page number");
		const info = await stat(target.absPath);
		try {
			return (await kit.renderImages({
				extension: ext.slice(1),
				source: this.buildOfficeSource(kb, target.relPath, target.absPath, info.size, info.mtimeMs),
				pages: uniquePages,
				dpi: 144,
				maxImages: 4,
				maxPixels: 4e6,
				maxDimension: 2200,
				maxBytes: 6291456
			}, signal)).images.map((img, index) => ({
				page: img.page ?? uniquePages[index] ?? index + 1,
				mimeType: "image/png",
				base64: Buffer.from(img.png).toString("base64"),
				bytes: img.png.byteLength
			}));
		} catch (error) {
			throw new KbError("source/render-unavailable", `Page image rendering failed: ${error instanceof Error ? error.message : String(error)}`, {
				path: target.relPath,
				pages: uniquePages
			}, { cause: error });
		}
	}
};
/**
* Helper resolving optional `officeKit` from Cordis context without declaring a hard dependency.
* @param ctx - Cordis Host context.
* @returns active OfficeKit instance or undefined.
*/
function resolveOptionalOfficeKit(ctx) {
	return ctx.get("officeKit") ?? void 0;
}
// src/host/config.ts
const DEFAULT_MAX_IMAGE_BYTES = 15728640;
const DEFAULT_MAX_SOURCE_FILE_BYTES = 52428800;
const DEFAULT_MAX_INDEXED_TABLE_ROWS = 1e4;
const DEFAULT_WATCH_DEBOUNCE_MS = 300;
const DEFAULT_MAX_FILE_VERSIONS$1 = 5;
const DEFAULT_VERSION_AUTO_COALESCE_MS = 3e5;
/** Cordis schema validating plugin configuration at load time. */
const Config = Schema.object({
	defaultRoot: Schema.string().description("Base directory for newly created managed knowledge bases."),
	defaultAssetsDir: Schema.string().default("assets").description("Relative directory inside each knowledge base for uploaded Markdown images."),
	maxImageBytes: Schema.natural().min(1024).default(DEFAULT_MAX_IMAGE_BYTES).description("Maximum Markdown image upload size in bytes."),
	maxSourceFileBytes: Schema.natural().min(1024).default(DEFAULT_MAX_SOURCE_FILE_BYTES).description("Maximum size in bytes for a reference upload or an AI deletion backup."),
	maxIndexedTableRows: Schema.natural().min(100).default(DEFAULT_MAX_INDEXED_TABLE_ROWS).description("Maximum rows indexed per spreadsheet sheet or CSV/TSV file."),
	watchDebounceMs: Schema.natural().min(50).default(DEFAULT_WATCH_DEBOUNCE_MS).description("Debounce delay in milliseconds for directory watch updates."),
	visibleExtensions: Schema.array(Schema.string()).default([...DEFAULT_VISIBLE_EXTENSIONS]).description("File extensions (or \"*\") displayed in knowledge base directory trees and kb_list."),
	aiOrganizeExtensions: Schema.array(Schema.string()).default([...DEFAULT_AI_ORGANIZE_EXTENSIONS]).description("Allowed file extensions (or \"*\") for AI move and delete tools (kb_move, kb_delete)."),
	aiEditExtensions: Schema.array(Schema.string()).default([...DEFAULT_AI_EDIT_EXTENSIONS]).description("Allowed text file extensions (or \"*\") for AI text-editing tools (kb_create, kb_write, kb_edit)."),
	versionsDir: Schema.string().description("Directory storing durable per-file version snapshots. Defaults to <dshHome>/storage/oh-my-knowledge/versions."),
	maxFileVersions: Schema.natural().min(1).max(100).default(DEFAULT_MAX_FILE_VERSIONS$1).description("Maximum number of historical version snapshots retained per file."),
	versionAutoCoalesceMs: Schema.natural().min(0).default(DEFAULT_VERSION_AUTO_COALESCE_MS).description("Coalescing window in milliseconds for debounced auto-save snapshots.")
});
/**
* Validate and resolve relative asset directory name without permitting traversal.
* @param raw - configured relative assets directory name.
* @returns normalized single or nested relative POSIX-safe path.
*/
function resolveAssetsDir(raw) {
	const trimmed = raw.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
	if (trimmed === "" || trimmed === "." || trimmed.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) throw new Error(`oh-my-knowledge: invalid defaultAssetsDir "${raw}"`);
	return trimmed;
}
/**
* Resolve plugin configuration into concrete runtime values.
* @param input - validated configuration values supplied by Cordis.
* @param env - environment mapping used to resolve default DSH home when `defaultRoot` is omitted.
* @returns normalized runtime configuration.
*/
function resolveKnowledgeConfig(input = {}, env = process.env) {
	const dshHome = env.DSH_HOME && env.DSH_HOME.trim() !== "" ? resolve(env.DSH_HOME.trim()) : join(homedir(), ".dsh");
	const rawRoot = input.defaultRoot?.trim();
	const defaultRoot = rawRoot && rawRoot !== "" ? isAbsolute(rawRoot) ? normalize(rawRoot) : resolve(dshHome, rawRoot) : join(dshHome, "knowledge");
	const rawVersionsDir = input.versionsDir?.trim();
	const versionsDir = rawVersionsDir && rawVersionsDir !== "" ? isAbsolute(rawVersionsDir) ? normalize(rawVersionsDir) : resolve(dshHome, rawVersionsDir) : join(dshHome, "storage", "oh-my-knowledge", "versions");
	const defaultAssetsDir = resolveAssetsDir(input.defaultAssetsDir ?? "assets");
	const maxImageBytes = input.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
	const maxSourceFileBytes = input.maxSourceFileBytes ?? DEFAULT_MAX_SOURCE_FILE_BYTES;
	const maxIndexedTableRows = input.maxIndexedTableRows ?? DEFAULT_MAX_INDEXED_TABLE_ROWS;
	const watchDebounceMs = input.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS;
	const maxFileVersions = input.maxFileVersions ?? DEFAULT_MAX_FILE_VERSIONS$1;
	const versionAutoCoalesceMs = input.versionAutoCoalesceMs ?? DEFAULT_VERSION_AUTO_COALESCE_MS;
	if (!Number.isInteger(maxImageBytes) || maxImageBytes < 1024) throw new Error(`oh-my-knowledge: invalid maxImageBytes "${String(maxImageBytes)}"`);
	if (!Number.isInteger(maxSourceFileBytes) || maxSourceFileBytes < 1024) throw new Error(`oh-my-knowledge: invalid maxSourceFileBytes "${String(maxSourceFileBytes)}"`);
	if (!Number.isInteger(maxIndexedTableRows) || maxIndexedTableRows < 100) throw new Error(`oh-my-knowledge: invalid maxIndexedTableRows "${String(maxIndexedTableRows)}"`);
	if (!Number.isInteger(watchDebounceMs) || watchDebounceMs < 50) throw new Error(`oh-my-knowledge: invalid watchDebounceMs "${String(watchDebounceMs)}"`);
	if (!Number.isInteger(maxFileVersions) || maxFileVersions < 1 || maxFileVersions > 100) throw new Error(`oh-my-knowledge: invalid maxFileVersions "${String(maxFileVersions)}"`);
	if (!Number.isInteger(versionAutoCoalesceMs) || versionAutoCoalesceMs < 0) throw new Error(`oh-my-knowledge: invalid versionAutoCoalesceMs "${String(versionAutoCoalesceMs)}"`);
	return {
		defaultRoot,
		defaultAssetsDir,
		maxImageBytes,
		maxSourceFileBytes,
		maxIndexedTableRows,
		watchDebounceMs,
		visibleExtensions: input.visibleExtensions !== void 0 ? parseExtensionList(input.visibleExtensions) : [...DEFAULT_VISIBLE_EXTENSIONS],
		aiOrganizeExtensions: input.aiOrganizeExtensions !== void 0 ? parseExtensionList(input.aiOrganizeExtensions) : [...DEFAULT_AI_ORGANIZE_EXTENSIONS],
		aiEditExtensions: input.aiEditExtensions !== void 0 ? parseExtensionList(input.aiEditExtensions, { rejectBinary: true }) : [...DEFAULT_AI_EDIT_EXTENSIONS],
		versionsDir,
		maxFileVersions,
		versionAutoCoalesceMs
	};
}
// src/host/events-stream.ts
/** Pub/sub bus bridging Host knowledge-base mutations and filesystem watcher updates to SSE clients. */
var KnowledgeEventBus = class {
	listeners = /* @__PURE__ */ new Set();
	streamClosers = /* @__PURE__ */ new Set();
	closed = false;
	/**
	* Subscribe to live knowledge base events.
	* @param listener - callback invoked synchronously for each emitted event.
	* @returns idempotent unsubscribe function.
	*/
	subscribe(listener) {
		if (this.closed) return () => {};
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}
	/**
	* Publish an event to all subscribers while isolating subscriber failures.
	* @param event - event payload to broadcast.
	*/
	emit(event) {
		if (this.closed) return;
		for (const listener of [...this.listeners]) try {
			listener(event);
		} catch (_listenerError) {}
	}
	/** Stop delivering future events, close all active SSE streams, and clear heartbeat timers. */
	close() {
		this.closed = true;
		this.listeners.clear();
		for (const closeStream of [...this.streamClosers]) try {
			closeStream();
		} catch (_alreadyClosed) {}
		this.streamClosers.clear();
	}
	/**
	* Build a streaming Server-Sent Events Fetch response bound to the caller request's abort signal
	* and this bus's lifecycle.
	* @param request - incoming Fetch request carrying an optional abort signal.
	* @returns streaming `text/event-stream` Response.
	*/
	createSseResponse(request) {
		const encoder = new TextEncoder();
		let unsubscribe;
		let heartbeat;
		let closeStream;
		const cleanup = () => {
			if (heartbeat !== void 0) {
				clearInterval(heartbeat);
				heartbeat = void 0;
			}
			if (unsubscribe !== void 0) {
				unsubscribe();
				unsubscribe = void 0;
			}
			if (closeStream !== void 0) {
				this.streamClosers.delete(closeStream);
				closeStream = void 0;
			}
		};
		const stream = new ReadableStream({
			start: (controller) => {
				if (this.closed) {
					controller.close();
					return;
				}
				const safeEnqueue = (chunk) => {
					try {
						controller.enqueue(encoder.encode(chunk));
					} catch {
						cleanup();
					}
				};
				closeStream = () => {
					cleanup();
					try {
						controller.close();
					} catch (_alreadyClosed) {}
				};
				this.streamClosers.add(closeStream);
				safeEnqueue(": connected\n\n");
				unsubscribe = this.subscribe((event) => {
					safeEnqueue(`data: ${JSON.stringify(event)}\n\n`);
				});
				heartbeat = setInterval(() => {
					safeEnqueue(": ping\n\n");
				}, 25e3);
				request.signal.addEventListener("abort", () => {
					closeStream?.();
				}, { once: true });
			},
			cancel: () => {
				cleanup();
			}
		});
		return new Response(stream, {
			status: 200,
			headers: {
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-cache, no-transform",
				"Connection": "keep-alive",
				"X-Content-Type-Options": "nosniff"
			}
		});
	}
};
/**
* Parse and normalize user-entered knowledge base tags from a delimited string or string array.
* Accepts spaces, commas (ASCII/CJK), Chinese enumeration commas, semicolons, and newlines as delimiters,
* strips optional leading `#`, deduplicates case-insensitively, and enforces count/length bounds.
* @param input - raw tag string or array of tag strings.
* @returns normalized deduplicated tag list preserving first-seen casing.
*/
function parseKnowledgeBaseTags(input) {
	if (input === void 0) return [];
	const rawTokens = typeof input === "string" ? input.split(/[\s,;，；、]+/u) : input.flatMap((item) => item.split(/[\s,;，；、]+/u));
	const seen = /* @__PURE__ */ new Set();
	const tags = [];
	for (const raw of rawTokens) {
		const cleaned = raw.trim().replace(/^#+/, "").trim().slice(0, 32);
		if (cleaned === "") continue;
		const key = cleaned.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		tags.push(cleaned);
		if (tags.length >= 20) break;
	}
	return tags;
}
const WINDOWS_RESERVED_FOLDER_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
/**
* Sanitize and validate a user-entered folder name for a new managed knowledge base.
* Preserves CJK characters and single spaces while stripping path separators and control characters.
* Returns `null` when the input contains no valid directory characters so callers fail explicitly.
* @param raw - user-provided folder name.
* @returns sanitized non-empty folder name, or `null` when invalid.
*/
function normalizeManagedFolderName(raw) {
	const trimmed = raw.trim();
	if (trimmed === "") return null;
	const cleaned = trimmed.replace(/[<>:"/\\|?*\x00-\x1f]+/g, " ").replace(/\s+/g, " ").replace(/^[.\s-]+|[.\s-]+$/g, "").slice(0, 80).trim();
	if (cleaned === "") return null;
	if (WINDOWS_RESERVED_FOLDER_RE.test(cleaned)) return `${cleaned}-kb`;
	return cleaned;
}
// src/host/registry.ts
const recordSchema = z.object({
	id: z.string().min(1),
	name: z.string().min(1),
	description: z.string(),
	tags: z.array(z.string()).optional().default([]),
	rootPath: z.string().min(1),
	kind: z.enum(["managed", "mounted"]),
	assetsDir: z.string().min(1),
	createdAt: z.number(),
	updatedAt: z.number()
});
const registryFileSchema = z.object({
	version: z.literal(1),
	records: z.array(recordSchema)
});
/**
* Create an atomic JSON file store located outside any knowledge base folder.
* @param filePath - absolute path to the registry JSON file.
* @returns {@link RegistryStoreAdapter} instance.
*/
function createFileRegistryStore(filePath) {
	return {
		async load() {
			try {
				const raw = await readFile(filePath, "utf8");
				return registryFileSchema.parse(JSON.parse(raw)).records.map((r) => ({
					...r,
					id: r.id,
					tags: parseKnowledgeBaseTags(r.tags)
				}));
			} catch (error) {
				if ((typeof error === "object" && error !== null && "code" in error ? error.code : void 0) === "ENOENT") return [];
				throw error;
			}
		},
		async save(records) {
			await ensureDirectory(dirname(filePath));
			await atomicWriteFile(filePath, JSON.stringify({
				version: 1,
				records
			}, null, 2) + "\n");
		}
	};
}
function normalizeAssetsDir(raw, fallback) {
	const value = (raw ?? fallback).trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
	if (value === "" || value === "." || value.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) throw new KbError("kb/bad-request", `Invalid assetsDir: "${String(raw)}"`, { assetsDir: raw });
	return value;
}
/**
* Manages registered knowledge bases (managed and mounted) without writing plugin metadata inside KB directories.
*/
var KnowledgeBaseRegistry = class {
	config;
	store;
	getVisibleExtensions;
	records = /* @__PURE__ */ new Map();
	cachedSummaries = /* @__PURE__ */ new Map();
	loaded = false;
	writeQueue = Promise.resolve();
	constructor(config, store, getVisibleExtensions) {
		this.config = config;
		this.store = store;
		this.getVisibleExtensions = getVisibleExtensions;
	}
	async ensureLoaded() {
		if (this.loaded) return;
		const items = await this.store.load();
		if (this.loaded) return;
		this.records = new Map(items.map((item) => [item.id, item]));
		this.loaded = true;
	}
	/** Preload persisted records and refresh summary cache (used at plugin startup). */
	async preload() {
		await this.list();
	}
	/**
	* Synchronous snapshot of known knowledge base summaries for prompt assembly.
	* Returns the latest cached counts or basic record metadata when not yet scanned.
	*/
	listSync() {
		return [...this.records.values()].sort((a, b) => b.updatedAt - a.updatedAt).map((record) => this.cachedSummaries.get(record.id) ?? {
			...record,
			available: true,
			markdownCount: 0,
			sourceCount: 0
		});
	}
	enqueue(fn) {
		const next = this.writeQueue.then(fn, fn);
		this.writeQueue = next.then(() => void 0, () => void 0);
		return next;
	}
	async persist() {
		await this.store.save([...this.records.values()]);
	}
	/**
	* List all registered knowledge bases along with live directory availability and document counts.
	* @returns ordered list of knowledge base summaries.
	*/
	async list() {
		await this.ensureLoaded();
		const visibleExtensions = this.getVisibleExtensions !== void 0 ? await this.getVisibleExtensions() : void 0;
		const items = [...this.records.values()].sort((a, b) => b.updatedAt - a.updatedAt);
		const summaries = [];
		for (const record of items) try {
			if (!(await stat(record.rootPath)).isDirectory()) {
				summaries.push({
					...record,
					available: false,
					markdownCount: 0,
					sourceCount: 0
				});
				continue;
			}
			const counts = countTreeFiles(await listKnowledgeTree(record, visibleExtensions));
			summaries.push({
				...record,
				available: true,
				...counts
			});
		} catch (_unavailableDir) {
			summaries.push({
				...record,
				available: false,
				markdownCount: 0,
				sourceCount: 0
			});
		}
		this.cachedSummaries = new Map(summaries.map((item) => [item.id, item]));
		return summaries;
	}
	/** Check the scope before publishing a scan that may have outlived a mount or settings change. */
	matchesIndexScope(kb) {
		const current = this.records.get(kb.id);
		return current !== void 0 && current.rootPath === kb.rootPath && current.assetsDir === kb.assetsDir && current.name === kb.name;
	}
	/**
	* Look up a single registered knowledge base by ID.
	* @param kbId - knowledge base identifier.
	* @returns matching record.
	*/
	async get(kbId) {
		await this.ensureLoaded();
		const record = this.records.get(kbId);
		if (record === void 0) throw new KbError("kb/not-found", `Knowledge base not found: "${kbId}"`, { kbId });
		return record;
	}
	/**
	* Create a new managed knowledge base directory under `config.defaultRoot`.
	* Preserves valid directory names (including spaces and CJK) and binds `record.name` to the created folder name.
	* @param input - folder name, optional description, tags, assets directory, and welcome note flag.
	* @returns newly registered knowledge base record.
	*/
	async createManaged(input) {
		return this.enqueue(async () => {
			await this.ensureLoaded();
			const baseFolder = normalizeManagedFolderName(input.name);
			if (baseFolder === null) throw new KbError("kb/bad-request", `Invalid knowledge base folder name: "${input.name}"`, { name: input.name });
			const assetsDir = normalizeAssetsDir(input.assetsDir, this.config.defaultAssetsDir);
			await ensureDirectory(this.config.defaultRoot);
			let targetDir = join(this.config.defaultRoot, baseFolder);
			let suffix = 1;
			while (true) try {
				await stat(targetDir);
				targetDir = join(this.config.defaultRoot, `${baseFolder}-${suffix}`);
				suffix += 1;
			} catch {
				break;
			}
			await ensureDirectory(targetDir, this.config.defaultRoot);
			const realRoot = await realpath(targetDir);
			const folderName = basename(realRoot) || baseFolder;
			const now = Date.now();
			const id = `kb_${randomBytes(6).toString("hex")}`;
			const record = {
				id,
				name: folderName,
				description: (input.description ?? "").trim(),
				tags: parseKnowledgeBaseTags(input.tags),
				rootPath: realRoot,
				kind: "managed",
				assetsDir,
				createdAt: now,
				updatedAt: now
			};
			if (input.initReadme !== false) await createMarkdownDoc(record, "README.md", `# ${record.name}\n\n${record.description || ""}\n`);
			this.records.set(id, record);
			await this.persist();
			return record;
		});
	}
	/**
	* Mount an existing local directory as a portable knowledge base without writing metadata files into it.
	* Defaults `record.name` to the directory basename when `name` is omitted.
	* @param input - existing absolute directory path, optional name override, tags, and metadata.
	* @returns newly registered knowledge base record.
	*/
	async mountLocal(input) {
		return this.enqueue(async () => {
			await this.ensureLoaded();
			if (!isAbsolute(input.rootPath)) throw new KbError("kb/bad-request", `Mounted path must be absolute: "${input.rootPath}"`, { rootPath: input.rootPath });
			let realRoot;
			try {
				realRoot = await realpath(resolve(input.rootPath));
				if (!(await stat(realRoot)).isDirectory()) throw new KbError("kb/path-unavailable", `Path is not a directory: "${input.rootPath}"`, { rootPath: input.rootPath });
			} catch (error) {
				if (error instanceof KbError) throw error;
				throw new KbError("kb/path-unavailable", `Directory does not exist or is unreadable: "${input.rootPath}"`, { rootPath: input.rootPath }, { cause: error });
			}
			const sameRoot = (a, b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
			const duplicate = [...this.records.values()].find((item) => sameRoot(item.rootPath, realRoot));
			if (duplicate !== void 0) throw new KbError("kb/bad-request", `Directory is already registered as "${duplicate.name}"`, {
				kbId: duplicate.id,
				rootPath: realRoot
			});
			const assetsDir = normalizeAssetsDir(input.assetsDir, this.config.defaultAssetsDir);
			const folderName = basename(realRoot) || realRoot;
			const resolvedName = input.name !== void 0 && input.name.trim() !== "" ? input.name.trim() : folderName;
			const now = Date.now();
			const id = `kb_${randomBytes(6).toString("hex")}`;
			const record = {
				id,
				name: resolvedName,
				description: (input.description ?? "").trim(),
				tags: parseKnowledgeBaseTags(input.tags),
				rootPath: realRoot,
				kind: "mounted",
				assetsDir,
				createdAt: now,
				updatedAt: now
			};
			this.records.set(id, record);
			await this.persist();
			return record;
		});
	}
	/**
	* Update mutable metadata (name, description, tags, assetsDir, or relocated mounted rootPath).
	* @param kbId - target knowledge base ID.
	* @param patch - fields to update.
	* @returns updated record.
	*/
	async update(kbId, patch) {
		return this.enqueue(async () => {
			await this.ensureLoaded();
			const current = this.records.get(kbId);
			if (current === void 0) throw new KbError("kb/not-found", `Knowledge base not found: "${kbId}"`, { kbId });
			let nextRoot = current.rootPath;
			if (patch.rootPath !== void 0) {
				if (current.kind === "managed") throw new KbError("kb/bad-request", "Cannot relocate rootPath of a managed knowledge base", { kbId });
				if (!isAbsolute(patch.rootPath)) throw new KbError("kb/bad-request", `rootPath must be absolute: "${patch.rootPath}"`, { rootPath: patch.rootPath });
				try {
					nextRoot = await realpath(resolve(patch.rootPath));
					if (!(await stat(nextRoot)).isDirectory()) throw new KbError("kb/path-unavailable", `Path is not a directory: "${patch.rootPath}"`, { rootPath: patch.rootPath });
				} catch (error) {
					if (error instanceof KbError) throw error;
					throw new KbError("kb/path-unavailable", `Directory is unavailable: "${patch.rootPath}"`, { rootPath: patch.rootPath }, { cause: error });
				}
			}
			const nextName = patch.name !== void 0 ? patch.name.trim() : patch.rootPath !== void 0 && current.name === (basename(current.rootPath) || current.rootPath) ? basename(nextRoot) || nextRoot : current.name;
			const updated = {
				...current,
				name: nextName,
				description: patch.description !== void 0 ? patch.description.trim() : current.description,
				tags: patch.tags !== void 0 ? parseKnowledgeBaseTags(patch.tags) : current.tags,
				rootPath: nextRoot,
				assetsDir: patch.assetsDir !== void 0 ? normalizeAssetsDir(patch.assetsDir, current.assetsDir) : current.assetsDir,
				updatedAt: Date.now()
			};
			const next = new Map(this.records).set(updated.id, updated);
			await this.store.save([...next.values()]);
			this.records = next;
			this.cachedSummaries.delete(updated.id);
			return updated;
		});
	}
	/**
	* Unregister a knowledge base. Mounted folders are NEVER deleted from disk;
	* managed folders are deleted only when `deleteFiles: true` is explicitly passed.
	* @param kbId - knowledge base ID.
	* @param options - explicit deletion flag for managed knowledge bases.
	* @returns removed record and whether disk files were removed.
	*/
	async remove(kbId, options = {}) {
		return this.enqueue(async () => {
			await this.ensureLoaded();
			const record = this.records.get(kbId);
			if (record === void 0) throw new KbError("kb/not-found", `Knowledge base not found: "${kbId}"`, { kbId });
			this.records.delete(record.id);
			await this.persist();
			let deletedFiles = false;
			if (record.kind === "managed" && options.deleteFiles === true) try {
				if ((await lstat(record.rootPath)).isSymbolicLink()) throw new KbError("kb/path-outside-root", "Refusing to recursively delete a symlinked managed directory", { kbId });
				const realManagedRoot = await realpath(this.config.defaultRoot);
				const realTarget = await realpath(record.rootPath);
				if (realTarget === realManagedRoot || !isWithinRoot(realManagedRoot, realTarget)) throw new KbError("kb/path-outside-root", "Refusing to delete a directory outside defaultRoot", { kbId });
				await rm(realTarget, {
					recursive: true,
					force: true
				});
				deletedFiles = true;
			} catch (error) {
				if ((typeof error === "object" && error !== null && "code" in error ? error.code : void 0) !== "ENOENT") throw error;
			}
			return {
				record,
				deletedFiles
			};
		});
	}
};
// src/host/assets.ts
/**
* Sniff the canonical file extension of a supported image from its leading magic bytes.
* Prevents browser clipboards that label copied JPEG/WebP/GIF images as `image.png` from failing validation.
* @param bytes - raw uploaded image bytes.
* @returns canonical extension (`.png`, `.jpg`, `.gif`, `.webp`, `.avif`, `.svg`) or `undefined`.
*/
function sniffImageExtension(bytes) {
	if (bytes.length === 0) return void 0;
	if (bytes.length >= 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71 && bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10) return ".png";
	if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return ".jpg";
	if (bytes.length >= 6 && bytes[0] === 71 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 56 && (bytes[4] === 55 || bytes[4] === 57) && bytes[5] === 97) return ".gif";
	if (bytes.length >= 12 && bytes[0] === 82 && bytes[1] === 73 && bytes[2] === 70 && bytes[3] === 70 && bytes[8] === 87 && bytes[9] === 69 && bytes[10] === 66 && bytes[11] === 80) return ".webp";
	if (bytes.length >= 12 && bytes[4] === 102 && bytes[5] === 116 && bytes[6] === 121 && bytes[7] === 112) {
		const brand = Buffer.from(bytes.subarray(8, 12)).toString("ascii");
		if (brand === "avif" || brand === "avis" || brand === "mif1") return ".avif";
	}
	const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 1024))).toString("utf8").replace(/^\uFEFF/, "").trimStart();
	if (!/<html[\s>]/i.test(head) && (head.startsWith("<svg") || (head.startsWith("<?xml") || head.startsWith("<!DOCTYPE svg") || head.startsWith("<!--")) && head.includes("<svg"))) return ".svg";
}
/**
* Inspect leading magic bytes to verify an uploaded image matches its declared format.
* @param bytes - raw uploaded file bytes.
* @param ext - lowercased extension with leading dot.
* @returns true when bytes match the allowed image format.
*/
function verifyImageMagicBytes(bytes, ext) {
	const sniffed = sniffImageExtension(bytes);
	if (sniffed === void 0) return false;
	if (ext === ".jpeg") return sniffed === ".jpg";
	return sniffed === ext;
}
function extensionFromMime(mimeType) {
	switch ((mimeType ?? "").split(";")[0]?.trim().toLowerCase()) {
		case "image/png": return ".png";
		case "image/jpeg": return ".jpg";
		case "image/gif": return ".gif";
		case "image/webp": return ".webp";
		case "image/avif": return ".avif";
		case "image/svg+xml": return ".svg";
		default: return "";
	}
}
/**
* Build the authenticated Fetch URL for displaying an image relative to a Markdown document.
* @param kbId - knowledge base id.
* @param docPath - relative path of the owning `.md` document.
* @param src - relative image path written inside the Markdown file.
* @param cacheTag - optional cache-busting revision string.
* @returns document-relative `/api/oh-my-knowledge/asset?...` URL.
*/
function buildAssetUrl(kbId, docPath, src, cacheTag) {
	const params = new URLSearchParams({
		kbId,
		docPath,
		src
	});
	if (cacheTag !== void 0) params.set("v", cacheTag);
	return `${KB_FETCH_ROUTES.asset}?${params.toString()}`;
}
/**
* Persist an uploaded Markdown image into `<kb.rootPath>/<kb.assetsDir>/` and return its portable relative path.
* @param kb - target knowledge base.
* @param config - resolved plugin configuration (enforces `maxImageBytes`).
* @param input - owning document path, original filename, MIME type, and raw bytes.
* @returns upload metadata including portable relative path and Markdown snippet.
*/
async function saveMarkdownImage(kb, config, input) {
	if (input.bytes.byteLength === 0) throw new KbError("asset/unsupported-type", "Uploaded image is empty");
	if (input.bytes.byteLength > config.maxImageBytes) throw new KbError("asset/too-large", `Image exceeds limit of ${config.maxImageBytes} bytes`, {
		size: input.bytes.byteLength,
		maxBytes: config.maxImageBytes
	});
	const declaredExt = lowerExtension(input.filename) || extensionFromMime(input.mimeType);
	const ext = sniffImageExtension(input.bytes) ?? declaredExt;
	const mimeType = imageMimeTypeForPath(`file${ext}`);
	if (mimeType === void 0 || !verifyImageMagicBytes(input.bytes, ext)) throw new KbError("asset/unsupported-type", `Unsupported or corrupted image format "${ext || input.mimeType || "unknown"}"`, {
		filename: input.filename,
		mimeType: input.mimeType
	});
	const docPath = normalizeRelativePath(input.docPath);
	const realRoot = await realpath(kb.rootPath).catch((error) => {
		throw new KbError("kb/path-unavailable", `Knowledge base directory is unavailable: "${kb.rootPath}"`, { kbId: kb.id }, { cause: error });
	});
	const digest = createHash("sha256").update(input.bytes).digest("hex").slice(0, 12);
	const dateTag = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10).replaceAll("-", "");
	const safeStem = sanitizeSegment(declaredExt !== "" && input.filename.toLowerCase().endsWith(declaredExt) ? input.filename.slice(0, Math.max(0, input.filename.length - declaredExt.length)) : input.filename, "image").slice(0, 40);
	const storedName = `${dateTag}-${digest}-${safeStem}${ext}`;
	const resolvedAssetsDir = await resolveKbPath(kb, kb.assetsDir.replace(/^\/+|\/+$/g, ""));
	const assetRelPath = `${resolvedAssetsDir.relPath}/${storedName}`;
	const absAssetPath = resolve(resolvedAssetsDir.absPath, storedName);
	if (!isWithinRoot(realRoot, absAssetPath)) throw new KbError("kb/path-outside-root", "Computed asset path escapes knowledge base root");
	await ensureDirectory(dirname(absAssetPath), realRoot);
	if (!isWithinRoot(realRoot, await realpath(dirname(absAssetPath)))) throw new KbError("kb/path-outside-root", "Assets directory symlink escapes knowledge base root");
	try {
		await stat(absAssetPath);
	} catch (_missingAsset) {
		await atomicWriteFile(absAssetPath, input.bytes, { existingBaseAbs: realRoot });
	}
	const relativePath = relativeAssetReference(docPath, assetRelPath);
	const alt = safeStem === "image" || safeStem === "blob" ? "" : safeStem;
	return {
		kbId: kb.id,
		relativePath,
		markdown: `![${alt}](${relativePath})`,
		assetUrl: buildAssetUrl(kb.id, docPath, relativePath, digest),
		size: input.bytes.byteLength,
		mimeType
	};
}
/**
* Serve an image referenced by a Markdown document inside a knowledge base.
* Supports arbitrary relative paths inside `kb.rootPath` (for mounted existing repositories)
* while enforcing strict `realpath` confinement and image-only whitelist.
* @param kb - target knowledge base.
* @param docPath - relative path of the Markdown file referencing the image.
* @param rawSrc - relative path from the Markdown image destination.
* @param request - incoming Fetch request (for `HEAD` and `If-None-Match`).
* @returns Fetch Response carrying image bytes or `304 Not Modified`.
*/
async function serveMarkdownAsset(kb, docPath, rawSrc, request) {
	if (rawSrc.includes("\0")) throw new KbError("kb/path-outside-root", "Invalid asset path");
	let cleanSrc;
	try {
		cleanSrc = decodeURIComponent(rawSrc.split(/[?#]/, 1)[0] ?? "").replaceAll("\\", "/");
	} catch (error) {
		throw new KbError("kb/bad-request", `Malformed asset path encoding: "${rawSrc}"`, { src: rawSrc }, { cause: error });
	}
	if (cleanSrc === "" || cleanSrc.startsWith("/") || /^[A-Za-z]:/.test(cleanSrc)) throw new KbError("kb/path-outside-root", `Only relative asset paths are allowed: "${rawSrc}"`);
	const mimeType = imageMimeTypeForPath(cleanSrc);
	if (mimeType === void 0) throw new KbError("asset/unsupported-type", `Unsupported image asset: "${cleanSrc}"`);
	const realRoot = await realpath(kb.rootPath).catch((error) => {
		throw new KbError("kb/path-unavailable", `Knowledge base directory is unavailable: "${kb.rootPath}"`, { kbId: kb.id }, { cause: error });
	});
	const normalizedDoc = normalizeRelativePath(docPath, { allowEmpty: true });
	const docDir = normalizedDoc === "" ? "" : posix.dirname(normalizedDoc);
	const joinedRel = posix.normalize(docDir === "" || docDir === "." ? cleanSrc : `${docDir}/${cleanSrc}`);
	if (joinedRel.startsWith("..") || joinedRel.startsWith("/")) throw new KbError("kb/path-outside-root", `Asset escapes knowledge base root: "${rawSrc}"`);
	const candidate = resolve(realRoot, ...joinedRel.split("/"));
	if (!isWithinRoot(realRoot, candidate)) throw new KbError("kb/path-outside-root", `Asset escapes knowledge base root: "${rawSrc}"`);
	let realTarget;
	try {
		realTarget = await realpath(candidate);
	} catch (error) {
		throw new KbError("asset/not-found", `Image asset not found: "${cleanSrc}"`, { src: cleanSrc }, { cause: error });
	}
	if (!isWithinRoot(realRoot, realTarget)) throw new KbError("kb/path-outside-root", `Asset symlink escapes knowledge base root: "${rawSrc}"`);
	const info = await stat(realTarget);
	if (!info.isFile()) throw new KbError("asset/not-found", `Asset path is not a file: "${cleanSrc}"`);
	const etag = `"${Math.trunc(info.mtimeMs).toString(36)}-${info.size.toString(36)}"`;
	const headers = new Headers({
		"Content-Type": mimeType,
		"Content-Length": String(info.size),
		"ETag": etag,
		"Cache-Control": "private, no-cache",
		"Content-Security-Policy": "sandbox",
		"X-Content-Type-Options": "nosniff"
	});
	if (request.headers.get("if-none-match") === etag) return new Response(null, {
		status: 304,
		headers
	});
	if (request.method === "HEAD") return new Response(null, {
		status: 200,
		headers
	});
	const bytes = await readFile(realTarget);
	return new Response(bytes, {
		status: 200,
		headers
	});
}
// src/host/sources.ts
/**
* Validate uploaded reference-document bytes against their expected container signature.
* @param bytes - uploaded bytes.
* @param ext - lowercased extension with leading dot.
* @returns true when bytes match the allowed reference format.
*/
function verifySourceMagicBytes(bytes, ext) {
	if (bytes.length === 0) return false;
	switch (ext) {
		case ".pdf": return bytes.length >= 5 && bytes[0] === 37 && bytes[1] === 80 && bytes[2] === 68 && bytes[3] === 70 && bytes[4] === 45;
		case ".docx":
		case ".xlsx":
		case ".pptx": return bytes.length >= 4 && bytes[0] === 80 && bytes[1] === 75 && (bytes[2] === 3 && bytes[3] === 4 || bytes[2] === 5 && bytes[3] === 6);
		case ".doc":
		case ".xls":
		case ".ppt": return bytes.length >= 8 && bytes[0] === 208 && bytes[1] === 207 && bytes[2] === 17 && bytes[3] === 224 && bytes[4] === 161 && bytes[5] === 177 && bytes[6] === 26 && bytes[7] === 225;
		case ".csv":
		case ".tsv": {
			const isUtf16Le = bytes.length >= 2 && bytes[0] === 255 && bytes[1] === 254;
			const isUtf16Be = bytes.length >= 2 && bytes[0] === 254 && bytes[1] === 255;
			if (isUtf16Le || isUtf16Be) return true;
			const limit = Math.min(bytes.length, 4096);
			for (let i = 0; i < limit; i += 1) if (bytes[i] === 0) return false;
			return true;
		}
		default: return false;
	}
}
async function readPriorFileBytesForOverwrite(absPath, maxBytes) {
	let existingInfo;
	try {
		existingInfo = await stat(absPath);
	} catch (error) {
		if (error.code === "ENOENT") return void 0;
		throw error;
	}
	if (!existingInfo.isFile() || existingInfo.size > maxBytes) return void 0;
	return await readFile(absPath);
}
/**
* Save an uploaded reference document (PDF, Word, Excel, CSV/TSV, PPT) as a pure file inside the KB directory.
* @param kb - target knowledge base.
* @param config - resolved plugin configuration (enforces `maxSourceFileBytes`).
* @param input - target directory, original filename, raw bytes, and overwrite option.
* @returns persisted file metadata.
*/
async function saveSourceFile(kb, config, input) {
	if (input.bytes.byteLength === 0) throw new KbError("source/unsupported-type", "Uploaded reference file is empty");
	if (input.bytes.byteLength > config.maxSourceFileBytes) throw new KbError("source/too-large", `File exceeds limit of ${config.maxSourceFileBytes} bytes`, {
		size: input.bytes.byteLength,
		maxBytes: config.maxSourceFileBytes
	});
	const ext = lowerExtension(input.filename);
	const fileKind = classifySourceKind(input.filename);
	if (fileKind === void 0 || !verifySourceMagicBytes(input.bytes, ext)) throw new KbError("source/unsupported-type", `Unsupported or invalid reference file "${input.filename}"`, { filename: input.filename });
	const dir = await resolveKbPath(kb, input.dirPath ?? "", { allowEmpty: true });
	if (dir.relPath !== "" && isInsideAssetsDir(dir.relPath, kb.assetsDir)) throw new KbError("kb/path-outside-root", `Cannot upload reference files into reserved assets directory "${kb.assetsDir}"`);
	const safeStem = sanitizeSegment(input.filename.slice(0, Math.max(0, input.filename.length - ext.length)), "document");
	for (let counter = 0;; counter++) {
		const filename = counter === 0 ? safeStem + ext : `${safeStem} (${counter})${ext}`;
		const target = await resolveKbPath(kb, posix.join(dir.relPath, filename));
		if (isInsideAssetsDir(target.canonicalRelPath, kb.assetsDir)) throw new KbError("kb/path-outside-root", "Cannot upload into the reserved assets directory");
		if (input.overwrite !== true) try {
			await lstat(target.absPath);
			continue;
		} catch (error) {
			const code = error.code;
			if (code === "ENOTDIR") throw new KbError("doc/already-exists", `Parent path is an existing file, not a directory: "${target.relPath}"`, {
				kbId: kb.id,
				path: target.relPath,
				conflict: "parent-not-directory"
			}, { cause: error });
			if (code !== "ENOENT") throw error;
		}
		try {
			let info;
			if (input.overwrite === true) {
				if (input.beforeOverwrite !== void 0) {
					let existingBytes;
					try {
						existingBytes = await readPriorFileBytesForOverwrite(target.absPath, config.maxSourceFileBytes);
					} catch (_unreadablePriorTarget) {}
					if (existingBytes !== void 0) await input.beforeOverwrite(target.relPath, existingBytes);
				}
				info = await withFileLock(target.absPath, () => atomicWriteFile(target.absPath, input.bytes, { existingBaseAbs: target.realRoot }));
			} else info = await createExclusive(target.absPath, input.bytes, { existingBaseAbs: target.realRoot });
			return {
				kbId: kb.id,
				path: target.relPath,
				fileKind,
				size: info.size,
				mtimeMs: info.mtimeMs
			};
		} catch (error) {
			const isTargetOccupied = error instanceof KbError && error.code === "doc/already-exists" && error.details.conflict === "target";
			if (input.overwrite === true || !isTargetOccupied) {
				if (error instanceof KbError && error.code === "doc/already-exists") throw new KbError("doc/already-exists", `Parent path is an existing file, not a directory: "${target.relPath}"`, {
					kbId: kb.id,
					path: target.relPath,
					conflict: error.details.conflict
				}, { cause: error });
				throw error;
			}
		}
	}
}
/**
* Serve an original reference document or visible custom file from a knowledge base for preview or download.
* Built-in reference documents remain servable unconditionally; other files (such as images, plain text,
* or binary downloads) require matching `options.allowedExtensions`.
* @param kb - target knowledge base.
* @param rawPath - relative path inside the knowledge base.
* @param request - incoming Fetch request.
* @param options - download disposition and optional visible-extension allowlist.
* @returns Fetch Response carrying the original file bytes.
*/
async function serveSourceFile(kb, rawPath, request, options = {}) {
	const target = await resolveKbPath(kb, rawPath, { mustExist: true });
	if (isInsideAssetsDir(target.relPath, kb.assetsDir) || isInsideAssetsDir(target.canonicalRelPath, kb.assetsDir) || isExcludedKbPath(target.relPath) || isExcludedKbPath(target.canonicalRelPath)) throw new KbError("kb/path-outside-root", `Cannot serve hidden, ignored, or assets file: "${target.relPath}"`, { path: target.relPath });
	let mimeType = sourceMimeTypeForPath(target.canonicalRelPath);
	if (mimeType === void 0) {
		const allowed = options.allowedExtensions;
		if (!(allowed !== void 0 && matchesExtensionAllowlist(target.relPath, allowed) && matchesExtensionAllowlist(target.canonicalRelPath, allowed))) throw new KbError("source/unsupported-type", `File is not a supported reference document: "${target.relPath}"`);
		const imageMime = imageMimeTypeForPath(target.canonicalRelPath);
		if (imageMime !== void 0) mimeType = imageMime;
		else if (classifyAnyFileKind(target.canonicalRelPath) === "text" || classifyAnyFileKind(target.canonicalRelPath) === "markdown") mimeType = "text/plain; charset=utf-8";
		else mimeType = "application/octet-stream";
	}
	const info = await stat(target.absPath);
	if (!info.isFile()) throw new KbError("doc/not-found", `Reference file not found: "${target.relPath}"`);
	const etag = `"${Math.trunc(info.mtimeMs).toString(36)}-${info.size.toString(36)}"`;
	const filename = posix.basename(target.relPath);
	const headers = new Headers({
		"Content-Type": mimeType,
		"Content-Length": String(info.size),
		"ETag": etag,
		"Cache-Control": "private, no-cache",
		"X-Content-Type-Options": "nosniff"
	});
	if (mimeType === "image/svg+xml" && options.download !== true) headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
	if (options.download === true) headers.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
	if (request.headers.get("if-none-match") === etag) return new Response(null, {
		status: 304,
		headers
	});
	if (request.method === "HEAD") return new Response(null, {
		status: 200,
		headers
	});
	const bytes = await readFile(target.absPath);
	return new Response(bytes, {
		status: 200,
		headers
	});
}
// src/host/rpc.ts
async function readTargetBytesBeforeRevert(kb, relPath) {
	const target = await resolveKbPath(kb, relPath, { mustExist: true });
	return await readFile(target.absPath);
}
function errorToJsonResponse(error) {
	if (error instanceof KbError) return Response.json({
		ok: false,
		error: {
			code: error.code,
			message: error.message,
			details: error.details
		}
	}, { status: httpStatusForKbError(error.code) });
	const message = error instanceof Error ? error.message : "Unexpected server error";
	return Response.json({
		ok: false,
		error: {
			code: "kb/bad-request",
			message,
			details: {}
		}
	}, { status: 500 });
}
async function readUploadPayload(request, fallbackName) {
	const contentType = request.headers.get("content-type") ?? "";
	if (contentType.toLowerCase().includes("multipart/form-data")) {
		const file = (await request.formData()).get("file");
		if (file === null || typeof file === "string") throw new KbError("kb/bad-request", "Missing multipart \"file\" field");
		const bytes = new Uint8Array(await file.arrayBuffer());
		return {
			filename: file.name || fallbackName,
			mimeType: file.type || void 0,
			bytes
		};
	}
	const filename = new URL(request.url).searchParams.get("filename") ?? request.headers.get("x-filename") ?? fallbackName;
	const bytes = new Uint8Array(await request.arrayBuffer());
	return {
		filename,
		mimeType: contentType || void 0,
		bytes
	};
}
/**
* Register the authenticated Fetch routes (including `/api/oh-my-knowledge/rpc`) on `ctx.connection`.
* Falls back to `connection.rpc.handle('/oh-my-knowledge')` only when a minimal harness omits `connection.fetch`.
* @param ctx - Cordis Host context.
* @param deps - core Host services.
*/
function registerHostTransport(ctx, deps) {
	const { config, registry, events, watcher } = deps;
	const syncWatchers = async () => {
		const list = await registry.list();
		watcher.sync(list);
		deps.onRegistryChanged?.();
	};
	const syncSecondaryState = async (operation, details, task) => {
		try {
			await task();
		} catch (error) {
			ctx.logger?.warn?.(`Could not sync secondary plugin state after ${operation}`, {
				...details,
				error
			});
		}
	};
	const buildSettingsSnapshot = (current) => {
		const defaults = deps.settings.getDefaults();
		return {
			visibleExtensions: [...current.visibleExtensions],
			aiOrganizeExtensions: [...current.aiOrganizeExtensions],
			aiEditExtensions: [...current.aiEditExtensions],
			versionsDir: current.versionsDir,
			maxFileVersions: current.maxFileVersions,
			defaults: {
				visibleExtensions: [...defaults.visibleExtensions],
				aiOrganizeExtensions: [...defaults.aiOrganizeExtensions],
				aiEditExtensions: [...defaults.aiEditExtensions],
				versionsDir: defaults.versionsDir,
				maxFileVersions: defaults.maxFileVersions
			}
		};
	};
	const refreshAfterVisibleExtensionsChange = async () => {
		deps.searchIndex.invalidateAll();
		const summaries = await registry.list();
		for (const summary of summaries) {
			events.emit({
				type: "kb/changed",
				reason: "updated",
				kbId: summary.id
			});
			events.emit({
				type: "tree/changed",
				kbId: summary.id
			});
		}
	};
	const verifyEditableCustomTextPath = async (kb, rawPath, options = { mustExist: true }) => {
		const { visibleExtensions } = await deps.settings.load();
		const resolved = await resolveKbPath(kb, rawPath, { mustExist: options.mustExist });
		if (isInsideAssetsDir(resolved.relPath, kb.assetsDir) || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir) || isExcludedKbPath(resolved.relPath) || isExcludedKbPath(resolved.canonicalRelPath)) throw new KbError("kb/path-outside-root", `Cannot access hidden, ignored, or assets path: "${resolved.relPath}"`, { path: resolved.relPath });
		if (!(matchesExtensionAllowlist(resolved.relPath, visibleExtensions) && matchesExtensionAllowlist(resolved.canonicalRelPath, visibleExtensions) && classifyAnyFileKind(resolved.canonicalRelPath) === "text")) throw new KbError("doc/invalid-extension", `Only .md and visible plain-text files can be opened in the text editor: "${resolved.relPath}"`, { path: resolved.relPath });
	};
	const dispatchRpc = async (method, payload, signal, peer) => {
		if (peer.principal.kind !== "owner") return {
			ok: false,
			error: {
				code: "kb/forbidden",
				message: "Knowledge Base requests require owner access.",
				details: {}
			}
		};
		signal.throwIfAborted();
		try {
			switch (method) {
				case KB_RPC_METHODS.ping: return {
					ok: true,
					value: {
						plugin: "oh-my-knowledge",
						version: deps.pluginVersion,
						defaultRoot: config.defaultRoot,
						defaultAssetsDir: config.defaultAssetsDir,
						maxImageBytes: config.maxImageBytes,
						maxSourceFileBytes: config.maxSourceFileBytes,
						maxIndexedTableRows: config.maxIndexedTableRows,
						readyAt: deps.readyAt
					}
				};
				case KB_RPC_METHODS.kbList: {
					const items = await registry.list();
					watcher.sync(items);
					return {
						ok: true,
						value: items
					};
				}
				case KB_RPC_METHODS.kbCreate: {
					const req = kbCreateRequestSchema.parse(payload);
					const created = await registry.createManaged(req);
					await syncWatchers();
					events.emit({
						type: "kb/changed",
						reason: "created",
						kbId: created.id
					});
					return {
						ok: true,
						value: created
					};
				}
				case KB_RPC_METHODS.kbMount: {
					const req = kbMountRequestSchema.parse(payload);
					const mounted = await registry.mountLocal(req);
					await syncWatchers();
					events.emit({
						type: "kb/changed",
						reason: "mounted",
						kbId: mounted.id
					});
					return {
						ok: true,
						value: mounted
					};
				}
				case KB_RPC_METHODS.kbUpdate: {
					const req = kbUpdateRequestSchema.parse(payload);
					const previous = await registry.get(req.kbId);
					const updated = await registry.update(req.kbId, req);
					if (!registry.matchesIndexScope(previous)) await deps.searchIndex.removeKnowledgeBase(updated.id);
					await syncWatchers();
					events.emit({
						type: "kb/changed",
						reason: "updated",
						kbId: updated.id
					});
					return {
						ok: true,
						value: updated
					};
				}
				case KB_RPC_METHODS.kbRemove: {
					const req = kbRemoveRequestSchema.parse(payload);
					const removed = await registry.remove(req.kbId, { deleteFiles: req.deleteFiles });
					await deps.searchIndex.removeKnowledgeBase(removed.record.id);
					await deps.kbSessions.disposeForKnowledgeBase(removed.record.id);
					if (deps.versions !== void 0) await syncSecondaryState("kb.remove (versions)", { kbId: removed.record.id }, () => deps.versions.removeKnowledgeBase(removed.record.id));
					await syncWatchers();
					events.emit({
						type: "kb/changed",
						reason: "removed",
						kbId: removed.record.id
					});
					return {
						ok: true,
						value: removed
					};
				}
				case KB_RPC_METHODS.docTree: {
					const req = docTreeRequestSchema.parse(payload);
					const kb = await registry.get(req.kbId);
					const { visibleExtensions } = await deps.settings.load();
					return {
						ok: true,
						value: await listKnowledgeTree(kb, visibleExtensions)
					};
				}
				case KB_RPC_METHODS.docRead: {
					const req = docReadRequestSchema.parse(payload);
					const kb = await registry.get(req.kbId);
					if (isMarkdownPath(req.path)) return {
						ok: true,
						value: await readMarkdownDoc(kb, req.path)
					};
					await verifyEditableCustomTextPath(kb, req.path);
					return {
						ok: true,
						value: await readTextDoc(kb, req.path, { allowAnyText: true })
					};
				}
				case KB_RPC_METHODS.docSave: {
					const req = docSaveRequestSchema.parse(payload);
					const kb = await registry.get(req.kbId);
					const isMarkdown = isMarkdownPath(req.path);
					if (!isMarkdown) await verifyEditableCustomTextPath(kb, req.path);
					let previousContent = null;
					if (deps.versions !== void 0) try {
						previousContent = isMarkdown ? (await readMarkdownDoc(kb, req.path)).content : (await readTextDoc(kb, req.path, { allowAnyText: true })).content;
					} catch (_unreadablePriorDoc) {}
					watcher.markInternalWrite(kb.id, req.path);
					const saved = isMarkdown ? await saveMarkdownDoc(kb, req.path, req.content, req.expectedVersion) : await saveTextDoc(kb, req.path, req.content, req.expectedVersion, { allowAnyText: true });
					if (deps.versions !== void 0) {
						const versionsStore = deps.versions;
						const saveOrigin = req.saveOrigin ?? "manual";
						await syncSecondaryState("doc.save (versions)", {
							kbId: kb.id,
							path: saved.path,
							saveOrigin
						}, async () => {
							if (previousContent !== null && previousContent !== saved.content) await versionsStore.captureSnapshot({
								kbId: kb.id,
								path: saved.path,
								bytes: Buffer.from(previousContent, "utf8"),
								source: "auto-save"
							});
							if (saveOrigin === "manual") await versionsStore.captureSnapshot({
								kbId: kb.id,
								path: saved.path,
								bytes: Buffer.from(saved.content, "utf8"),
								source: "manual-save"
							});
						});
					}
					events.emit({
						type: "doc/changed",
						kbId: kb.id,
						path: saved.path,
						origin: "self",
						version: saved.version
					});
					deps.onDocumentChanged?.(kb.id, saved.path);
					return {
						ok: true,
						value: saved
					};
				}
				case KB_RPC_METHODS.docCreate: {
					const req = docCreateRequestSchema.parse(payload);
					const kb = await registry.get(req.kbId);
					const isMarkdown = isMarkdownPath(req.path);
					if (!isMarkdown) await verifyEditableCustomTextPath(kb, req.path, { mustExist: false });
					watcher.markInternalWrite(kb.id, req.path);
					const created = isMarkdown ? await createMarkdownDoc(kb, req.path, req.content ?? "") : await createTextDoc(kb, req.path, req.content ?? "", { allowAnyText: true });
					events.emit({
						type: "tree/changed",
						kbId: kb.id,
						path: created.path
					});
					deps.onDocumentChanged?.(kb.id, created.path);
					return {
						ok: true,
						value: created
					};
				}
				case KB_RPC_METHODS.docMkdir: {
					const req = docMkdirRequestSchema.parse(payload);
					const kb = await registry.get(req.kbId);
					const folderPath = await createFolder(kb, req.path);
					events.emit({
						type: "tree/changed",
						kbId: kb.id,
						path: folderPath
					});
					return {
						ok: true,
						value: { path: folderPath }
					};
				}
				case KB_RPC_METHODS.docMove: {
					const req = docMoveRequestSchema.parse(payload);
					const kb = await registry.get(req.kbId);
					const { visibleExtensions } = await deps.settings.load();
					watcher.markInternalWrite(kb.id, req.fromPath);
					watcher.markInternalWrite(kb.id, req.toPath);
					const moved = await moveEntry(kb, req.fromPath, req.toPath, {
						allowSource: true,
						allowedExtensions: visibleExtensions
					});
					await syncSecondaryState("doc.move (sessions)", {
						kbId: kb.id,
						fromPath: moved.fromPath,
						toPath: moved.toPath
					}, () => deps.kbSessions.renamePath(kb.id, moved.fromPath, moved.toPath));
					if (deps.versions !== void 0) await syncSecondaryState("doc.move (versions)", {
						kbId: kb.id,
						fromPath: moved.fromPath,
						toPath: moved.toPath
					}, () => deps.versions.renamePath(kb.id, moved.fromPath, moved.toPath));
					events.emit({
						type: "tree/changed",
						kbId: kb.id,
						path: moved.toPath
					});
					deps.onDocumentChanged?.(kb.id);
					return {
						ok: true,
						value: moved
					};
				}
				case KB_RPC_METHODS.docDelete: {
					const req = docDeleteRequestSchema.parse(payload);
					const kb = await registry.get(req.kbId);
					const { visibleExtensions } = await deps.settings.load();
					watcher.markInternalWrite(kb.id, req.path);
					const deleted = await deleteEntry(kb, req.path, {
						allowSource: true,
						recursive: req.recursive,
						allowedExtensions: visibleExtensions
					});
					await syncSecondaryState("doc.delete (sessions)", {
						kbId: kb.id,
						path: deleted.path
					}, () => deps.kbSessions.deletePath(kb.id, deleted.path));
					if (deps.versions !== void 0) await syncSecondaryState("doc.delete (versions)", {
						kbId: kb.id,
						path: deleted.path
					}, () => deps.versions.deletePath(kb.id, deleted.path));
					events.emit({
						type: "tree/changed",
						kbId: kb.id,
						path: deleted.path
					});
					deps.onDocumentChanged?.(kb.id);
					return {
						ok: true,
						value: deleted
					};
				}
				case KB_RPC_METHODS.sourceExtracted: {
					const req = sourceExtractedRequestSchema.parse(payload);
					const kb = await registry.get(req.kbId);
					return {
						ok: true,
						value: await deps.extractor.extract(kb, req.path, signal)
					};
				}
				case KB_RPC_METHODS.sourceTablePage: {
					const req = sourceTablePageRequestSchema.parse(payload);
					const kb = await registry.get(req.kbId);
					return {
						ok: true,
						value: await deps.extractor.readTablePage(kb, req.path, {
							sheet: req.sheet,
							rowOffset: req.rowOffset,
							pageSize: req.pageSize
						})
					};
				}
				case KB_RPC_METHODS.searchQuery: {
					const req = searchQueryRequestSchema.parse(payload);
					return {
						ok: true,
						value: await deps.searchIndex.search({
							query: req.query,
							kbIds: req.kbIds,
							fileKinds: req.fileKinds,
							limit: req.limit
						}, signal)
					};
				}
				case KB_RPC_METHODS.searchReindex: {
					const req = searchReindexRequestSchema.parse(payload);
					if (req.kbId !== void 0 && req.path !== void 0) {
						const kb = await registry.get(req.kbId);
						await deps.searchIndex.syncFile(kb, req.path, req.force ?? false);
					} else if (req.kbId !== void 0) {
						const all = await registry.list();
						watcher.sync(all);
						const summary = all.find((item) => item.id === req.kbId);
						if (summary === void 0) {
							await registry.get(req.kbId);
							return {
								ok: true,
								value: { ok: true }
							};
						}
						if (summary.available) await deps.searchIndex.syncKnowledgeBase(summary, req.force ?? true);
						else await deps.searchIndex.removeKnowledgeBase(summary.id);
					} else {
						const all = await registry.list();
						watcher.sync(all);
						const force = req.force ?? true;
						for (const kb of all) if (kb.available) await deps.searchIndex.syncKnowledgeBase(kb, force);
						else await deps.searchIndex.removeKnowledgeBase(kb.id);
					}
					return {
						ok: true,
						value: { ok: true }
					};
				}
				case KB_RPC_METHODS.bindingsSet: {
					const req = bindingsSetRequestSchema.parse(payload);
					const sessionId = req.sessionId;
					const validIds = [];
					for (const id of req.kbIds) {
						const kb = await registry.get(id);
						validIds.push(kb.id);
					}
					const sessionsSvc = ctx.get("sessions");
					const session = ctx.get("agents")?.get(sessionId)?.session ?? sessionsSvc?.get(sessionId);
					if (session === void 0) return {
						ok: true,
						value: deps.sessionState.setPendingBindings(sessionId, validIds)
					};
					const nextState = deps.sessionState.setBindings(session, validIds);
					await ctx.get("sessionPersistence")?.flush?.(session);
					return {
						ok: true,
						value: nextState
					};
				}
				case KB_RPC_METHODS.kbSessionGetOrCreate: {
					const req = kbSessionRequestSchema.parse(payload);
					return {
						ok: true,
						value: await deps.kbSessions.getOrCreate(req.kbId, req.docPath)
					};
				}
				case KB_RPC_METHODS.kbSessionCreateNew: {
					const req = kbSessionRequestSchema.parse(payload);
					return {
						ok: true,
						value: await deps.kbSessions.createNew(req.kbId, req.docPath)
					};
				}
				case KB_RPC_METHODS.kbSessionSetEditorContext: {
					const req = kbSessionContextRequestSchema.parse(payload);
					deps.kbSessions.setEditorContext(req.sessionId, req.context);
					return {
						ok: true,
						value: { ok: true }
					};
				}
				case KB_RPC_METHODS.editsRevert: {
					const req = editsRevertRequestSchema.parse(payload);
					const entry = await deps.undoLog.get(req.editId);
					const kb = await registry.get(entry.kbId);
					let beforeRevertBytes = null;
					if (deps.versions !== void 0 && (entry.op === "edit" || entry.op === "write")) try {
						beforeRevertBytes = await readTargetBytesBeforeRevert(kb, entry.path);
					} catch (_unreadableRevertTarget) {}
					watcher.markInternalWrite(kb.id, entry.path);
					if (entry.fromPath !== void 0) watcher.markInternalWrite(kb.id, entry.fromPath);
					const reverted = await deps.undoLog.revert(req.editId, kb, { force: req.force });
					if (entry.op === "move" && entry.fromPath !== void 0) {
						await syncSecondaryState("edits.revert (sessions)", {
							kbId: kb.id,
							fromPath: entry.path,
							toPath: reverted.restoredPath
						}, () => deps.kbSessions.renamePath(kb.id, entry.path, reverted.restoredPath));
						if (deps.versions !== void 0) await syncSecondaryState("edits.revert (versions)", {
							kbId: kb.id,
							fromPath: entry.path,
							toPath: reverted.restoredPath
						}, () => deps.versions.renamePath(kb.id, entry.path, reverted.restoredPath));
					} else if (deps.versions !== void 0 && beforeRevertBytes !== null) {
						const bytesToSave = beforeRevertBytes;
						await syncSecondaryState("edits.revert (versions backup)", {
							kbId: kb.id,
							path: reverted.restoredPath
						}, async () => {
							await deps.versions.captureSnapshot({
								kbId: kb.id,
								path: reverted.restoredPath,
								bytes: bytesToSave,
								source: "pre-restore"
							});
						});
					}
					events.emit({
						type: "doc/changed",
						kbId: kb.id,
						path: reverted.restoredPath,
						origin: "ai"
					});
					events.emit({
						type: "tree/changed",
						kbId: kb.id,
						path: reverted.restoredPath
					});
					deps.onDocumentChanged?.(kb.id, reverted.restoredPath);
					return {
						ok: true,
						value: reverted
					};
				}
				case KB_RPC_METHODS.editsStatus: {
					const req = editsStatusRequestSchema.parse(payload);
					try {
						return {
							ok: true,
							value: {
								exists: true,
								reverted: (await deps.undoLog.get(req.editId)).reverted === true
							}
						};
					} catch (error) {
						if (error instanceof KbError && error.code === "edit/not-found") return {
							ok: true,
							value: {
								exists: false,
								reverted: false
							}
						};
						throw error;
					}
				}
				case KB_RPC_METHODS.versionsList: {
					const req = versionsListRequestSchema.parse(payload);
					if (deps.versions === void 0) throw new KbError("kb/path-unavailable", "File version store is not initialized");
					const kb = await registry.get(req.kbId);
					return {
						ok: true,
						value: await deps.versions.listVersions(kb.id, req.path)
					};
				}
				case KB_RPC_METHODS.versionsRead: {
					const req = versionsReadRequestSchema.parse(payload);
					if (deps.versions === void 0) throw new KbError("kb/path-unavailable", "File version store is not initialized");
					const kb = await registry.get(req.kbId);
					return {
						ok: true,
						value: await deps.versions.readVersion(kb.id, req.path, req.versionId)
					};
				}
				case KB_RPC_METHODS.versionsCreate: {
					const req = versionsCreateRequestSchema.parse(payload);
					if (deps.versions === void 0) throw new KbError("kb/path-unavailable", "File version store is not initialized");
					const kb = await registry.get(req.kbId);
					return {
						ok: true,
						value: await deps.versions.createManualSnapshot(kb, req.path, req.label)
					};
				}
				case KB_RPC_METHODS.versionsRestore: {
					const req = versionsRestoreRequestSchema.parse(payload);
					if (deps.versions === void 0) throw new KbError("kb/path-unavailable", "File version store is not initialized");
					const kb = await registry.get(req.kbId);
					const restored = await deps.versions.restoreVersion(kb, req.path, req.versionId, {
						expectedVersion: req.expectedVersion,
						force: req.force,
						beforeWrite: (relPath) => watcher.markInternalWrite(kb.id, relPath)
					});
					events.emit({
						type: "doc/changed",
						kbId: kb.id,
						path: restored.restoredPath,
						origin: "self",
						version: restored.version
					});
					events.emit({
						type: "tree/changed",
						kbId: kb.id,
						path: restored.restoredPath
					});
					deps.onDocumentChanged?.(kb.id, restored.restoredPath);
					return {
						ok: true,
						value: restored
					};
				}
				case KB_RPC_METHODS.settingsGet: {
					const current = await deps.settings.load();
					return {
						ok: true,
						value: buildSettingsSnapshot(current)
					};
				}
				case KB_RPC_METHODS.settingsUpdate: {
					const req = settingsUpdateRequestSchema.parse(payload);
					const updated = await deps.settings.update(req);
					if (req.visibleExtensions !== void 0) await syncSecondaryState("settings.update (visibleExtensions refresh)", {}, () => refreshAfterVisibleExtensionsChange());
					return {
						ok: true,
						value: buildSettingsSnapshot(updated)
					};
				}
				case KB_RPC_METHODS.settingsReset: {
					const reset = await deps.settings.reset();
					await syncSecondaryState("settings.reset (visibleExtensions refresh)", {}, () => refreshAfterVisibleExtensionsChange());
					return {
						ok: true,
						value: buildSettingsSnapshot(reset)
					};
				}
				case KB_RPC_METHODS.pluginUpdateCheck: {
					const req = pluginUpdateCheckRequestSchema.parse(payload);
					if (deps.updater === void 0) throw new KbError("kb/path-unavailable", "Plugin updater service is not initialized");
					return {
						ok: true,
						value: await deps.updater.checkUpdate({
							force: req.force,
							signal
						})
					};
				}
				case KB_RPC_METHODS.pluginUpdateStart:
					pluginUpdateStartRequestSchema.parse(payload);
					if (deps.updater === void 0) throw new KbError("kb/path-unavailable", "Plugin updater service is not initialized");
					return {
						ok: true,
						value: await deps.updater.startUpdate()
					};
				case KB_RPC_METHODS.pluginUpdateStatus:
					if (deps.updater === void 0) throw new KbError("kb/path-unavailable", "Plugin updater service is not initialized");
					return {
						ok: true,
						value: await deps.updater.getStatus()
					};
				default: return {
					ok: false,
					error: {
						code: "kb/unknown-method",
						message: `Unknown Knowledge Base RPC method "${method}".`,
						details: { method }
					}
				};
			}
		} catch (error) {
			if (signal.aborted) throw error;
			if (error instanceof KbError) return {
				ok: false,
				error: {
					code: error.code,
					message: error.message,
					details: error.details
				}
			};
			if (error instanceof ZodError) return {
				ok: false,
				error: {
					code: "kb/bad-request",
					message: error.issues[0]?.message ?? "Invalid request payload",
					details: { issues: error.issues }
				}
			};
			return {
				ok: false,
				error: {
					code: "kb/bad-request",
					message: error instanceof Error ? error.message : "Knowledge Base request failed",
					details: {}
				}
			};
		}
	};
	ctx.inject(["connection", "webServer"], (scope) => {
		if (scope.connection.fetch !== void 0 || scope.connection.rpc === void 0) return;
		scope.effect(() => scope.connection.rpc.handle(KB_RPC_CHANNEL, dispatchRpc), "oh-my-knowledge: rpc channel");
	});
	ctx.inject(["connection"], (scope) => {
		if (scope.connection.fetch === void 0) return;
		scope.effect(() => scope.connection.fetch.register({
			path: KB_FETCH_ROUTES.rpc,
			methods: ["POST"],
			requestBody: "buffered",
			fetch: async (request) => {
				if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return Response.json({
					ok: false,
					error: {
						code: "kb/bad-request",
						message: "Content-Type must be application/json",
						details: {}
					}
				}, { status: 415 });
				let body;
				try {
					body = await request.json();
				} catch (_invalidJson) {
					return Response.json({
						ok: false,
						error: {
							code: "kb/bad-request",
							message: "Request body must be valid JSON",
							details: {}
						}
					}, { status: 400 });
				}
				if (typeof body !== "object" || body === null || typeof body.method !== "string" || body.method.length === 0) return Response.json({
					ok: false,
					error: {
						code: "kb/bad-request",
						message: "Request body must include a non-empty string \"method\"",
						details: {}
					}
				}, { status: 400 });
				const { method, payload } = body;
				try {
					const result = await dispatchRpc(method, payload ?? {}, request.signal, { principal: { kind: "owner" } });
					return Response.json(result, { status: 200 });
				} catch (error) {
					if (request.signal.aborted) return new Response("aborted", { status: 499 });
					return errorToJsonResponse(error);
				}
			}
		}), "oh-my-knowledge: rpc fetch route");
		scope.effect(() => scope.connection.fetch.register({
			path: KB_FETCH_ROUTES.asset,
			methods: ["GET", "HEAD"],
			requestBody: "buffered",
			fetch: async (request) => {
				try {
					const url = new URL(request.url);
					const kbId = url.searchParams.get("kbId") ?? "";
					const docPath = url.searchParams.get("docPath") ?? "";
					const src = url.searchParams.get("src") ?? "";
					return await serveMarkdownAsset(await registry.get(kbId), docPath, src, request);
				} catch (error) {
					return errorToJsonResponse(error);
				}
			}
		}), "oh-my-knowledge: asset fetch route");
		scope.effect(() => scope.connection.fetch.register({
			path: KB_FETCH_ROUTES.uploadImage,
			methods: ["POST"],
			requestBody: "buffered",
			fetch: async (request) => {
				try {
					const url = new URL(request.url);
					const kbId = url.searchParams.get("kbId") ?? "";
					const docPath = url.searchParams.get("docPath") ?? "";
					const kb = await registry.get(kbId);
					const payload = await readUploadPayload(request, "image.png");
					const saved = await saveMarkdownImage(kb, config, {
						docPath,
						filename: payload.filename,
						mimeType: payload.mimeType,
						bytes: payload.bytes
					});
					return Response.json({
						ok: true,
						value: saved
					}, { status: 200 });
				} catch (error) {
					return errorToJsonResponse(error);
				}
			}
		}), "oh-my-knowledge: image upload route");
		scope.effect(() => scope.connection.fetch.register({
			path: KB_FETCH_ROUTES.uploadSource,
			methods: ["POST"],
			requestBody: "buffered",
			fetch: async (request) => {
				try {
					const url = new URL(request.url);
					const kbId = url.searchParams.get("kbId") ?? "";
					const dirPath = url.searchParams.get("dirPath") ?? "";
					const overwrite = url.searchParams.get("overwrite") === "1";
					const kb = await registry.get(kbId);
					const payload = await readUploadPayload(request, "document.pdf");
					const saved = await saveSourceFile(kb, config, {
						dirPath,
						filename: payload.filename,
						bytes: payload.bytes,
						overwrite,
						beforeOverwrite: deps.versions === void 0 ? void 0 : async (existingPath, existingBytes) => {
							await syncSecondaryState("source.upload (versions)", {
								kbId: kb.id,
								path: existingPath
							}, async () => {
								await deps.versions.captureSnapshot({
									kbId: kb.id,
									path: existingPath,
									bytes: existingBytes,
									source: "upload-overwrite"
								});
							});
						}
					});
					watcher.markInternalWrite(kb.id, saved.path);
					events.emit({
						type: "tree/changed",
						kbId: kb.id,
						path: saved.path
					});
					deps.onDocumentChanged?.(kb.id, saved.path);
					return Response.json({
						ok: true,
						value: saved
					}, { status: 200 });
				} catch (error) {
					return errorToJsonResponse(error);
				}
			}
		}), "oh-my-knowledge: source upload route");
		scope.effect(() => scope.connection.fetch.register({
			path: KB_FETCH_ROUTES.source,
			methods: ["GET", "HEAD"],
			requestBody: "buffered",
			fetch: async (request) => {
				try {
					const url = new URL(request.url);
					const kbId = url.searchParams.get("kbId") ?? "";
					const path = url.searchParams.get("path") ?? "";
					const download = url.searchParams.get("download") === "1";
					const kb = await registry.get(kbId);
					const { visibleExtensions } = await deps.settings.load();
					return await serveSourceFile(kb, path, request, {
						download,
						allowedExtensions: visibleExtensions
					});
				} catch (error) {
					return errorToJsonResponse(error);
				}
			}
		}), "oh-my-knowledge: source download route");
		scope.effect(() => scope.connection.fetch.register({
			path: KB_FETCH_ROUTES.sourcePdf,
			methods: ["GET", "HEAD"],
			requestBody: "buffered",
			fetch: async (request) => {
				try {
					const url = new URL(request.url);
					const kbId = url.searchParams.get("kbId") ?? "";
					const path = url.searchParams.get("path") ?? "";
					const kb = await registry.get(kbId);
					const pdfBytes = await deps.extractor.convertToPreviewPdf(kb, path, request.signal);
					const headers = new Headers({
						"Content-Type": "application/pdf",
						"Content-Length": String(pdfBytes.byteLength),
						"Cache-Control": "private, no-cache",
						"X-Content-Type-Options": "nosniff"
					});
					if (request.method === "HEAD") return new Response(null, {
						status: 200,
						headers
					});
					return new Response(new Uint8Array(pdfBytes), {
						status: 200,
						headers
					});
				} catch (error) {
					return errorToJsonResponse(error);
				}
			}
		}), "oh-my-knowledge: source pdf preview route");
		scope.effect(() => scope.connection.fetch.register({
			path: KB_FETCH_ROUTES.versionBlob,
			methods: ["GET", "HEAD"],
			requestBody: "buffered",
			fetch: async (request) => {
				try {
					if (deps.versions === void 0) throw new KbError("kb/path-unavailable", "File version store is not initialized");
					const url = new URL(request.url);
					const kbId = url.searchParams.get("kbId") ?? "";
					const path = url.searchParams.get("path") ?? "";
					const versionId = url.searchParams.get("versionId") ?? "";
					const kb = await registry.get(kbId);
					return await deps.versions.serveVersionBlob(kb, path, versionId, request);
				} catch (error) {
					return errorToJsonResponse(error);
				}
			}
		}), "oh-my-knowledge: version blob download route");
		scope.effect(() => scope.connection.fetch.register({
			path: KB_FETCH_ROUTES.events,
			methods: ["GET"],
			requestBody: "buffered",
			fetch: async (request) => events.createSseResponse(request)
		}), "oh-my-knowledge: sse events route");
	});
}
// src/host/settings-store.ts
const DEFAULT_MAX_FILE_VERSIONS = 5;
const MIN_FILE_VERSIONS = 1;
const MAX_FILE_VERSIONS = 100;
function normalizeCustomVersionsDir(raw, fallbackDir, baseResolveDir) {
	const trimmed = raw.trim();
	if (trimmed === "") return fallbackDir;
	if (trimmed.includes("\0")) throw new KbError("kb/bad-request", "Invalid version storage directory path");
	return isAbsolute(trimmed) ? normalize(trimmed) : resolve(baseResolveDir, trimmed);
}
function parseMaxFileVersions(raw) {
	if (!Number.isInteger(raw) || raw < MIN_FILE_VERSIONS || raw > MAX_FILE_VERSIONS) throw new KbError("kb/bad-request", `maxFileVersions must be an integer between ${MIN_FILE_VERSIONS} and ${MAX_FILE_VERSIONS}`);
	return raw;
}
async function verifyWritableDirectory(dirPath) {
	try {
		await mkdir(dirPath, { recursive: true });
		if (!(await stat(dirPath)).isDirectory()) throw new KbError("kb/bad-request", `Version storage path is not a directory: "${dirPath}"`);
		await access(dirPath, constants.R_OK | constants.W_OK);
	} catch (error) {
		if (error instanceof KbError) throw error;
		throw new KbError("kb/bad-request", `Version storage directory is not accessible or writable: "${dirPath}"`, { path: dirPath }, { cause: error });
	}
}
/**
* Durable runtime settings store for oh-my-knowledge plugin preferences.
* Persists user overrides in `<storageDir>/settings.json` on top of Cordis config defaults
* so edits from the Plugins panel apply immediately without restarting the Host.
*/
var KnowledgeSettingsStore = class {
	filePath;
	baseResolveDir;
	defaults;
	current;
	loaded = false;
	loadPromise = null;
	writeQueue = Promise.resolve();
	constructor(storageDir, defaults) {
		this.filePath = join(storageDir, "settings.json");
		this.baseResolveDir = defaults.baseDir ?? storageDir;
		const resolvedVisibleExtensions = defaults.visibleExtensions !== void 0 ? [...defaults.visibleExtensions] : [...DEFAULT_VISIBLE_EXTENSIONS];
		const resolvedVersionsDir = defaults.versionsDir ?? join(storageDir, "versions");
		const resolvedMaxFileVersions = defaults.maxFileVersions ?? DEFAULT_MAX_FILE_VERSIONS;
		this.defaults = {
			visibleExtensions: resolvedVisibleExtensions,
			aiOrganizeExtensions: [...defaults.aiOrganizeExtensions],
			aiEditExtensions: [...defaults.aiEditExtensions],
			versionsDir: resolvedVersionsDir,
			maxFileVersions: resolvedMaxFileVersions
		};
		this.current = {
			visibleExtensions: [...resolvedVisibleExtensions],
			aiOrganizeExtensions: [...defaults.aiOrganizeExtensions],
			aiEditExtensions: [...defaults.aiEditExtensions],
			versionsDir: resolvedVersionsDir,
			maxFileVersions: resolvedMaxFileVersions
		};
	}
	enqueue(fn) {
		const next = this.writeQueue.then(fn, fn);
		this.writeQueue = next.then(() => void 0, () => void 0);
		return next;
	}
	/** Return the current in-memory settings snapshot synchronously (safe for tool execution and system prompt assembly). */
	getSnapshot() {
		return this.current;
	}
	/** Return the schema/cordis.yml default settings used for reset operations. */
	getDefaults() {
		return this.defaults;
	}
	/** Load persisted user overrides from disk once (missing file keeps defaults). Serialized with `update` and `reset`. */
	load() {
		if (this.loaded) return Promise.resolve(this.current);
		if (this.loadPromise !== null) return this.loadPromise;
		const pending = this.enqueue(() => this.loadFromDiskIfNeeded()).finally(() => {
			if (this.loadPromise === pending) this.loadPromise = null;
		});
		this.loadPromise = pending;
		return pending;
	}
	async loadFromDiskIfNeeded() {
		if (this.loaded) return this.current;
		let raw;
		try {
			raw = await readFile(this.filePath, "utf8");
		} catch (error) {
			if (error.code === "ENOENT") {
				this.loaded = true;
				return this.current;
			}
			throw error;
		}
		try {
			const parsed = JSON.parse(raw);
			const visibleExtensions = Array.isArray(parsed.visibleExtensions) ? parseExtensionList(parsed.visibleExtensions.filter((x) => typeof x === "string")) : [...this.defaults.visibleExtensions];
			const aiOrganizeExtensions = Array.isArray(parsed.aiOrganizeExtensions) ? parseExtensionList(parsed.aiOrganizeExtensions.filter((x) => typeof x === "string")) : [...this.defaults.aiOrganizeExtensions];
			const aiEditExtensions = Array.isArray(parsed.aiEditExtensions) ? parseExtensionList(parsed.aiEditExtensions.filter((x) => typeof x === "string"), { rejectBinary: true }) : [...this.defaults.aiEditExtensions];
			const versionsDir = typeof parsed.versionsDir === "string" ? normalizeCustomVersionsDir(parsed.versionsDir, this.defaults.versionsDir, this.baseResolveDir) : this.defaults.versionsDir;
			const maxFileVersions = typeof parsed.maxFileVersions === "number" ? parseMaxFileVersions(parsed.maxFileVersions) : this.defaults.maxFileVersions;
			this.current = {
				visibleExtensions,
				aiOrganizeExtensions,
				aiEditExtensions,
				versionsDir,
				maxFileVersions
			};
		} catch (_corruptSettings) {
			this.current = {
				visibleExtensions: [...this.defaults.visibleExtensions],
				aiOrganizeExtensions: [...this.defaults.aiOrganizeExtensions],
				aiEditExtensions: [...this.defaults.aiEditExtensions],
				versionsDir: this.defaults.versionsDir,
				maxFileVersions: this.defaults.maxFileVersions
			};
		}
		this.loaded = true;
		return this.current;
	}
	/**
	* Validate, apply, and persist updated plugin settings (visible directory types, AI extension policies, and version history options).
	* @param patch - partial settings patch; empty `versionsDir` resets to the configured default path.
	* @returns newly effective settings snapshot.
	*/
	update(patch) {
		return this.enqueue(async () => {
			await this.loadFromDiskIfNeeded();
			let visibleExtensions = this.current.visibleExtensions;
			let aiOrganizeExtensions = this.current.aiOrganizeExtensions;
			let aiEditExtensions = this.current.aiEditExtensions;
			let versionsDir = this.current.versionsDir;
			let maxFileVersions = this.current.maxFileVersions;
			try {
				if (patch.visibleExtensions !== void 0) visibleExtensions = parseExtensionList(patch.visibleExtensions);
				if (patch.aiOrganizeExtensions !== void 0) aiOrganizeExtensions = parseExtensionList(patch.aiOrganizeExtensions);
				if (patch.aiEditExtensions !== void 0) aiEditExtensions = parseExtensionList(patch.aiEditExtensions, { rejectBinary: true });
				if (patch.versionsDir !== void 0) versionsDir = normalizeCustomVersionsDir(patch.versionsDir, this.defaults.versionsDir, this.baseResolveDir);
				if (patch.maxFileVersions !== void 0) maxFileVersions = parseMaxFileVersions(patch.maxFileVersions);
			} catch (error) {
				if (error instanceof KbError) throw error;
				throw new KbError("kb/bad-request", error instanceof Error ? error.message : String(error));
			}
			if (patch.versionsDir !== void 0) await verifyWritableDirectory(versionsDir);
			const next = {
				visibleExtensions,
				aiOrganizeExtensions,
				aiEditExtensions,
				versionsDir,
				maxFileVersions
			};
			await this.persist(next);
			this.current = next;
			return this.current;
		});
	}
	/** Restore schema/cordis.yml defaults and persist them cleanly. */
	reset() {
		return this.enqueue(async () => {
			const next = {
				visibleExtensions: [...this.defaults.visibleExtensions],
				aiOrganizeExtensions: [...this.defaults.aiOrganizeExtensions],
				aiEditExtensions: [...this.defaults.aiEditExtensions],
				versionsDir: this.defaults.versionsDir,
				maxFileVersions: this.defaults.maxFileVersions
			};
			await this.persist(next);
			this.current = next;
			this.loaded = true;
			return this.current;
		});
	}
	async persist(settings) {
		const payload = {
			version: 1,
			visibleExtensions: [...settings.visibleExtensions],
			aiOrganizeExtensions: [...settings.aiOrganizeExtensions],
			aiEditExtensions: [...settings.aiEditExtensions],
			versionsDir: settings.versionsDir,
			maxFileVersions: settings.maxFileVersions
		};
		await mkdir(dirname(this.filePath), { recursive: true });
		await atomicWriteFile(this.filePath, JSON.stringify(payload, null, 2) + "\n");
	}
};
// src/host/undo-log.ts
const MAX_UNDO_ENTRIES = 200;
const BLOB_FILENAME_RE = /^edit_[0-9a-f]{12}\.bin$/;
function validateBlobFilename(name) {
	return BLOB_FILENAME_RE.test(name) ? name : null;
}
/**
* Stores pre-edit snapshots of AI knowledge base changes outside knowledge base folders
* so users can revert any AI edit, move, or delete (including binary files) with one click across reloads.
*/
var KbUndoLog = class {
	entries = /* @__PURE__ */ new Map();
	writeQueue = Promise.resolve();
	filePath;
	blobsDir;
	constructor(cacheDir) {
		this.filePath = join(cacheDir, "undo-log.json");
		this.blobsDir = join(cacheDir, "undo-blobs");
	}
	enqueue(fn) {
		const transaction = async () => {
			let started = false;
			try {
				await ensureDirectory(dirname(this.filePath));
				return await withFileLock(this.filePath, async () => {
					this.entries = await this.readEntries();
					started = true;
					return fn();
				});
			} catch (cause) {
				if (started) throw cause;
				throw new KbError("edit/backup-failed", "Cannot open the undo history. No document was changed.", {}, { cause });
			}
		};
		const next = this.writeQueue.then(transaction, transaction);
		this.writeQueue = next.then(() => void 0, () => void 0);
		return next;
	}
	async readEntries() {
		let raw;
		try {
			raw = await readFile(this.filePath, "utf8");
		} catch (error) {
			if (error.code === "ENOENT") return /* @__PURE__ */ new Map();
			throw error;
		}
		const parsed = JSON.parse(raw);
		if (parsed.version !== 1 || !Array.isArray(parsed.entries)) throw new KbError("edit/backup-failed", "Unsupported or damaged undo history.");
		return new Map(parsed.entries.map((entry) => [entry.editId, entry]));
	}
	async persist() {
		const sorted = [...this.entries.values()].sort((a, b) => b.createdAt - a.createdAt);
		const kept = sorted.slice(0, MAX_UNDO_ENTRIES);
		const evicted = sorted.slice(MAX_UNDO_ENTRIES);
		await atomicWriteFile(this.filePath, JSON.stringify({
			version: 1,
			entries: kept
		}, null, 2) + "\n");
		this.entries = new Map(kept.map((e) => [e.editId, e]));
		for (const stale of evicted) if (stale.beforeBlobFile !== void 0) {
			const validBlob = validateBlobFilename(stale.beforeBlobFile);
			if (validBlob !== null) await rm(join(this.blobsDir, validBlob), { force: true }).catch(() => void 0);
		}
	}
	/** Keep the backup on disk and out of the published history until the file operation succeeds. */
	commit(input, mutate) {
		return this.enqueue(async () => {
			const editId = "edit_" + randomBytes(6).toString("hex");
			const { beforeBytes, ...rest } = input;
			const blob = beforeBytes === void 0 ? void 0 : editId + ".bin";
			const pending = {
				...rest,
				editId,
				beforeBlobFile: blob,
				createdAt: Date.now(),
				reverted: false
			};
			const backup = join(dirname(this.filePath), "undo-pending", editId + ".json");
			const removeBlob = async () => {
				if (blob !== void 0) await rm(join(this.blobsDir, blob), { force: true });
			};
			try {
				if (blob !== void 0 && beforeBytes !== void 0) await atomicWriteFile(join(this.blobsDir, blob), beforeBytes);
				await atomicWriteFile(backup, JSON.stringify(pending));
			} catch (cause) {
				await removeBlob().catch(() => void 0);
				throw new KbError("edit/backup-failed", "Cannot save the undo backup. No document was changed.", { editId }, { cause });
			}
			let result;
			try {
				result = await mutate();
			} catch (error) {
				await rm(backup, { force: true }).then(removeBlob).catch((cleanup) => {
					console.warn("[oh-my-knowledge] Could not discard the unused undo backup", cleanup);
				});
				throw error;
			}
			const entry = result && typeof result === "object" && "version" in result && typeof result.version === "string" ? {
				...pending,
				afterVersion: result.version
			} : pending;
			this.entries.set(editId, entry);
			try {
				await this.persist();
			} catch (cause) {
				this.entries.delete(editId);
				throw new KbError("edit/commit-failed", `The file changed but undo history could not be finalized. Backup retained in undo-pending/${editId}.json. Do not repeat the operation.`, { editId }, { cause });
			}
			await rm(backup, { force: true }).catch((error) => {
				console.warn("[oh-my-knowledge] Could not remove the committed undo backup", error);
			});
			return {
				entry,
				result
			};
		});
	}
	async record(input) {
		return (await this.commit(input, async () => void 0)).entry;
	}
	async get(editId) {
		await this.writeQueue;
		return this.lookup(await this.readEntries(), editId);
	}
	lookup(entries, editId) {
		const entry = entries.get(editId);
		if (entry === void 0) throw new KbError("edit/not-found", `Undo record not found: "${editId}"`, { editId });
		return entry;
	}
	/**
	* Roll back a recorded AI mutation with optimistic conflict detection.
	* @param editId - identifier returned by the AI edit tool.
	* @param kb - target knowledge base record.
	* @param options - pass `force: true` to overwrite subsequent manual edits.
	* @returns updated entry and affected path.
	*/
	revert(editId, kb, options = {}) {
		return this.enqueue(async () => {
			const entry = this.lookup(this.entries, editId);
			if (entry.kbId !== kb.id) throw new KbError("edit/not-found", `Undo record "${editId}" does not belong to knowledge base "${kb.id}"`);
			if (entry.reverted === true) return {
				entry,
				restoredPath: entry.fromPath ?? entry.path
			};
			if (entry.op === "edit" || entry.op === "write") {
				if (entry.beforeContent === null) throw new KbError("edit/revert-conflict", "Snapshot is missing prior document content");
				try {
					await saveTextDoc(kb, entry.path, entry.beforeContent, options.force ? void 0 : entry.afterVersion, { allowAnyText: true });
				} catch (error) {
					if (!(error instanceof KbError) || error.code !== "doc/version-conflict") throw error;
					throw new KbError("edit/revert-conflict", "The document was modified after this edit.", {
						editId,
						path: entry.path
					});
				}
			} else if (entry.op === "create") {
				const target = await resolveKbPath(kb, entry.path, { mustExist: true });
				await withFileLock(target.absPath, async () => {
					if (options.force !== true && entry.afterVersion !== void 0) {
						if ((await readTextDoc(kb, target.canonicalRelPath, { allowAnyText: true })).version !== entry.afterVersion) throw new KbError("edit/revert-conflict", "The document was modified after creation.", {
							editId,
							path: entry.path
						});
					}
					await rm(target.absPath);
				});
			} else if (entry.op === "move") {
				if (entry.fromPath === void 0) throw new KbError("edit/revert-conflict", "Move record missing original path");
				await moveEntry(kb, entry.path, entry.fromPath, { allowAnyExtension: true });
			} else if (entry.op === "delete") {
				if (entry.beforeBlobFile !== void 0) {
					const validBlob = validateBlobFilename(entry.beforeBlobFile);
					if (validBlob === null) throw new KbError("edit/revert-conflict", "Undo record references an invalid binary snapshot filename", {
						editId,
						path: entry.path
					});
					const target = await resolveKbPath(kb, entry.path);
					if (isInsideAssetsDir(target.relPath, kb.assetsDir) || isInsideAssetsDir(target.canonicalRelPath, kb.assetsDir)) throw new KbError("kb/path-outside-root", `Cannot restore files inside assets directory "${kb.assetsDir}"`, {
						editId,
						path: entry.path
					});
					let bytes;
					try {
						bytes = await readFile(join(this.blobsDir, validBlob));
					} catch (error) {
						throw new KbError("edit/revert-conflict", "Deleted binary snapshot is no longer available in cache", {
							editId,
							path: entry.path
						}, { cause: error });
					}
					if (options.force) try {
						await ensureDirectory(dirname(target.absPath), target.realRoot);
						await withFileLock(target.absPath, () => atomicWriteFile(target.absPath, bytes, { existingBaseAbs: target.realRoot }));
					} catch (error) {
						if (error instanceof KbError && error.code === "doc/already-exists") throw new KbError("edit/revert-conflict", "The deleted file path is now occupied.", {
							editId,
							path: entry.path
						}, { cause: error });
						throw error;
					}
					else try {
						await createExclusive(target.absPath, bytes, { existingBaseAbs: target.realRoot });
					} catch (error) {
						if (error instanceof KbError && error.code === "doc/already-exists") throw new KbError("edit/revert-conflict", "The deleted file has been replaced.", {
							editId,
							path: entry.path
						}, { cause: error });
						throw error;
					}
				} else {
					if (entry.beforeContent === null) throw new KbError("edit/revert-conflict", "Deleted file snapshot is missing content");
					if (options.force === true) {
						const target = await resolveKbPath(kb, entry.path);
						if (isInsideAssetsDir(target.relPath, kb.assetsDir) || isInsideAssetsDir(target.canonicalRelPath, kb.assetsDir)) throw new KbError("kb/path-outside-root", `Cannot restore files inside assets directory "${kb.assetsDir}"`, {
							editId,
							path: entry.path
						});
						const content = entry.beforeContent;
						try {
							await ensureDirectory(dirname(target.absPath), target.realRoot);
							await withFileLock(target.absPath, () => atomicWriteFile(target.absPath, content, { existingBaseAbs: target.realRoot }));
						} catch (error) {
							if (error instanceof KbError && error.code === "doc/already-exists") throw new KbError("edit/revert-conflict", "The deleted file path is now occupied.", {
								editId,
								path: entry.path
							}, { cause: error });
							throw error;
						}
					} else await createTextDoc(kb, entry.path, entry.beforeContent, { allowAnyText: true });
				}
			}
			const updated = {
				...entry,
				reverted: true
			};
			this.entries.set(editId, updated);
			try {
				await this.persist();
			} catch (cause) {
				throw new KbError("edit/commit-failed", "The document was restored but the undo history could not be updated.", { editId }, { cause });
			}
			return {
				entry: updated,
				restoredPath: entry.fromPath ?? entry.path
			};
		});
	}
};
// src/host/updater.ts
const execFileAsync = promisify(execFile);
const PACKAGE_NAME = "oh-my-knowledge";
const DEFAULT_GIT_REPO_URL = "https://github.com/47oo/oh-my-knowledge.git";
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const EXTRACT_SHA_RE = /([0-9a-f]{40})/i;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g;
const URL_USER_INFO_RE = /((?:git\+)?https?:\/\/)[^/\s@]+@/gi;
const SENSITIVE_ENV_KEY_RE = /KEY|PASSWORD|SECRET|TOKEN/i;
const MAX_LOG_LINES = 60;
/**
* Default timeout (ms) for pre-removal Git connectivity verification.
* Kept strictly below DSH's 5000ms `githubConnectionTimeoutMs` so slow/unstable proxies abort before
* uninstalling the running bundle instead of passing preflight and failing immediately inside `installBundle`.
*/
const DEFAULT_PREFLIGHT_GIT_TIMEOUT_MS = 4e3;
/** Default backoff delays (ms) between pre-removal Git connectivity checks. */
const DEFAULT_PREFLIGHT_RETRY_DELAYS_MS = [1e3];
/** Default exponential backoff delays (ms) between transient network install/restore retries. */
const DEFAULT_INSTALL_RETRY_DELAYS_MS = [
	1500,
	3e3,
	6e3
];
/** Git auth refusals prove the remote Git host answered within the deadline rather than timing out. */
const GIT_AUTH_REFUSAL_RE = /The requested URL returned error:\s*40[13]\b|Authentication failed|could not read Username/i;
const NON_RETRYABLE_ERROR_CODES = /* @__PURE__ */ new Set([
	"invalid-spec",
	"not-bundle",
	"incompatible-version",
	"unsupported-platform",
	"already-installed",
	"ambiguous-install",
	"unexpected-package",
	"not-removable",
	"stop-profile",
	"bundle-in-use",
	"management-required"
]);
const NON_RETRYABLE_PACKAGE_KINDS = /* @__PURE__ */ new Set([
	"build-blocked",
	"not-found",
	"no-matching-version",
	"disk-full",
	"permission",
	"pnpm-missing"
]);
const TRANSIENT_NETWORK_DIAG_RE = /\b(?:ENOTFOUND|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|EPIPE|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_SOCKET|ERR_PNPM_META_FETCH_FAIL|ERR_PNPM_FETCH_5\d\d|ERR_PNPM_FETCH_TIMEOUT|FETCH_ERROR)\b|timed?\s*out|network|socket hang up|TLS handshake|SSL_ERROR_SYSCALL|gnutls_handshake|Could not resolve host|unable to access|Connection reset|Failed to connect|early EOF/i;
function cloneJobStatus(state) {
	return {
		...state,
		logs: [...state.logs]
	};
}
function stripHttpUrlCredentials(text) {
	return text.replace(URL_USER_INFO_RE, "$1");
}
function sanitizeDiagnosticText(text) {
	return stripHttpUrlCredentials(text.replace(ANSI_ESCAPE_RE, ""));
}
function appendLog(state, line) {
	const cleaned = sanitizeDiagnosticText(line).trim();
	if (cleaned === "") return;
	for (const part of cleaned.split(/\r?\n/u)) {
		const trimmed = part.trim();
		if (trimmed === "") continue;
		state.logs.push(trimmed);
		if (state.logs.length > MAX_LOG_LINES) state.logs.splice(0, state.logs.length - MAX_LOG_LINES);
	}
}
function formatChangeError(result, fallback) {
	if (result === void 0) return fallback;
	const diag = result.error?.diagnostic?.trim();
	if (diag) return sanitizeDiagnosticText(diag);
	const code = result.error?.code?.trim();
	const output = result.packageResult?.output ? sanitizeDiagnosticText(result.packageResult.output).trim() : "";
	if (code && output) return `${code}: ${output.slice(-400)}`;
	if (code) return code;
	if (output) return output.slice(-400);
	return fallback;
}
function compareSimpleSemver(a, b) {
	const parse = (v) => {
		const match = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(v.trim());
		if (!match) return null;
		return [
			Number(match[1]),
			Number(match[2]),
			Number(match[3])
		];
	};
	const pa = parse(a);
	const pb = parse(b);
	if (pa === null || pb === null) return 0;
	if (pa[0] !== pb[0]) return pa[0] - pb[0];
	if (pa[1] !== pb[1]) return pa[1] - pb[1];
	return pa[2] - pb[2];
}
async function readPersistedFile(statePath) {
	let raw;
	try {
		raw = await readFile(statePath, "utf8");
	} catch (_readError) {
		return { version: 1 };
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch (_parseError) {
		return { version: 1 };
	}
	if (parsed.version === 1) {
		const origin = parsed.rollbackOrigin;
		const validOrigin = origin !== void 0 && typeof origin.backupDir === "string" && origin.backupDir.trim() !== "" && typeof origin.sourceSpec === "string" && origin.sourceSpec.trim() !== "" && (origin.commit === null || typeof origin.commit === "string") ? origin : void 0;
		return {
			version: 1,
			...parsed.checkCache !== void 0 ? { checkCache: parsed.checkCache } : {},
			...parsed.lastStatus !== void 0 ? { lastStatus: parsed.lastStatus } : {},
			...validOrigin !== void 0 ? { rollbackOrigin: validOrigin } : {}
		};
	}
	return { version: 1 };
}
async function writePersistedFile(statePath, data) {
	try {
		await mkdir(dirname(statePath), { recursive: true });
	} catch (_mkdirError) {
		return;
	}
	try {
		await atomicWriteFile(statePath, JSON.stringify(data, null, 2) + "\n");
	} catch (_writeError) {}
}
function normalizeLocalSpecPath(spec) {
	const stripped = spec.trim().replace(/^(?:file|link):/i, "");
	const resolved = resolve(stripped);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function matchesManagedBackupSpec(sourceSpec, origin) {
	if (sourceSpec === void 0 || origin === void 0 || !isLocalPathSpec(sourceSpec)) return false;
	return normalizeLocalSpecPath(sourceSpec) === normalizeLocalSpecPath(origin.backupDir);
}
/**
* Snapshot the currently installed `oh-my-knowledge` bundle files into an isolated cache directory
* before HMR `removeBundle` deletes `node_modules/oh-my-knowledge`, enabling offline fallback rollback
* if remote GitHub install and remote rollback both fail over an unstable network.
* @param profileDir - DSH profile directory containing `node_modules/oh-my-knowledge`.
* @param backupDir - Destination directory under the plugin cache for the offline backup copy.
* @returns The resolved backup directory path when created, or `null` if no installed package exists.
*/
async function createLocalRollbackBackup(profileDir, backupDir) {
	const installedLink = join(profileDir, "node_modules", PACKAGE_NAME);
	let sourceDir;
	try {
		sourceDir = await realpath(installedLink);
	} catch (_error) {
		return null;
	}
	if (!existsSync(join(sourceDir, "package.json"))) return null;
	const targetDir = resolve(backupDir);
	if (normalizeLocalSpecPath(sourceDir) === normalizeLocalSpecPath(targetDir)) return targetDir;
	const parentDir = dirname(targetDir);
	let stagingDir;
	try {
		await mkdir(parentDir, {
			recursive: true,
			mode: 448
		});
		stagingDir = join(parentDir, `.rollback-staging-${randomBytes(6).toString("hex")}`);
		await cp(sourceDir, stagingDir, {
			recursive: true,
			dereference: true,
			filter: (entryPath) => {
				const rel = relative(sourceDir, entryPath);
				if (rel === "") return true;
				const firstSeg = rel.split(/[\\/]/u)[0];
				return firstSeg !== "node_modules" && firstSeg !== ".git";
			}
		});
		if (!existsSync(join(stagingDir, "package.json"))) {
			await rm(stagingDir, {
				recursive: true,
				force: true
			});
			return null;
		}
		await rm(targetDir, {
			recursive: true,
			force: true
		});
		await rename(stagingDir, targetDir);
		return targetDir;
	} catch (_backupError) {
		if (stagingDir !== void 0) await rm(stagingDir, {
			recursive: true,
			force: true
		}).catch(() => void 0);
		return null;
	}
}
/** Check whether a pnpm dependency spec points to a local path. */
function isLocalPathSpec(spec) {
	const trimmed = spec.trim();
	return /^(?:file|link):/i.test(trimmed) || isAbsolute(trimmed) || /^\.{1,2}[\\/]/u.test(trimmed);
}
/** Parse a Git/GitHub install spec into normalized repo URL, ref/commit, and GitHub slug. */
function parseGitInstallSpec(rawSpec) {
	const spec = stripHttpUrlCredentials(rawSpec.trim());
	if (spec === "" || /\.(?:tgz|tar\.gz)(?:#.*)?$/i.test(spec)) return null;
	const isShorthand = /^(?:github|gitlab|bitbucket|gist):/i.test(spec);
	const isGitUrl = /^git(?:\+[a-z]+)?:\/\//i.test(spec) || /^git@[^:]+:/i.test(spec);
	const isHostedRepoUrl = /^https?:\/\/[^/]+\/[^/]+\/[^/#]+(?:\.git)?(?:#.*)?$/i.test(spec);
	if (!isShorthand && !isGitUrl && !isHostedRepoUrl) return null;
	const hashIdx = spec.indexOf("#");
	const repoBase = hashIdx === -1 ? spec : spec.slice(0, hashIdx);
	const fragment = hashIdx === -1 ? "" : spec.slice(hashIdx + 1);
	let pathParam = null;
	let pinnedCommit = null;
	let ref = null;
	if (fragment !== "") {
		const parts = fragment.split("&").filter(Boolean);
		const refParts = [];
		for (const part of parts) if (part.startsWith("path:")) pathParam = part;
		else refParts.push(part);
		const rawRef = refParts.join("&");
		const normalizedRef = rawRef.startsWith("commit:") ? rawRef.slice(7) : rawRef;
		if (FULL_SHA_RE.test(normalizedRef)) pinnedCommit = normalizedRef.toLowerCase();
		else if (rawRef !== "") ref = rawRef;
	}
	let lsRemoteUrl = repoBase;
	if (/^github:/i.test(repoBase)) lsRemoteUrl = `https://github.com/${repoBase.slice(7).replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "")}.git`;
	else if (/^gitlab:/i.test(repoBase)) lsRemoteUrl = `https://gitlab.com/${repoBase.slice(7).replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "")}.git`;
	else if (/^bitbucket:/i.test(repoBase)) lsRemoteUrl = `https://bitbucket.org/${repoBase.slice(10).replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "")}.git`;
	else if (/^git\+https?:\/\//i.test(repoBase)) lsRemoteUrl = repoBase.slice(4);
	let githubSlug = null;
	const ghMatch = /^(?:https?:\/\/|git\+https?:\/\/|ssh:\/\/git@|git@)github\.com[:/]([^/]+)\/([^/#]+?)(?:\.git)?$/i.exec(lsRemoteUrl);
	if (ghMatch !== null && ghMatch[1] && ghMatch[2]) githubSlug = {
		owner: ghMatch[1],
		repo: ghMatch[2]
	};
	const displayLabel = githubSlug !== null ? `github:${githubSlug.owner}/${githubSlug.repo}${ref ? `#${ref}` : ""}` : `${repoBase.replace(/^git\+/i, "").replace(/\.git$/i, "")}${ref ? `#${ref}` : ""}`;
	return {
		rawSpec: spec,
		repoBase,
		lsRemoteUrl,
		githubSlug,
		pinnedCommit,
		ref,
		pathParam,
		displayLabel
	};
}
/** Build a pnpm install spec pinned to a specific 40-char commit SHA while preserving repository & path. */
function buildPinnedGitSpec(parsed, commit) {
	const fragment = parsed.pathParam !== null ? `${commit}&${parsed.pathParam}` : commit;
	return `${parsed.repoBase}#${fragment}`;
}
/** Extract the installed 40-char commit SHA for `oh-my-knowledge` from a profile's `pnpm-lock.yaml`, if present. */
async function readInstalledGitCommitFromLockfile(profileDir) {
	let raw;
	try {
		raw = await readFile(join(profileDir, "pnpm-lock.yaml"), "utf8");
	} catch {
		return null;
	}
	let doc;
	try {
		doc = yaml.load(raw);
	} catch {
		return null;
	}
	if (typeof doc !== "object" || doc === null) return null;
	const root = doc;
	const depCandidates = [root.importers?.["."]?.dependencies?.[PACKAGE_NAME], root.dependencies?.[PACKAGE_NAME]];
	for (const dep of depCandidates) {
		const versionStr = typeof dep === "string" ? dep : typeof dep === "object" && dep !== null && typeof dep.version === "string" ? dep.version : null;
		if (versionStr !== null) {
			const m = EXTRACT_SHA_RE.exec(versionStr);
			if (m?.[1]) return m[1].toLowerCase();
		}
	}
	if (root.packages !== void 0 && typeof root.packages === "object") for (const [key, pkg] of Object.entries(root.packages)) {
		if (!key.startsWith(`${PACKAGE_NAME}@`)) continue;
		const fromKey = EXTRACT_SHA_RE.exec(key);
		if (fromKey?.[1]) return fromKey[1].toLowerCase();
		if (typeof pkg?.resolution?.commit === "string" && FULL_SHA_RE.test(pkg.resolution.commit)) return pkg.resolution.commit.toLowerCase();
		if (typeof pkg?.resolution?.tarball === "string") {
			const fromTar = EXTRACT_SHA_RE.exec(pkg.resolution.tarball);
			if (fromTar?.[1]) return fromTar[1].toLowerCase();
		}
	}
	return null;
}
async function fetchRemoteGithubPackageVersion(slug, commit, signal) {
	try {
		const timeout = AbortSignal.timeout(4e3);
		const combined = signal !== void 0 ? AbortSignal.any([signal, timeout]) : timeout;
		const res = await fetch(`https://raw.githubusercontent.com/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}/${commit}/package.json`, {
			signal: combined,
			headers: { "user-agent": "oh-my-knowledge" }
		});
		if (!res.ok) return null;
		const parsed = await res.json();
		return typeof parsed.version === "string" && parsed.version.trim() !== "" ? parsed.version.trim() : null;
	} catch {
		return null;
	}
}
/**
* Build a non-interactive child environment for `git ls-remote` with credential-shaped and `DSH_*` variables
* removed so Host API keys and harness secrets are not inherited by spawned Git processes or helpers.
* @param baseEnv - Source environment map (defaults to `process.env`).
* @returns Sanitized child environment map.
*/
function buildScrubbedGitEnv(baseEnv = process.env) {
	const env = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (value === void 0) continue;
		if (SENSITIVE_ENV_KEY_RE.test(key)) continue;
		if (key.toUpperCase().startsWith("DSH_")) continue;
		env[key] = value;
	}
	env.LC_ALL = "C";
	env.GIT_TERMINAL_PROMPT = "0";
	env.GCM_INTERACTIVE = "never";
	env.GIT_ASKPASS = "";
	env.SSH_ASKPASS = "";
	env.SSH_ASKPASS_REQUIRE = "never";
	return env;
}
async function defaultResolveGitHead(parsed, signal) {
	const refArg = parsed.ref ?? "HEAD";
	let commit = null;
	let gitError = null;
	try {
		const { stdout } = await execFileAsync("git", [
			"ls-remote",
			"--",
			parsed.lsRemoteUrl,
			refArg
		], {
			timeout: 15e3,
			windowsHide: true,
			signal,
			env: buildScrubbedGitEnv()
		});
		const sha = stdout.split(/\r?\n/u).map((l) => l.trim()).find(Boolean)?.split(/\s+/u)[0];
		if (sha !== void 0 && FULL_SHA_RE.test(sha)) commit = sha.toLowerCase();
		else gitError = `git ls-remote returned no commit for ${refArg}`;
	} catch (error) {
		if (signal?.aborted) throw error;
		gitError = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error));
	}
	if (commit === null && parsed.githubSlug !== null) {
		const refSegment = encodeURIComponent(parsed.ref ?? "HEAD");
		const timeout = AbortSignal.timeout(12e3);
		const combined = signal !== void 0 ? AbortSignal.any([signal, timeout]) : timeout;
		const res = await fetch(`https://api.github.com/repos/${encodeURIComponent(parsed.githubSlug.owner)}/${encodeURIComponent(parsed.githubSlug.repo)}/commits/${refSegment}`, {
			signal: combined,
			headers: {
				accept: "application/vnd.github+json",
				"user-agent": "oh-my-knowledge"
			}
		});
		if (!res.ok) throw new Error(gitError ?? `GitHub API returned HTTP ${res.status}`);
		const payload = await res.json();
		if (typeof payload.sha !== "string" || !FULL_SHA_RE.test(payload.sha)) throw new Error("GitHub API response did not include a valid commit SHA");
		commit = payload.sha.toLowerCase();
	}
	if (commit === null) throw new Error(gitError ?? "Could not resolve remote Git commit");
	const version = parsed.githubSlug !== null ? await fetchRemoteGithubPackageVersion(parsed.githubSlug, commit, signal) : null;
	return {
		commit,
		version
	};
}
/**
* Verify live Git transport reachability to `parsed.lsRemoteUrl` via non-interactive
* `git -c credential.helper= ls-remote` before removing an installed HMR bundle.
* Matches DSH's `checkGithubConnection` probe and enforces a stricter timeout (`DEFAULT_PREFLIGHT_GIT_TIMEOUT_MS`)
* so unstable/slow connections abort safely before uninstalling the running plugin.
* @param parsed - Normalized Git install spec.
* @param signal - Optional cancellation signal used before removal starts.
* @param timeoutMs - Optional reachability deadline in milliseconds (defaults to `DEFAULT_PREFLIGHT_GIT_TIMEOUT_MS`).
* @throws {Error} When `git ls-remote` fails with a network/timeout error, is aborted via `signal`, or prints no commit hash.
*/
async function verifyGitRepositoryReachable(parsed, signal, timeoutMs = DEFAULT_PREFLIGHT_GIT_TIMEOUT_MS) {
	try {
		const { stdout } = await execFileAsync("git", [
			"-c",
			"credential.helper=",
			"ls-remote",
			"--",
			parsed.lsRemoteUrl,
			"HEAD"
		], {
			timeout: timeoutMs,
			windowsHide: true,
			signal,
			env: buildScrubbedGitEnv()
		});
		const sha = stdout.split(/\r?\n/u).map((l) => l.trim()).find(Boolean)?.split(/\s+/u)[0];
		if (sha === void 0 || !FULL_SHA_RE.test(sha)) throw new Error(`git ls-remote returned no commit from ${sanitizeDiagnosticText(parsed.lsRemoteUrl)}`);
	} catch (error) {
		if (signal?.aborted) throw error;
		const stderr = typeof error?.stderr === "string" ? error.stderr : "";
		const message = error instanceof Error ? error.message : String(error);
		if (GIT_AUTH_REFUSAL_RE.test(`${message}\n${stderr}`)) return;
		throw error;
	}
}
function toAbortError(signal) {
	const reason = signal.reason;
	return reason instanceof Error ? reason : new DOMException("Aborted", "AbortError");
}
function defaultSleep(ms, signal) {
	if (signal?.aborted) return Promise.reject(toAbortError(signal));
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(toAbortError(signal));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
function abortableSleep(sleepFn, ms, signal) {
	if (signal.aborted) return Promise.reject(toAbortError(signal));
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			reject(toAbortError(signal));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		sleepFn(ms, signal).then(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, (error) => {
			signal.removeEventListener("abort", onAbort);
			reject(error);
		});
	});
}
function resolveVerifyGitReachable(deps) {
	if (deps.verifyGitReachable !== void 0) return deps.verifyGitReachable;
	const resolveHead = deps.resolveGitHead;
	if (resolveHead !== void 0) return async (parsed, signal) => {
		await resolveHead(parsed, signal);
	};
	return verifyGitRepositoryReachable;
}
function formatDelaySeconds(ms) {
	const seconds = ms / 1e3;
	return Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(1)}s`;
}
function isRetryableInstallFailure(result) {
	if (result.application !== "failed") return false;
	if (result.stage === "enable") return false;
	const code = result.error?.code;
	if (code !== void 0 && NON_RETRYABLE_ERROR_CODES.has(code)) return false;
	const pkgKind = result.packageResult?.kind;
	if (pkgKind !== void 0 && NON_RETRYABLE_PACKAGE_KINDS.has(pkgKind)) return false;
	if (result.failedAt === "spec-host" || result.failedAt === "registry") return true;
	if (result.packageResult?.timedOut === true) return true;
	if (pkgKind === "network" || pkgKind === "timeout") return true;
	const diagnostic = [result.error?.diagnostic ?? "", result.packageResult?.output ?? ""].join("\n");
	return TRANSIENT_NETWORK_DIAG_RE.test(diagnostic);
}
function matchesCachedIdentity(cached, identity) {
	if (cached.currentVersion !== identity.currentVersion) return false;
	if ((cached.currentCommit !== null ? cached.currentCommit.toLowerCase() : null) !== (identity.currentCommit !== null ? identity.currentCommit.toLowerCase() : null)) return false;
	if ((cached.sourceSpec ?? null) !== identity.sourceSpec) return false;
	if (identity.installed && cached.sourceKind === "unavailable") return false;
	if (!identity.installed && cached.sourceKind !== "unavailable" && cached.sourceKind !== "local") return false;
	return true;
}
async function isBundleInstalled(manager) {
	try {
		return (await manager.listBundles()).some((item) => item.name === PACKAGE_NAME && item.installed === true);
	} catch (_error) {
		return false;
	}
}
/**
* Host service that detects how `oh-my-knowledge` was installed (Git/GitHub, npm registry, or local path),
* checks for newer commits/versions with a 1-hour persisted cooldown cache, and orchestrates Host-authoritative
* self-updates through DSH's built-in `pluginManager` with scoped Cordis lifecycle cleanup and disk-backed status.
*/
var PluginUpdaterService = class {
	ctx;
	pluginVersion;
	statePath;
	backupDir;
	now;
	cooldownMs;
	resolveGitHead;
	verifyGitReachable;
	readLockfileCommit;
	createRollbackBackup;
	preflightRetryDelaysMs;
	retryDelaysMs;
	sleep;
	pluginAbort = new AbortController();
	activeChecks = /* @__PURE__ */ new Set();
	preRemovalJobs = /* @__PURE__ */ new Set();
	activeJob;
	startingUpdate;
	inflightCheck;
	memoryCache;
	persistQueue = Promise.resolve();
	constructor(ctx, deps) {
		this.ctx = ctx;
		this.pluginVersion = deps.pluginVersion;
		this.statePath = join(deps.storageDir, "update-state.json");
		const backupRoot = deps.cacheDir ?? join(deps.storageDir, "cache");
		this.backupDir = resolve(join(backupRoot, "rollback-backup", PACKAGE_NAME));
		this.now = deps.now ?? (() => Date.now());
		this.cooldownMs = deps.cooldownMs ?? 36e5;
		this.resolveGitHead = deps.resolveGitHead ?? defaultResolveGitHead;
		this.verifyGitReachable = resolveVerifyGitReachable(deps);
		this.readLockfileCommit = deps.readLockfileCommit ?? readInstalledGitCommitFromLockfile;
		this.createRollbackBackup = deps.createRollbackBackup ?? ((profileDir) => createLocalRollbackBackup(profileDir, this.backupDir));
		this.preflightRetryDelaysMs = deps.preflightRetryDelaysMs ?? DEFAULT_PREFLIGHT_RETRY_DELAYS_MS;
		this.retryDelaysMs = deps.retryDelaysMs ?? DEFAULT_INSTALL_RETRY_DELAYS_MS;
		this.sleep = deps.sleep ?? defaultSleep;
	}
	/**
	* Abort any in-flight update checks and pre-removal update preflights owned by this plugin instance,
	* then await child exit, timer cleanup, and final state persistence before returning.
	*/
	async dispose() {
		this.pluginAbort.abort();
		await Promise.allSettled([...this.activeChecks, ...this.preRemovalJobs]);
		await Promise.allSettled([this.persistQueue]);
	}
	getPluginManager() {
		const mgr = this.ctx.get("pluginManager");
		return mgr !== void 0 && typeof mgr.listBundles === "function" ? mgr : void 0;
	}
	getProfileDir() {
		const profile = this.ctx.get("profileContext");
		return typeof profile?.dir === "string" && profile.dir.trim() !== "" ? profile.dir : void 0;
	}
	hasHmr() {
		return this.ctx.get("hmr") !== void 0;
	}
	enqueuePersist(update) {
		const next = this.persistQueue.then(async () => {
			const prev = await readPersistedFile(this.statePath);
			await writePersistedFile(this.statePath, update(prev));
		}, async () => {
			const prev = await readPersistedFile(this.statePath);
			await writePersistedFile(this.statePath, update(prev));
		});
		this.persistQueue = next.then(() => void 0, () => void 0);
		return next;
	}
	async readProfileDepSpec(profileDir) {
		if (profileDir === void 0) return void 0;
		try {
			const raw = await readFile(join(profileDir, "package.json"), "utf8");
			const value = JSON.parse(raw).dependencies?.[PACKAGE_NAME];
			return typeof value === "string" && value.trim() !== "" ? value.trim() : void 0;
		} catch {
			return;
		}
	}
	async inspectInstallation() {
		const manager = this.getPluginManager();
		const profileDir = this.getProfileDir();
		let bundle;
		if (manager !== void 0) try {
			bundle = (await manager.listBundles()).find((item) => item.name === PACKAGE_NAME);
		} catch (_error) {
			bundle = void 0;
		}
		const rawSourceSpec = bundle?.source ?? await this.readProfileDepSpec(profileDir);
		const cleanSourceSpec = rawSourceSpec !== void 0 ? stripHttpUrlCredentials(rawSourceSpec) : void 0;
		const persisted = await readPersistedFile(this.statePath);
		const recoveredFromBackup = matchesManagedBackupSpec(cleanSourceSpec, persisted.rollbackOrigin) ? persisted.rollbackOrigin : void 0;
		const sourceSpec = recoveredFromBackup !== void 0 ? stripHttpUrlCredentials(recoveredFromBackup.sourceSpec) : cleanSourceSpec;
		const currentVersion = bundle?.version ?? this.pluginVersion;
		return {
			manager,
			profileDir,
			bundle,
			sourceSpec,
			recoveredFromBackup,
			currentVersion
		};
	}
	async readInstalledIdentity() {
		const { profileDir, bundle, sourceSpec, recoveredFromBackup, currentVersion } = await this.inspectInstallation();
		const parsedGit = sourceSpec !== void 0 ? parseGitInstallSpec(sourceSpec) : null;
		let currentCommit = null;
		if (parsedGit !== null || bundle?.update === "git") {
			const effectiveGit = parsedGit ?? parseGitInstallSpec(DEFAULT_GIT_REPO_URL);
			if (effectiveGit.pinnedCommit !== null) currentCommit = effectiveGit.pinnedCommit;
			else if (recoveredFromBackup?.commit !== void 0 && recoveredFromBackup.commit !== null) currentCommit = recoveredFromBackup.commit;
			else if (profileDir !== void 0) currentCommit = await this.readLockfileCommit(profileDir);
		}
		return {
			currentVersion,
			currentCommit,
			sourceSpec: sourceSpec ?? null,
			installed: bundle?.installed === true
		};
	}
	async clearPersistedCheckCache() {
		this.memoryCache = void 0;
		await this.enqueuePersist((prev) => ({
			version: 1,
			...prev.lastStatus !== void 0 ? { lastStatus: prev.lastStatus } : {},
			...prev.rollbackOrigin !== void 0 ? { rollbackOrigin: prev.rollbackOrigin } : {}
		}));
	}
	async readCachedCheck() {
		if (this.memoryCache !== void 0) return this.memoryCache;
		const persisted = await readPersistedFile(this.statePath);
		if (persisted.checkCache !== void 0) {
			this.memoryCache = persisted.checkCache;
			return persisted.checkCache;
		}
	}
	/**
	* Check whether a newer commit or release is available for `oh-my-knowledge`.
	* Reuses a 1-hour persisted cached result unless `force: true` is passed or the locally installed
	* version, Git commit, or source specification changed (e.g., after manual uninstall and reinstall).
	* @param options - Cache bypass and cancellation options.
	* @returns Current installation identity and remote update availability.
	*/
	async checkUpdate(options = {}) {
		this.pluginAbort.signal.throwIfAborted();
		const combinedSignal = options.signal !== void 0 ? AbortSignal.any([this.pluginAbort.signal, options.signal]) : this.pluginAbort.signal;
		combinedSignal.throwIfAborted();
		const force = options.force === true;
		const tracked = this.runCheckUpdate(force, combinedSignal);
		this.activeChecks.add(tracked);
		try {
			return await tracked;
		} finally {
			this.activeChecks.delete(tracked);
		}
	}
	async runCheckUpdate(force, combinedSignal) {
		if (!force) {
			const cached = await this.readCachedCheck();
			combinedSignal.throwIfAborted();
			if (cached !== void 0 && this.now() - cached.cachedAt < this.cooldownMs) {
				const currentIdentity = await this.readInstalledIdentity();
				combinedSignal.throwIfAborted();
				if (matchesCachedIdentity(cached.result, currentIdentity)) return {
					...cached.result,
					fromCache: true
				};
				await this.clearPersistedCheckCache();
				combinedSignal.throwIfAborted();
			}
			if (this.inflightCheck !== void 0) return await this.inflightCheck;
		}
		const run = this.performCheck(combinedSignal);
		if (!force) this.inflightCheck = run;
		try {
			const result = await run;
			if (!this.pluginAbort.signal.aborted) {
				if (result.error === null) {
					const entry = {
						result,
						cachedAt: this.now()
					};
					this.memoryCache = entry;
					await this.enqueuePersist((prev) => ({
						...prev,
						checkCache: entry
					}));
				} else {
					const cached = await this.readCachedCheck();
					if (cached !== void 0 && !matchesCachedIdentity(cached.result, {
						currentVersion: result.currentVersion,
						currentCommit: result.currentCommit,
						sourceSpec: result.sourceSpec,
						installed: result.sourceKind !== "unavailable"
					})) await this.clearPersistedCheckCache();
				}
			}
			return result;
		} finally {
			if (this.inflightCheck === run) this.inflightCheck = void 0;
		}
	}
	async performCheck(signal) {
		const checkedAt = this.now();
		const { manager, profileDir, bundle, sourceSpec, recoveredFromBackup, currentVersion } = await this.inspectInstallation();
		signal.throwIfAborted();
		if (recoveredFromBackup === void 0 && sourceSpec !== void 0 && isLocalPathSpec(sourceSpec)) return {
			packageName: PACKAGE_NAME,
			currentVersion,
			currentCommit: null,
			sourceKind: "local",
			sourceLabel: sourceSpec,
			sourceSpec,
			updateAvailable: false,
			canUpdate: false,
			latestVersion: currentVersion,
			latestCommit: null,
			targetSpec: null,
			checkedAt,
			fromCache: false,
			error: null
		};
		if (manager === void 0 || bundle === void 0 || !bundle.installed) return {
			packageName: PACKAGE_NAME,
			currentVersion,
			currentCommit: null,
			sourceKind: "unavailable",
			sourceLabel: sourceSpec ?? "",
			sourceSpec: sourceSpec ?? null,
			updateAvailable: false,
			canUpdate: false,
			latestVersion: null,
			latestCommit: null,
			targetSpec: null,
			checkedAt,
			fromCache: false,
			error: null
		};
		const parsedGit = sourceSpec !== void 0 ? parseGitInstallSpec(sourceSpec) : null;
		if (parsedGit !== null || bundle.update === "git") {
			const effectiveGit = parsedGit ?? parseGitInstallSpec(DEFAULT_GIT_REPO_URL);
			let currentCommit = null;
			if (effectiveGit.pinnedCommit !== null) currentCommit = effectiveGit.pinnedCommit;
			else if (recoveredFromBackup?.commit !== void 0 && recoveredFromBackup.commit !== null) currentCommit = recoveredFromBackup.commit;
			else if (profileDir !== void 0) currentCommit = await this.readLockfileCommit(profileDir);
			signal.throwIfAborted();
			try {
				const remote = await this.resolveGitHead(effectiveGit, signal);
				const commitDiffers = currentCommit !== null ? remote.commit.toLowerCase() !== currentCommit.toLowerCase() : remote.version !== null && compareSimpleSemver(remote.version, currentVersion) > 0;
				return {
					packageName: PACKAGE_NAME,
					currentVersion,
					currentCommit,
					sourceKind: "git",
					sourceLabel: effectiveGit.displayLabel,
					sourceSpec: effectiveGit.rawSpec,
					updateAvailable: commitDiffers,
					canUpdate: true,
					latestVersion: remote.version ?? currentVersion,
					latestCommit: remote.commit,
					targetSpec: buildPinnedGitSpec(effectiveGit, remote.commit),
					checkedAt,
					fromCache: false,
					error: null
				};
			} catch (error) {
				if (signal.aborted) throw error;
				return {
					packageName: PACKAGE_NAME,
					currentVersion,
					currentCommit,
					sourceKind: "git",
					sourceLabel: effectiveGit.displayLabel,
					sourceSpec: effectiveGit.rawSpec,
					updateAvailable: false,
					canUpdate: false,
					latestVersion: null,
					latestCommit: null,
					targetSpec: null,
					checkedAt,
					fromCache: false,
					error: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error))
				};
			}
		}
		if (typeof manager.listVersions === "function") try {
			const listed = await manager.listVersions(PACKAGE_NAME, void 0, signal);
			if (listed.status === "refused") return {
				packageName: PACKAGE_NAME,
				currentVersion,
				currentCommit: null,
				sourceKind: "registry",
				sourceLabel: sourceSpec ?? PACKAGE_NAME,
				sourceSpec: sourceSpec ?? null,
				updateAvailable: false,
				canUpdate: false,
				latestVersion: null,
				latestCommit: null,
				targetSpec: null,
				checkedAt,
				fromCache: false,
				error: sanitizeDiagnosticText(listed.reason)
			};
			const candidate = listed.versions.find((item) => item.prerelease !== true && item.bundle !== false && item.incompatible === void 0);
			return {
				packageName: PACKAGE_NAME,
				currentVersion,
				currentCommit: null,
				sourceKind: "registry",
				sourceLabel: PACKAGE_NAME,
				sourceSpec: sourceSpec ?? null,
				updateAvailable: candidate !== void 0,
				canUpdate: candidate !== void 0,
				latestVersion: candidate?.version ?? currentVersion,
				latestCommit: null,
				targetSpec: candidate !== void 0 ? `${PACKAGE_NAME}@${candidate.version}` : null,
				checkedAt,
				fromCache: false,
				error: null
			};
		} catch (error) {
			if (signal.aborted) throw error;
			return {
				packageName: PACKAGE_NAME,
				currentVersion,
				currentCommit: null,
				sourceKind: "registry",
				sourceLabel: PACKAGE_NAME,
				sourceSpec: sourceSpec ?? null,
				updateAvailable: false,
				canUpdate: false,
				latestVersion: null,
				latestCommit: null,
				targetSpec: null,
				checkedAt,
				fromCache: false,
				error: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error))
			};
		}
		return {
			packageName: PACKAGE_NAME,
			currentVersion,
			currentCommit: null,
			sourceKind: "unavailable",
			sourceLabel: sourceSpec ?? "",
			sourceSpec: sourceSpec ?? null,
			updateAvailable: false,
			canUpdate: false,
			latestVersion: null,
			latestCommit: null,
			targetSpec: null,
			checkedAt,
			fromCache: false,
			error: null
		};
	}
	/** Return the current or most recent self-update status (reading instance live state or persisted record). */
	async getStatus() {
		if (this.activeJob !== void 0) return cloneJobStatus(this.activeJob);
		const persisted = await readPersistedFile(this.statePath);
		if (persisted.lastStatus !== void 0) return persisted.lastStatus;
		return {
			running: false,
			step: "idle",
			sourceKind: "unavailable",
			fromVersion: this.pluginVersion,
			fromCommit: null,
			toVersion: null,
			toCommit: null,
			logs: [],
			restartRequired: false,
			restoredPrevious: false,
			error: null,
			startedAt: null,
			finishedAt: null
		};
	}
	/**
	* Start a Host-authoritative self-update via DSH's `pluginManager`.
	* Target specs and versions are always resolved directly by the Host from the installed bundle's origin
	* rather than trusted from client RPC arguments.
	*/
	async startUpdate() {
		this.pluginAbort.signal.throwIfAborted();
		if (this.activeJob !== void 0 && this.activeJob.running) return cloneJobStatus(this.activeJob);
		if (this.startingUpdate !== void 0) return await this.startingUpdate;
		const starting = this.startUpdateOnce();
		this.startingUpdate = starting;
		try {
			return await starting;
		} finally {
			if (this.startingUpdate === starting) this.startingUpdate = void 0;
		}
	}
	async startUpdateOnce() {
		let check = await this.checkUpdate({ force: false });
		if (check.error !== null || check.sourceKind !== "local" && check.sourceKind !== "unavailable" && !check.canUpdate) check = await this.checkUpdate({ force: true });
		this.pluginAbort.signal.throwIfAborted();
		const manager = this.getPluginManager();
		if (manager === void 0 || check.sourceKind === "unavailable" || check.sourceKind === "local") {
			const failedState = {
				running: false,
				step: "failed",
				sourceKind: check.sourceKind,
				fromVersion: check.currentVersion,
				fromCommit: check.currentCommit,
				toVersion: null,
				toCommit: null,
				logs: [],
				restartRequired: false,
				restoredPrevious: false,
				error: check.sourceKind === "local" ? "Local path installation cannot be updated remotely." : "DSH pluginManager service is unavailable in this environment.",
				startedAt: this.now(),
				finishedAt: this.now()
			};
			await this.enqueuePersist((prev) => ({
				...prev,
				lastStatus: failedState
			}));
			return failedState;
		}
		const targetSpec = check.targetSpec;
		const targetVersion = check.latestVersion;
		const targetCommit = check.latestCommit;
		if (check.sourceKind === "git" && targetSpec === null) {
			const failedState = {
				running: false,
				step: "failed",
				sourceKind: "git",
				fromVersion: check.currentVersion,
				fromCommit: check.currentCommit,
				toVersion: targetVersion,
				toCommit: targetCommit,
				logs: [],
				restartRequired: false,
				restoredPrevious: false,
				error: check.error ?? "No target Git commit was resolved for update.",
				startedAt: this.now(),
				finishedAt: this.now()
			};
			await this.enqueuePersist((prev) => ({
				...prev,
				lastStatus: failedState
			}));
			return failedState;
		}
		if (check.sourceKind === "registry" && (!targetVersion || targetVersion === check.currentVersion)) {
			const failedState = {
				running: false,
				step: "failed",
				sourceKind: "registry",
				fromVersion: check.currentVersion,
				fromCommit: null,
				toVersion: targetVersion,
				toCommit: null,
				logs: [],
				restartRequired: false,
				restoredPrevious: false,
				error: check.error ?? "No newer registry version is available.",
				startedAt: this.now(),
				finishedAt: this.now()
			};
			await this.enqueuePersist((prev) => ({
				...prev,
				lastStatus: failedState
			}));
			return failedState;
		}
		const state = {
			running: true,
			step: "checking",
			sourceKind: check.sourceKind,
			fromVersion: check.currentVersion,
			fromCommit: check.currentCommit,
			toVersion: targetVersion,
			toCommit: targetCommit,
			logs: [],
			restartRequired: false,
			restoredPrevious: false,
			error: null,
			startedAt: this.now(),
			finishedAt: null
		};
		this.pluginAbort.signal.throwIfAborted();
		this.activeJob = state;
		const clearActiveJob = () => {
			if (this.activeJob === state) this.activeJob = void 0;
		};
		const hasHmr = this.hasHmr();
		const profileDir = this.getProfileDir();
		const nowFn = this.now;
		const enqueuePersist = (update) => this.enqueuePersist(update);
		const rollbackSpec = (() => {
			if (check.sourceKind !== "git") return check.sourceSpec;
			if (check.sourceSpec !== null && check.currentCommit !== null) {
				const parsed = parseGitInstallSpec(check.sourceSpec);
				if (parsed !== null) return buildPinnedGitSpec(parsed, check.currentCommit);
			}
			return check.sourceSpec ?? DEFAULT_GIT_REPO_URL;
		})();
		this.memoryCache = void 0;
		const preRemovalGate = Promise.withResolvers();
		let preRemovalReleased = false;
		const releasePreRemovalHold = () => {
			if (preRemovalReleased) return;
			preRemovalReleased = true;
			this.preRemovalJobs.delete(preRemovalGate.promise);
			preRemovalGate.resolve();
		};
		this.preRemovalJobs.add(preRemovalGate.promise);
		runScopedUpdate({
			state,
			manager,
			hasHmr,
			profileDir,
			ctx: this.ctx,
			preflightSignal: this.pluginAbort.signal,
			verifyGitReachable: this.verifyGitReachable,
			createRollbackBackup: this.createRollbackBackup,
			preflightRetryDelaysMs: this.preflightRetryDelaysMs,
			retryDelaysMs: this.retryDelaysMs,
			sleepFn: this.sleep,
			releasePreRemovalHold,
			clearActiveJob,
			enqueuePersist,
			nowFn,
			targetSpec,
			targetVersion,
			rollbackSpec
		});
		return cloneJobStatus(state);
	}
};
async function runScopedUpdate(params) {
	const { state, manager, hasHmr, profileDir, ctx, preflightSignal, verifyGitReachable, createRollbackBackup, preflightRetryDelaysMs, retryDelaysMs, sleepFn, releasePreRemovalHold, clearActiveJob, enqueuePersist, nowFn, targetSpec, targetVersion, rollbackSpec } = params;
	let rollbackOriginUpdate;
	const persistState = (clearCheckCache = false, overrides) => {
		const snapshot = {
			...cloneJobStatus(state),
			...overrides
		};
		return enqueuePersist((prev) => {
			let nextOrigin = prev.rollbackOrigin;
			if (rollbackOriginUpdate === null) nextOrigin = void 0;
			else if (rollbackOriginUpdate !== void 0) nextOrigin = rollbackOriginUpdate;
			return {
				version: 1,
				...!clearCheckCache && prev.checkCache !== void 0 ? { checkCache: prev.checkCache } : {},
				...nextOrigin !== void 0 ? { rollbackOrigin: nextOrigin } : {},
				lastStatus: snapshot
			};
		});
	};
	const disposeObserverEffect = ctx.effect(() => {
		const offLog = ctx.on("plugin-manager/install-log", ((chunk) => {
			if (typeof chunk?.text === "string") appendLog(state, chunk.text);
		}), { global: true });
		return () => {
			offLog();
		};
	}, "oh-my-knowledge: self-update observer");
	let clearCacheOnFinish = false;
	let localBackupDir = null;
	let keepLocalBackupOnExit = false;
	let removedBundle = false;
	try {
		if (state.sourceKind === "registry" && targetVersion !== null && typeof manager.updateBundle === "function") {
			preflightSignal.throwIfAborted();
			state.step = "installing";
			appendLog(state, `Updating ${PACKAGE_NAME} from ${state.fromVersion} to ${targetVersion}...`);
			await persistState(true);
			preflightSignal.throwIfAborted();
			if (hasHmr) releasePreRemovalHold();
			const res = await manager.updateBundle(PACKAGE_NAME, targetVersion);
			const outcome = res.result?.application;
			if (outcome === "applied") {
				state.step = "completed";
				state.restartRequired = false;
				clearCacheOnFinish = true;
				rollbackOriginUpdate = null;
				appendLog(state, `Updated to ${targetVersion}.`);
			} else if (outcome === "restart-required") {
				state.step = "restart-required";
				state.restartRequired = true;
				clearCacheOnFinish = true;
				rollbackOriginUpdate = null;
				appendLog(state, `Installed ${targetVersion}; restart DSH to activate.`);
			} else {
				state.restoredPrevious = res.restore?.application === "applied" || res.restore?.application === "restart-required";
				state.step = "failed";
				state.error = formatChangeError(res.result, "Registry plugin update failed.");
				appendLog(state, `Update failed: ${state.error}`);
			}
			return;
		}
		const installBundleFn = manager.installBundle;
		if (targetSpec === null || typeof installBundleFn !== "function") {
			state.step = "failed";
			state.error = "DSH pluginManager.installBundle is unavailable.";
			return;
		}
		const invokeInstallBundle = async (spec) => {
			try {
				return await installBundleFn(spec, { enabled: true });
			} catch (error) {
				return {
					application: "failed",
					stage: "install",
					error: {
						code: "operation-error",
						diagnostic: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error))
					}
				};
			}
		};
		let tracksRemoval = false;
		const detectedExternalReinstall = async () => {
			if (!tracksRemoval) return false;
			return await isBundleInstalled(manager);
		};
		const installWithRetry = async (spec, label, delays = retryDelaysMs) => {
			const totalAttempts = 1 + delays.length;
			let lastResult = {
				application: "failed",
				stage: "install"
			};
			for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
				if (attempt > 0 && await detectedExternalReinstall()) return {
					result: lastResult,
					externalReinstall: true
				};
				lastResult = await invokeInstallBundle(spec);
				if (lastResult.application === "applied" || lastResult.application === "restart-required") return {
					result: lastResult,
					externalReinstall: false
				};
				if (lastResult.error?.code === "already-installed") return {
					result: lastResult,
					externalReinstall: true
				};
				const delayMs = delays[attempt];
				if (delayMs !== void 0 && isRetryableInstallFailure(lastResult)) {
					const reason = formatChangeError(lastResult, "transient network error");
					appendLog(state, `${label} attempt ${attempt + 1}/${totalAttempts} hit a transient network/timeout error (${reason}); retrying in ${formatDelaySeconds(delayMs)}...`);
					persistState(true);
					await sleepFn(delayMs);
					continue;
				}
				return {
					result: lastResult,
					externalReinstall: false
				};
			}
			return {
				result: lastResult,
				externalReinstall: false
			};
		};
		if (hasHmr && typeof manager.removeBundle === "function") {
			if (state.sourceKind === "git") {
				const parsedTarget = parseGitInstallSpec(targetSpec);
				if (parsedTarget === null) {
					state.step = "failed";
					state.error = `Invalid Git update target specification: ${sanitizeDiagnosticText(targetSpec)}`;
					appendLog(state, state.error);
					return;
				}
				state.step = "checking";
				appendLog(state, `Verifying Git repository connectivity (${parsedTarget.displayLabel}) before removing current version...`);
				await persistState();
				const totalPreflightAttempts = 1 + preflightRetryDelaysMs.length;
				let preflightError = null;
				for (let attempt = 0; attempt < totalPreflightAttempts; attempt += 1) {
					preflightSignal.throwIfAborted();
					try {
						await verifyGitReachable(parsedTarget, preflightSignal);
						preflightError = null;
						break;
					} catch (error) {
						if (preflightSignal.aborted) throw error;
						preflightError = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)).trim();
						const delayMs = preflightRetryDelaysMs[attempt];
						if (delayMs !== void 0) {
							appendLog(state, `Git connectivity check ${attempt + 1}/${totalPreflightAttempts} failed (${preflightError}); retrying in ${formatDelaySeconds(delayMs)}...`);
							persistState();
							await abortableSleep(sleepFn, delayMs, preflightSignal);
						}
					}
				}
				if (preflightError !== null) {
					state.step = "failed";
					state.error = preflightError;
					appendLog(state, `Aborted before uninstall because Git repository is unreachable: ${preflightError}`);
					return;
				}
				if (profileDir !== void 0) {
					preflightSignal.throwIfAborted();
					localBackupDir = await createRollbackBackup(profileDir);
					preflightSignal.throwIfAborted();
				}
			}
			preflightSignal.throwIfAborted();
			state.step = "removing";
			appendLog(state, `Removing installed ${PACKAGE_NAME} before installing update...`);
			await persistState(true);
			preflightSignal.throwIfAborted();
			releasePreRemovalHold();
			const removed = await manager.removeBundle(PACKAGE_NAME);
			if (removed.application === "failed" || removed.application === "cancelled") {
				state.step = "failed";
				state.error = formatChangeError(removed, "Failed to remove existing plugin before updating.");
				appendLog(state, `Removal failed: ${state.error}`);
				return;
			}
			removedBundle = true;
			tracksRemoval = !await isBundleInstalled(manager);
			state.step = "installing";
			appendLog(state, `Installing ${targetSpec}...`);
			await persistState(true);
			const installAttempt = await installWithRetry(targetSpec, "Install");
			if (installAttempt.externalReinstall) {
				state.step = "completed";
				state.restartRequired = false;
				state.error = null;
				clearCacheOnFinish = true;
				rollbackOriginUpdate = null;
				appendLog(state, `Detected external installation of ${PACKAGE_NAME}; stopped background update retries.`);
				return;
			}
			const installed = installAttempt.result;
			if (installed.application === "applied") {
				state.step = "completed";
				state.restartRequired = false;
				clearCacheOnFinish = true;
				rollbackOriginUpdate = null;
				appendLog(state, "Update installed and reloaded.");
				return;
			}
			if (installed.application === "restart-required") {
				state.step = "restart-required";
				state.restartRequired = true;
				clearCacheOnFinish = true;
				rollbackOriginUpdate = null;
				appendLog(state, "Update installed; restart DSH to activate.");
				return;
			}
			const installError = formatChangeError(installed, "Failed to install updated plugin.");
			appendLog(state, `Install failed: ${installError}`);
			if (installed.stage !== "enable" && await detectedExternalReinstall()) {
				state.step = "completed";
				state.restartRequired = false;
				state.error = null;
				clearCacheOnFinish = true;
				rollbackOriginUpdate = null;
				appendLog(state, `Detected external installation of ${PACKAGE_NAME}; skipped rollback.`);
				return;
			}
			state.step = "restoring";
			await persistState(true);
			if (installed.stage === "enable") {
				appendLog(state, "Removing partially installed update before rollback...");
				await manager.removeBundle(PACKAGE_NAME).catch(() => void 0);
				tracksRemoval = !await isBundleInstalled(manager);
			}
			let restoredOk = false;
			if (rollbackSpec !== null) {
				appendLog(state, `Restoring previous version (${rollbackSpec})...`);
				const restoreAttempt = await installWithRetry(rollbackSpec, "Restore");
				if (restoreAttempt.externalReinstall) {
					state.step = "completed";
					state.restartRequired = false;
					state.error = null;
					clearCacheOnFinish = true;
					rollbackOriginUpdate = null;
					appendLog(state, `Detected external installation of ${PACKAGE_NAME}; stopped background rollback.`);
					return;
				}
				restoredOk = restoreAttempt.result.application === "applied" || restoreAttempt.result.application === "restart-required";
			}
			if (!restoredOk && localBackupDir !== null) {
				if (await detectedExternalReinstall()) {
					state.step = "completed";
					state.restartRequired = false;
					state.error = null;
					clearCacheOnFinish = true;
					rollbackOriginUpdate = null;
					appendLog(state, `Detected external installation of ${PACKAGE_NAME}; skipped offline backup restore.`);
					return;
				}
				appendLog(state, "Remote rollback failed; restoring previous version from local offline backup...");
				rollbackOriginUpdate = {
					backupDir: localBackupDir,
					sourceSpec: stripHttpUrlCredentials(rollbackSpec ?? targetSpec),
					commit: state.fromCommit
				};
				await persistState(true);
				const offlineRes = await invokeInstallBundle(`file:${localBackupDir}`);
				restoredOk = offlineRes.application === "applied" || offlineRes.application === "restart-required";
				if (restoredOk) {
					keepLocalBackupOnExit = true;
					clearCacheOnFinish = true;
					appendLog(state, "Previous version restored from local offline backup; Git update source preserved.");
				} else rollbackOriginUpdate = null;
			}
			state.restoredPrevious = restoredOk;
			if (!keepLocalBackupOnExit) appendLog(state, state.restoredPrevious ? "Previous version restored." : "Could not automatically restore previous version.");
			state.step = "failed";
			state.error = installError;
			return;
		}
		preflightSignal.throwIfAborted();
		state.step = "installing";
		appendLog(state, `Installing ${targetSpec}...`);
		await persistState(true);
		preflightSignal.throwIfAborted();
		const installed = (await installWithRetry(targetSpec, "Install")).result;
		if (installed.application === "applied") {
			state.step = "completed";
			state.restartRequired = false;
			clearCacheOnFinish = true;
			rollbackOriginUpdate = null;
			appendLog(state, "Update installed.");
		} else if (installed.application === "restart-required") {
			state.step = "restart-required";
			state.restartRequired = true;
			clearCacheOnFinish = true;
			rollbackOriginUpdate = null;
			appendLog(state, "Update installed; restart DSH to activate.");
		} else {
			state.step = "failed";
			state.error = formatChangeError(installed, "Failed to install updated plugin.");
			appendLog(state, `Install failed: ${state.error}`);
		}
	} catch (error) {
		state.step = "failed";
		state.error = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error));
		appendLog(state, `Unexpected error: ${state.error}`);
	} finally {
		if (localBackupDir !== null && removedBundle && !keepLocalBackupOnExit) await rm(localBackupDir, {
			recursive: true,
			force: true
		}).catch(() => void 0);
		const finishedAt = nowFn();
		state.finishedAt = finishedAt;
		await persistState(clearCacheOnFinish, {
			running: false,
			finishedAt
		});
		state.running = false;
		disposeObserverEffect();
		clearActiveJob();
		releasePreRemovalHold();
	}
}
// src/shared/markdown-utils.ts
const CJK_CHAR_PATTERN = "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]";
const NON_CJK_WORD_CHAR = `(?:(?!${CJK_CHAR_PATTERN})[\\p{L}\\p{N}])`;
const MARKDOWN_WORD_TOKEN_RE = new RegExp(`${CJK_CHAR_PATTERN}|${NON_CJK_WORD_CHAR}+(?:['’]${NON_CJK_WORD_CHAR}+)*`, "gu");
/**
* Count writing words and physical source lines for a Markdown document.
* Words are counted on the Markdown body after stripping valid leading YAML frontmatter, counting each CJK
* character as 1 word and each contiguous non-CJK alphanumeric run as 1 word while ignoring whitespace and punctuation.
* Lines count raw source lines (0 when empty) so the total matches Mirror editor and AI tool line numbers.
* @param source - raw Markdown file content.
* @returns writing word count and raw source line count.
*/
function countMarkdownStats(source) {
	if (source === "") return {
		words: 0,
		lines: 0
	};
	const normalized = source.replace(/\r\n/g, "\n");
	const lines = normalized.split("\n").length;
	const { body } = parseFrontmatter(normalized);
	let words = 0;
	for (const _ of body.matchAll(MARKDOWN_WORD_TOKEN_RE)) words += 1;
	return {
		words,
		lines
	};
}
/**
* Split leading YAML frontmatter (`--- ... ---`) from a Markdown document without mutating the body.
* Invalid YAML leaves the original document intact as body text.
* @param source - raw Markdown file content.
* @returns parsed frontmatter fields (when valid mapping) and remaining body.
*/
function parseFrontmatter(source) {
	const normalized = source.replace(/\r\n/g, "\n");
	if (!normalized.startsWith("---\n")) return {
		frontmatter: null,
		rawFrontmatter: null,
		rawEnvelope: "",
		body: source,
		bodyStartLine: 1
	};
	const lines = normalized.split("\n");
	let closeIndex = -1;
	for (let i = 1; i < lines.length; i += 1) {
		const trimmed = lines[i]?.trim();
		if (trimmed === "---" || trimmed === "...") {
			closeIndex = i;
			break;
		}
	}
	if (closeIndex < 0) return {
		frontmatter: null,
		rawFrontmatter: null,
		rawEnvelope: "",
		body: source,
		bodyStartLine: 1
	};
	const rawFrontmatter = lines.slice(1, closeIndex).join("\n");
	try {
		const loaded = yaml.load(rawFrontmatter);
		if (typeof loaded !== "object" || loaded === null || Array.isArray(loaded)) return {
			frontmatter: null,
			rawFrontmatter: null,
			rawEnvelope: "",
			body: source,
			bodyStartLine: 1
		};
		return {
			frontmatter: loaded,
			rawFrontmatter,
			rawEnvelope: `${lines.slice(0, closeIndex + 1).join("\n")}\n`,
			body: lines.slice(closeIndex + 1).join("\n"),
			bodyStartLine: closeIndex + 2
		};
	} catch {
		return {
			frontmatter: null,
			rawFrontmatter: null,
			rawEnvelope: "",
			body: source,
			bodyStartLine: 1
		};
	}
}
/**
* Extract ATX headings (`#` through `######`) from Markdown while ignoring fenced code blocks and YAML frontmatter.
* @param source - raw Markdown text.
* @returns ordered list of headings with 1-based source line numbers.
*/
function extractHeadings(source) {
	const { body, bodyStartLine } = parseFrontmatter(source);
	const lines = body.replace(/\r\n/g, "\n").split("\n");
	const headings = [];
	let inFence = false;
	let fenceChar = "";
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		const fenceMatch = /^\s*(```+|~~~+)/.exec(line);
		if (fenceMatch !== null) {
			const marker = fenceMatch[1][0];
			if (!inFence) {
				inFence = true;
				fenceChar = marker;
			} else if (marker === fenceChar) {
				inFence = false;
				fenceChar = "";
			}
			continue;
		}
		if (inFence) continue;
		const headingMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
		if (headingMatch !== null) {
			const level = headingMatch[1].length;
			const text = headingMatch[2].trim();
			const slug = text.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").trim().replace(/\s+/g, "-");
			headings.push({
				level,
				text,
				line: bodyStartLine + i,
				slug: slug || `heading-${bodyStartLine + i}`
			});
		}
	}
	return headings;
}
// src/host/version-store.ts
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const VERSION_ID_RE = /^ver_[0-9a-f]{12}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const BLOB_FILE_RE = /^[0-9a-f]{64}\.(gz|bin)$/;
const VALID_VERSION_SOURCES = /* @__PURE__ */ new Set([
	"auto-save",
	"manual-save",
	"snapshot",
	"ai-edit",
	"upload-overwrite",
	"pre-restore"
]);
function isValidBlobFilename(name) {
	return BLOB_FILE_RE.test(name);
}
function toPublicEntry(stored) {
	return {
		versionId: stored.versionId,
		hash: stored.hash,
		size: stored.size,
		encoding: stored.encoding,
		createdAt: stored.createdAt,
		source: stored.source,
		...stored.words !== void 0 ? { words: stored.words } : {},
		...stored.lines !== void 0 ? { lines: stored.lines } : {},
		...stored.label !== void 0 ? { label: stored.label } : {}
	};
}
function normalizeDocPathOrThrow(raw) {
	try {
		return normalizeRelativePath(raw);
	} catch (error) {
		throw new KbError("kb/path-outside-root", error instanceof Error ? error.message : String(error), { path: raw }, { cause: error });
	}
}
function matchesPathOrDescendant(candidate, prefix) {
	return candidate === prefix || candidate.startsWith(`${prefix}/`);
}
function rewritePathPrefix(candidate, fromPrefix, toPrefix) {
	if (candidate === fromPrefix) return toPrefix;
	if (candidate.startsWith(`${fromPrefix}/`)) return `${toPrefix}${candidate.slice(fromPrefix.length)}`;
	return candidate;
}
function detectEncoding(docPath, bytes) {
	if (isMarkdownPath(docPath)) return {
		encoding: "utf8",
		text: Buffer.from(bytes).toString("utf8")
	};
	if (!isKnownBinaryExtension(docPath) && !hasBinaryNulByte(bytes)) {
		const decoded = Buffer.from(bytes).toString("utf8");
		if (Buffer.from(decoded, "utf8").equals(bytes)) return {
			encoding: "utf8",
			text: decoded
		};
	}
	return {
		encoding: "binary",
		text: null
	};
}
function resolveDownloadMimeType(relPath, encoding) {
	if (isMarkdownPath(relPath)) return "text/markdown; charset=utf-8";
	const sourceMime = sourceMimeTypeForPath(relPath);
	if (sourceMime !== void 0) return sourceMime;
	const imageMime = imageMimeTypeForPath(relPath);
	if (imageMime !== void 0) return imageMime;
	if (encoding === "utf8") return "text/plain; charset=utf-8";
	return "application/octet-stream";
}
function sha256Hex(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}
function collectReferencedBlobs(index) {
	const referenced = /* @__PURE__ */ new Set();
	for (const files of Object.values(index.byKb)) for (const entries of Object.values(files)) for (const entry of entries) if (isValidBlobFilename(entry.blobFile)) referenced.add(entry.blobFile);
	return referenced;
}
function normalizePersistedEntry(raw) {
	if (typeof raw !== "object" || raw === null) return null;
	const rec = raw;
	if (typeof rec.versionId !== "string" || !VERSION_ID_RE.test(rec.versionId) || typeof rec.hash !== "string" || !SHA256_HEX_RE.test(rec.hash) || typeof rec.size !== "number" || !Number.isInteger(rec.size) || rec.size < 0 || rec.encoding !== "utf8" && rec.encoding !== "binary" || typeof rec.createdAt !== "number" || !Number.isFinite(rec.createdAt) || typeof rec.source !== "string" || !VALID_VERSION_SOURCES.has(rec.source) || typeof rec.blobFile !== "string" || !isValidBlobFilename(rec.blobFile)) return null;
	const source = rec.source;
	return {
		versionId: rec.versionId,
		hash: rec.hash,
		size: rec.size,
		encoding: rec.encoding,
		createdAt: Math.trunc(rec.createdAt),
		source,
		blobFile: rec.blobFile,
		...typeof rec.words === "number" && Number.isInteger(rec.words) && rec.words >= 0 ? { words: rec.words } : {},
		...typeof rec.lines === "number" && Number.isInteger(rec.lines) && rec.lines >= 0 ? { lines: rec.lines } : {},
		...typeof rec.label === "string" && rec.label.length > 0 ? { label: rec.label.slice(0, 120) } : {}
	};
}
/**
* Pure-Node content-addressed per-file version history store.
* Persists version manifests and deduplicated blobs outside user knowledge base directories
* (default `$DSH_HOME/storage/oh-my-knowledge/versions/` or a user-configured path) with cross-process file locking,
* configurable per-file retention (default 5), auto-save coalescing, and automatic orphan blob garbage collection.
*/
var FileVersionStore = class {
	options;
	writeQueue = Promise.resolve();
	disposed = false;
	nowFn;
	constructor(options) {
		this.options = options;
		this.nowFn = options.now ?? (() => Date.now());
	}
	/** Stop admitting new mutations and wait for any in-flight version store operations to settle. */
	async dispose() {
		this.disposed = true;
		await this.writeQueue;
	}
	enqueue(fn) {
		const next = this.writeQueue.then(fn, fn);
		this.writeQueue = next.then(() => void 0, () => void 0);
		return next;
	}
	async resolveRuntimeLimits() {
		const [versionsDir, rawMax] = await Promise.all([this.options.getVersionsDir(), this.options.getMaxVersions()]);
		return {
			versionsDir,
			maxVersions: Math.max(1, Math.min(100, Math.trunc(rawMax)))
		};
	}
	async readIndex(indexPath) {
		let raw;
		try {
			raw = await readFile(indexPath, "utf8");
		} catch (error) {
			if (error.code === "ENOENT") return {
				version: 1,
				byKb: {}
			};
			throw error;
		}
		let parsed;
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			throw new KbError("kb/bad-request", "Unsupported or damaged file version index", {}, { cause: error });
		}
		if (parsed.version !== 1 || typeof parsed.byKb !== "object" || parsed.byKb === null) throw new KbError("kb/bad-request", "Unsupported or damaged file version index");
		const byKb = {};
		for (const [kbKey, files] of Object.entries(parsed.byKb)) {
			if (typeof files !== "object" || files === null) continue;
			const normalizedFiles = {};
			for (const [rawPath, entries] of Object.entries(files)) {
				if (!Array.isArray(entries)) continue;
				let docPath;
				try {
					docPath = normalizeRelativePath(rawPath);
				} catch (_malformedPath) {
					continue;
				}
				const valid = entries.map(normalizePersistedEntry).filter((item) => item !== null);
				if (valid.length > 0) normalizedFiles[docPath] = valid;
			}
			if (Object.keys(normalizedFiles).length > 0) byKb[kbKey] = normalizedFiles;
		}
		return {
			version: 1,
			byKb
		};
	}
	async writeIndex(indexPath, index) {
		await atomicWriteFile(indexPath, JSON.stringify(index, null, 2) + "\n");
	}
	async withLockedIndex(versionsDir, fn) {
		const indexPath = join(versionsDir, "index.json");
		const blobsDir = join(versionsDir, "blobs");
		await ensureDirectory(versionsDir);
		return await withFileLock(indexPath, async () => {
			const index = await this.readIndex(indexPath);
			return await fn({
				indexPath,
				blobsDir,
				index
			});
		});
	}
	async gcOrphanBlobs(blobsDir, candidates, index) {
		const referenced = collectReferencedBlobs(index);
		for (const blobFile of candidates) {
			if (!isValidBlobFilename(blobFile) || referenced.has(blobFile)) continue;
			try {
				await rm(join(blobsDir, blobFile), { force: true });
			} catch (_blobCleanupFailed) {}
		}
	}
	async writeBlobIfAbsent(blobsDir, blobFile, encoding, rawBytes) {
		const blobPath = join(blobsDir, blobFile);
		try {
			await stat(blobPath);
			return false;
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		await ensureDirectory(blobsDir);
		await atomicWriteFile(blobPath, encoding === "utf8" ? await gzipAsync(rawBytes) : rawBytes);
		return true;
	}
	async readBlobBytes(blobsDir, entry) {
		if (!isValidBlobFilename(entry.blobFile)) throw new KbError("version/not-found", `Invalid snapshot blob reference for version "${entry.versionId}"`);
		const blobPath = join(blobsDir, entry.blobFile);
		let diskBytes;
		try {
			diskBytes = await readFile(blobPath);
		} catch (error) {
			if (error.code === "ENOENT") throw new KbError("version/not-found", `Snapshot content is missing for version "${entry.versionId}"`, { versionId: entry.versionId });
			throw error;
		}
		if (entry.encoding === "utf8") return await gunzipAsync(diskBytes);
		return diskBytes;
	}
	/**
	* Capture a historical version snapshot for a file, enforcing SHA-256 deduplication,
	* auto-save coalescing, max per-file version retention, and orphan blob garbage collection.
	* Returns `null` when disposed, skipped by auto-save coalescing, or skipped due to non-strict size limit.
	* @param input - target KB, relative path, file bytes, capture source, and optional label.
	* @returns created or deduplicated version entry, or `null` when skipped.
	*/
	captureSnapshot(input) {
		if (this.disposed) return Promise.resolve(null);
		let docPath;
		try {
			docPath = normalizeDocPathOrThrow(input.path);
		} catch (error) {
			return Promise.reject(error);
		}
		if (input.bytes.byteLength > this.options.maxFileBytes) {
			if (input.strictSizeLimit) return Promise.reject(new KbError("version/too-large", `File exceeds version snapshot limit of ${this.options.maxFileBytes} bytes`, {
				size: input.bytes.byteLength,
				maxBytes: this.options.maxFileBytes
			}));
			return Promise.resolve(null);
		}
		return this.enqueue(async () => {
			if (this.disposed) return null;
			const { versionsDir, maxVersions } = await this.resolveRuntimeLimits();
			if (this.disposed) return null;
			const hash = sha256Hex(input.bytes);
			const { encoding, text } = detectEncoding(docPath, input.bytes);
			const blobFile = `${hash}.${encoding === "utf8" ? "gz" : "bin"}`;
			const now = this.nowFn();
			const mdStats = text !== null && isMarkdownPath(docPath) ? countMarkdownStats(text) : void 0;
			return await this.withLockedIndex(versionsDir, async ({ indexPath, blobsDir, index }) => {
				const kbFiles = index.byKb[input.kbId] ?? {};
				const existing = kbFiles[docPath] ?? [];
				const latest = existing[0];
				if (latest !== void 0 && latest.hash === hash) return {
					entry: toPublicEntry(latest),
					created: false
				};
				if (input.source === "auto-save" && latest !== void 0 && latest.source === "auto-save" && this.options.autoCoalesceMs > 0 && now - latest.createdAt < this.options.autoCoalesceMs) return null;
				const createdNewBlob = await this.writeBlobIfAbsent(blobsDir, blobFile, encoding, input.bytes);
				const trimmedLabel = input.label?.trim();
				const entry = {
					versionId: `ver_${randomBytes(6).toString("hex")}`,
					hash,
					size: input.bytes.byteLength,
					encoding,
					createdAt: now,
					source: input.source,
					blobFile,
					...mdStats !== void 0 ? {
						words: mdStats.words,
						lines: mdStats.lines
					} : {},
					...trimmedLabel && trimmedLabel.length > 0 ? { label: trimmedLabel.slice(0, 120) } : {}
				};
				const nextList = [entry, ...existing];
				const kept = nextList.slice(0, maxVersions);
				const evicted = nextList.slice(maxVersions);
				const nextIndex = {
					version: 1,
					byKb: {
						...index.byKb,
						[input.kbId]: {
							...kbFiles,
							[docPath]: kept
						}
					}
				};
				try {
					await this.writeIndex(indexPath, nextIndex);
				} catch (error) {
					if (createdNewBlob) await this.gcOrphanBlobs(blobsDir, [blobFile], index);
					throw error;
				}
				if (evicted.length > 0) await this.gcOrphanBlobs(blobsDir, evicted.map((item) => item.blobFile), nextIndex);
				return {
					entry: toPublicEntry(entry),
					created: true
				};
			});
		});
	}
	/**
	* Capture a manual snapshot of a file currently stored on disk inside a knowledge base.
	* @param kb - target knowledge base record.
	* @param rawPath - POSIX relative path inside the knowledge base.
	* @param label - optional user label for this snapshot.
	* @returns created or deduplicated snapshot entry.
	*/
	async captureFileFromDisk(kb, rawPath, source, options) {
		const resolved = await resolveKbPath(kb, rawPath, { mustExist: true });
		if (isInsideAssetsDir(resolved.relPath, kb.assetsDir) || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir)) throw new KbError("kb/path-outside-root", `Cannot snapshot files inside reserved assets directory "${kb.assetsDir}"`);
		const info = await stat(resolved.absPath);
		if (!info.isFile()) throw new KbError("doc/not-found", `File not found: "${resolved.relPath}"`);
		if (info.size > this.options.maxFileBytes) {
			if (options?.strictSizeLimit) throw new KbError("version/too-large", `File exceeds version snapshot limit of ${this.options.maxFileBytes} bytes`, {
				size: info.size,
				maxBytes: this.options.maxFileBytes
			});
			return null;
		}
		const bytes = await readFile(resolved.absPath);
		return await this.captureSnapshot({
			kbId: kb.id,
			path: resolved.relPath,
			bytes,
			source,
			label: options?.label,
			strictSizeLimit: options?.strictSizeLimit
		});
	}
	/**
	* List historical version snapshots for a file, ordered newest first.
	* @param kbId - owning knowledge base ID.
	* @param rawPath - POSIX relative path inside the knowledge base.
	* @returns ordered snapshots, configured max retention count, and active storage directory.
	*/
	listVersions(kbId, rawPath) {
		let docPath;
		try {
			docPath = normalizeDocPathOrThrow(rawPath);
		} catch (error) {
			return Promise.reject(error);
		}
		return this.enqueue(async () => {
			const { versionsDir, maxVersions } = await this.resolveRuntimeLimits();
			return await this.withLockedIndex(versionsDir, async ({ index }) => {
				return {
					versions: (index.byKb[kbId]?.[docPath] ?? []).map(toPublicEntry),
					maxVersions,
					versionsDir
				};
			});
		});
	}
	/**
	* Read metadata and (for UTF-8 text files) decoded text content for one historical snapshot.
	* @param kbId - owning knowledge base ID.
	* @param rawPath - POSIX relative path inside the knowledge base.
	* @param versionId - snapshot identifier.
	* @returns snapshot entry and text content (`null` for binary snapshots).
	*/
	readVersion(kbId, rawPath, versionId) {
		let docPath;
		try {
			docPath = normalizeDocPathOrThrow(rawPath);
		} catch (error) {
			return Promise.reject(error);
		}
		if (!VERSION_ID_RE.test(versionId)) return Promise.reject(new KbError("version/not-found", `Unknown version "${versionId}"`, { versionId }));
		return this.enqueue(async () => {
			const { versionsDir } = await this.resolveRuntimeLimits();
			return await this.withLockedIndex(versionsDir, async ({ blobsDir, index }) => {
				const match = (index.byKb[kbId]?.[docPath] ?? []).find((item) => item.versionId === versionId);
				if (match === void 0) throw new KbError("version/not-found", `Version "${versionId}" was not found for "${docPath}"`, {
					kbId,
					path: docPath,
					versionId
				});
				if (match.encoding === "binary") return {
					entry: toPublicEntry(match),
					content: null
				};
				const bytes = await this.readBlobBytes(blobsDir, match);
				return {
					entry: toPublicEntry(match),
					content: Buffer.from(bytes).toString("utf8")
				};
			});
		});
	}
	/**
	* Read raw bytes and metadata for one historical snapshot so the Host can serve it as a download.
	* @param kb - owning knowledge base record.
	* @param rawPath - POSIX relative path inside the knowledge base.
	* @param versionId - snapshot identifier.
	* @returns HTTP Response carrying the un-gzipped historical file bytes as an attachment.
	*/
	async serveVersionBlob(kb, rawPath, versionId, request) {
		const resolved = await resolveKbPath(kb, rawPath);
		if (isInsideAssetsDir(resolved.relPath, kb.assetsDir) || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir)) throw new KbError("kb/path-outside-root", `Cannot read versions inside reserved assets directory "${kb.assetsDir}"`);
		if (!VERSION_ID_RE.test(versionId)) throw new KbError("version/not-found", `Unknown version "${versionId}"`, { versionId });
		const { entry, bytes } = await this.enqueue(async () => {
			const { versionsDir } = await this.resolveRuntimeLimits();
			return await this.withLockedIndex(versionsDir, async ({ blobsDir, index }) => {
				const match = (index.byKb[kb.id]?.[resolved.relPath] ?? []).find((item) => item.versionId === versionId);
				if (match === void 0) throw new KbError("version/not-found", `Version "${versionId}" was not found for "${resolved.relPath}"`, {
					kbId: kb.id,
					path: resolved.relPath,
					versionId
				});
				return {
					entry: match,
					bytes: await this.readBlobBytes(blobsDir, match)
				};
			});
		});
		const baseName = posix.basename(resolved.relPath);
		const dot = baseName.lastIndexOf(".");
		const stem = dot > 0 ? baseName.slice(0, dot) : baseName;
		const ext = dot > 0 ? baseName.slice(dot) : "";
		const downloadName = `${stem}-${entry.versionId.slice(4, 10)}${ext}`;
		const mimeType = resolveDownloadMimeType(resolved.relPath, entry.encoding);
		const headers = new Headers({
			"Content-Type": mimeType,
			"Content-Length": String(bytes.byteLength),
			"Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
			"Cache-Control": "private, no-cache",
			"X-Content-Type-Options": "nosniff"
		});
		if (request.method === "HEAD") return new Response(null, {
			status: 200,
			headers
		});
		return new Response(new Uint8Array(bytes), {
			status: 200,
			headers
		});
	}
	/**
	* Restore a file on disk to a specific historical version snapshot.
	* Captures a `'pre-restore'` backup snapshot of the current file content before overwriting so the rollback itself
	* can be undone, without nesting the version-index lock and document file lock.
	* @param kb - target knowledge base record.
	* @param rawPath - POSIX relative path inside the knowledge base.
	* @param versionId - target snapshot identifier.
	* @param options - optional optimistic concurrency `expectedVersion` and `force` flag.
	* @returns restored file metadata and optional pre-restore backup entry.
	*/
	async restoreVersion(kb, rawPath, versionId, options) {
		if (this.disposed) throw new KbError("kb/path-unavailable", "File version service is disposed");
		if (!VERSION_ID_RE.test(versionId)) throw new KbError("version/not-found", `Unknown version "${versionId}"`, { versionId });
		const resolved = await resolveKbPath(kb, rawPath, { mustExist: true });
		if (isInsideAssetsDir(resolved.relPath, kb.assetsDir) || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir)) throw new KbError("kb/path-outside-root", `Cannot restore files inside reserved assets directory "${kb.assetsDir}"`);
		const targetBytes = await this.enqueue(async () => {
			const { versionsDir } = await this.resolveRuntimeLimits();
			return await this.withLockedIndex(versionsDir, async ({ blobsDir, index }) => {
				const match = (index.byKb[kb.id]?.[resolved.relPath] ?? []).find((item) => item.versionId === versionId);
				if (match === void 0) throw new KbError("version/not-found", `Version "${versionId}" was not found for "${resolved.relPath}"`, {
					kbId: kb.id,
					path: resolved.relPath,
					versionId
				});
				return await this.readBlobBytes(blobsDir, match);
			});
		});
		const currentInfo = await stat(resolved.absPath);
		if (!currentInfo.isFile()) throw new KbError("doc/not-found", `File not found: "${resolved.relPath}"`);
		const currentBytes = await readFile(resolved.absPath);
		const preCheckVersion = computeDocVersion(currentInfo.mtimeMs, currentInfo.size, currentBytes);
		if (options?.expectedVersion !== void 0 && options.force !== true && preCheckVersion !== options.expectedVersion) throw new KbError("doc/version-conflict", `Document "${resolved.relPath}" was modified outside the editor`, {
			currentVersion: preCheckVersion,
			...isMarkdownPath(resolved.relPath) ? { currentContent: currentBytes.toString("utf8") } : {}
		});
		let backupEntry = null;
		if (!currentBytes.equals(targetBytes)) {
			const backup = await this.captureSnapshot({
				kbId: kb.id,
				path: resolved.relPath,
				bytes: currentBytes,
				source: "pre-restore"
			});
			if (backup !== null) backupEntry = backup.entry;
		}
		if (this.disposed) throw new KbError("kb/path-unavailable", "File version service is disposed");
		const written = await withFileLock(resolved.absPath, async () => {
			const liveInfo = await stat(resolved.absPath);
			const liveBytes = await readFile(resolved.absPath);
			const liveVersion = computeDocVersion(liveInfo.mtimeMs, liveInfo.size, liveBytes);
			if (options?.force !== true && liveVersion !== preCheckVersion) throw new KbError("doc/version-conflict", `Document "${resolved.relPath}" changed while restoring version`, {
				currentVersion: liveVersion,
				...isMarkdownPath(resolved.relPath) ? { currentContent: liveBytes.toString("utf8") } : {}
			});
			options?.beforeWrite?.(resolved.relPath);
			const savedInfo = await atomicWriteFile(resolved.absPath, targetBytes, { existingBaseAbs: resolved.realRoot });
			return {
				version: computeDocVersion(savedInfo.mtimeMs, savedInfo.size, targetBytes),
				size: savedInfo.size,
				mtimeMs: savedInfo.mtimeMs
			};
		});
		return {
			restoredPath: resolved.relPath,
			version: written.version,
			size: written.size,
			mtimeMs: written.mtimeMs,
			backupEntry
		};
	}
	/**
	* Migrate version history entries when a file or directory is renamed or moved inside a knowledge base.
	* Rewrites exact matches and all descendant paths under a moved folder and cleans up any displaced orphan blobs.
	* @param kbId - owning knowledge base ID.
	* @param fromPath - previous POSIX relative path.
	* @param toPath - new POSIX relative path.
	*/
	renamePath(kbId, fromPath, toPath) {
		if (this.disposed) return Promise.resolve();
		let from;
		let to;
		try {
			from = normalizeDocPathOrThrow(fromPath);
			to = normalizeDocPathOrThrow(toPath);
		} catch (error) {
			return Promise.reject(error);
		}
		if (from === to) return Promise.resolve();
		return this.enqueue(async () => {
			if (this.disposed) return;
			const { versionsDir } = await this.resolveRuntimeLimits();
			if (this.disposed) return;
			await this.withLockedIndex(versionsDir, async ({ indexPath, blobsDir, index }) => {
				const kbFiles = index.byKb[kbId];
				if (kbFiles === void 0) return;
				const movedEntries = [];
				for (const [entryPath, list] of Object.entries(kbFiles)) if (matchesPathOrDescendant(entryPath, from)) movedEntries.push([
					entryPath,
					rewritePathPrefix(entryPath, from, to),
					list
				]);
				if (movedEntries.length === 0) return;
				const nextKbFiles = { ...kbFiles };
				const displacedBlobs = [];
				for (const [oldPath] of movedEntries) delete nextKbFiles[oldPath];
				for (const [, nextPath, list] of movedEntries) {
					const displaced = nextKbFiles[nextPath];
					if (displaced !== void 0) for (const item of displaced) displacedBlobs.push(item.blobFile);
					nextKbFiles[nextPath] = list;
				}
				const nextIndex = {
					version: 1,
					byKb: {
						...index.byKb,
						[kbId]: nextKbFiles
					}
				};
				await this.writeIndex(indexPath, nextIndex);
				if (displacedBlobs.length > 0) await this.gcOrphanBlobs(blobsDir, displacedBlobs, nextIndex);
			});
		});
	}
	/**
	* Remove version history entries for a deleted file or folder and GC unreferenced blobs.
	* @param kbId - owning knowledge base ID.
	* @param path - deleted POSIX relative file or directory path.
	*/
	deletePath(kbId, path) {
		if (this.disposed) return Promise.resolve();
		let target;
		try {
			target = normalizeDocPathOrThrow(path);
		} catch (error) {
			return Promise.reject(error);
		}
		return this.enqueue(async () => {
			if (this.disposed) return;
			const { versionsDir } = await this.resolveRuntimeLimits();
			if (this.disposed) return;
			await this.withLockedIndex(versionsDir, async ({ indexPath, blobsDir, index }) => {
				const kbFiles = index.byKb[kbId];
				if (kbFiles === void 0) return;
				const nextKbFiles = {};
				const removedBlobs = [];
				let changed = false;
				for (const [entryPath, list] of Object.entries(kbFiles)) if (matchesPathOrDescendant(entryPath, target)) {
					changed = true;
					for (const item of list) removedBlobs.push(item.blobFile);
				} else nextKbFiles[entryPath] = list;
				if (!changed) return;
				const nextByKb = { ...index.byKb };
				if (Object.keys(nextKbFiles).length === 0) delete nextByKb[kbId];
				else nextByKb[kbId] = nextKbFiles;
				const nextIndex = {
					version: 1,
					byKb: nextByKb
				};
				await this.writeIndex(indexPath, nextIndex);
				await this.gcOrphanBlobs(blobsDir, removedBlobs, nextIndex);
			});
		});
	}
	/**
	* Remove all version history entries belonging to a removed knowledge base and GC unreferenced blobs.
	* @param kbId - removed knowledge base ID.
	*/
	removeKnowledgeBase(kbId) {
		if (this.disposed) return Promise.resolve();
		return this.enqueue(async () => {
			if (this.disposed) return;
			const { versionsDir } = await this.resolveRuntimeLimits();
			if (this.disposed) return;
			await this.withLockedIndex(versionsDir, async ({ indexPath, blobsDir, index }) => {
				const kbFiles = index.byKb[kbId];
				if (kbFiles === void 0) return;
				const removedBlobs = [];
				for (const list of Object.values(kbFiles)) for (const item of list) removedBlobs.push(item.blobFile);
				const nextByKb = { ...index.byKb };
				delete nextByKb[kbId];
				const nextIndex = {
					version: 1,
					byKb: nextByKb
				};
				await this.writeIndex(indexPath, nextIndex);
				await this.gcOrphanBlobs(blobsDir, removedBlobs, nextIndex);
			});
		});
	}
	/**
	* Create a manual snapshot for an existing file on disk; throws `version/too-large` if oversized.
	* @param kb - owning knowledge base record.
	* @param rawPath - POSIX relative path inside the knowledge base.
	* @param label - optional user-provided label.
	* @returns created or deduplicated snapshot entry.
	*/
	async createManualSnapshot(kb, rawPath, label) {
		if (this.disposed) throw new KbError("kb/path-unavailable", "File version service is disposed");
		const outcome = await this.captureFileFromDisk(kb, rawPath, "snapshot", {
			label,
			strictSizeLimit: true
		});
		if (outcome === null) throw new KbError("kb/path-unavailable", "Could not capture file version snapshot");
		return outcome;
	}
};
// src/host/watcher.ts
const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
function suppressionKey(kbId, relPath) {
	const normalized = relPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
	return `${kbId}:${CASE_INSENSITIVE_FS ? normalized.toLowerCase() : normalized}`;
}
/**
* Watches registered knowledge base directories and emits debounced external change events.
* Suppresses brief self-write echoes recorded via {@link markInternalWrite}.
*/
var KnowledgeWatcher = class {
	events;
	debounceMs;
	onExternalFileChange;
	getVisibleExtensions;
	watchers = /* @__PURE__ */ new Map();
	timers = /* @__PURE__ */ new Map();
	suppressed = /* @__PURE__ */ new Map();
	disposed = false;
	constructor(events, debounceMs, onExternalFileChange, getVisibleExtensions) {
		this.events = events;
		this.debounceMs = debounceMs;
		this.onExternalFileChange = onExternalFileChange;
		this.getVisibleExtensions = getVisibleExtensions;
	}
	/**
	* Suppress watcher echoes for an internal write to a specific KB file for a short window.
	* @param kbId - knowledge base ID.
	* @param relPath - normalized POSIX relative path.
	*/
	markInternalWrite(kbId, relPath) {
		const key = suppressionKey(kbId, relPath);
		this.suppressed.set(key, Date.now() + Math.max(this.debounceMs * 2, 1e3));
	}
	/**
	* Reconcile active directory watchers against the current list of knowledge base records.
	* Closes watchers for removed, unavailable, or inode-replaced directories and opens fresh watchers
	* when previously unavailable folders return.
	* @param records - currently registered knowledge bases (optionally carrying `available`).
	*/
	sync(records) {
		if (this.disposed) return;
		const nextIds = new Set(records.map((r) => r.id));
		for (const [id, entry] of this.watchers) if (!nextIds.has(id)) {
			entry.watcher.close();
			this.watchers.delete(id);
		}
		for (const record of records) {
			const existingEntry = this.watchers.get(record.id);
			if (record.available === false) {
				if (existingEntry !== void 0) {
					existingEntry.watcher.close();
					this.watchers.delete(record.id);
				}
				continue;
			}
			let dirDev;
			let dirIno;
			try {
				const info = statSync(record.rootPath, { bigint: true });
				if (!info.isDirectory()) {
					if (existingEntry !== void 0) {
						existingEntry.watcher.close();
						this.watchers.delete(record.id);
					}
					continue;
				}
				dirDev = info.dev;
				dirIno = info.ino;
			} catch (_unstatableDir) {
				if (existingEntry !== void 0) {
					existingEntry.watcher.close();
					this.watchers.delete(record.id);
				}
				continue;
			}
			if (existingEntry !== void 0) {
				if (existingEntry.rootPath === record.rootPath && existingEntry.assetsDir === record.assetsDir && existingEntry.dev === dirDev && existingEntry.ino === dirIno) continue;
				existingEntry.watcher.close();
				this.watchers.delete(record.id);
			}
			let fsWatcher;
			try {
				fsWatcher = watch(record.rootPath, { recursive: true }, (_eventType, filename) => {
					if (this.disposed) return;
					const rel = typeof filename === "string" ? filename.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "") : "";
					if (rel === "" || isExcludedKbPath(rel)) return;
					if (isInsideAssetsDir(rel, record.assetsDir)) return;
					const suppressKey = suppressionKey(record.id, rel);
					const suppressedUntil = this.suppressed.get(suppressKey);
					if (suppressedUntil !== void 0 && Date.now() <= suppressedUntil) return;
					if (suppressedUntil !== void 0) this.suppressed.delete(suppressKey);
					const timerKey = `${record.id}:${rel}`;
					const existing = this.timers.get(timerKey);
					if (existing !== void 0) clearTimeout(existing);
					const timer = setTimeout(() => {
						this.timers.delete(timerKey);
						if (this.disposed) return;
						const visibleExtensions = this.getVisibleExtensions?.() ?? DEFAULT_VISIBLE_EXTENSIONS;
						if (!matchesExtensionAllowlist(rel, visibleExtensions)) {
							this.events.emit({
								type: "tree/changed",
								kbId: record.id
							});
							this.onExternalFileChange?.(record.id);
							return;
						}
						const kind = classifyAnyFileKind(rel);
						const docPath = rel;
						if (kind === "markdown" || kind === "text") this.events.emit({
							type: "doc/changed",
							kbId: record.id,
							path: docPath,
							origin: "external"
						});
						this.events.emit({
							type: "tree/changed",
							kbId: record.id,
							path: docPath
						});
						this.onExternalFileChange?.(record.id, docPath);
					}, this.debounceMs);
					this.timers.set(timerKey, timer);
				});
			} catch (_unwatchableDir) {
				continue;
			}
			fsWatcher.on("error", () => {
				fsWatcher.close();
				this.watchers.delete(record.id);
			});
			this.watchers.set(record.id, {
				watcher: fsWatcher,
				rootPath: record.rootPath,
				assetsDir: record.assetsDir,
				dev: dirDev,
				ino: dirIno
			});
		}
	}
	/** Close all filesystem watchers and cancel pending debounce timers. */
	close() {
		this.disposed = true;
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		for (const entry of this.watchers.values()) entry.watcher.close();
		this.watchers.clear();
		this.suppressed.clear();
	}
};
// src/search/tokenizer.ts
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const ASCII_TOKEN_RE = /[a-z0-9_.-]+/g;
const zhSegmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh-CN", { granularity: "word" }) : null;
/**
* Tokenize mixed Chinese/CJK and English text into normalized search tokens
* using `Intl.Segmenter` plus CJK bigrams for reliable substring recall.
* @param text - source text to tokenize.
* @returns deduplicated lowercase token set.
*/
function tokenizeText(text) {
	const lower = text.toLowerCase();
	const tokens = /* @__PURE__ */ new Set();
	let asciiMatch;
	ASCII_TOKEN_RE.lastIndex = 0;
	while ((asciiMatch = ASCII_TOKEN_RE.exec(lower)) !== null) {
		const word = asciiMatch[0];
		if (word.length > 0) {
			tokens.add(word);
			if (word.includes(".") || word.includes("-") || word.includes("_")) {
				for (const part of word.split(/[._-]+/)) if (part.length > 0) tokens.add(part);
			}
		}
	}
	if (CJK_CHAR_RE.test(lower)) {
		if (zhSegmenter !== null) for (const seg of zhSegmenter.segment(lower)) {
			if (!seg.isWordLike) continue;
			const word = seg.segment.trim();
			if (word.length > 0) tokens.add(word);
			if (CJK_CHAR_RE.test(word) && word.length > 1) {
				const chars = Array.from(word);
				for (let i = 0; i < chars.length - 1; i += 1) tokens.add(`${chars[i]}${chars[i + 1]}`);
			}
		}
		else {
			const cjkRuns = lower.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ?? [];
			for (const run of cjkRuns) {
				const chars = Array.from(run);
				for (let i = 0; i < chars.length; i += 1) {
					tokens.add(chars[i]);
					if (i < chars.length - 1) tokens.add(`${chars[i]}${chars[i + 1]}`);
				}
			}
		}
	}
	return [...tokens];
}
/**
* Parse a user search string into exact `"quoted phrases"` and normalized terms.
* @param rawQuery - raw user input.
* @returns structured {@link ParsedSearchQuery}.
*/
function parseSearchQuery(rawQuery) {
	const phrases = [];
	const terms = tokenizeText(rawQuery.replace(/"([^"]+)"/g, (_m, inner) => {
		const trimmed = inner.trim().toLowerCase();
		if (trimmed !== "") phrases.push(trimmed);
		return " ";
	}));
	return {
		raw: rawQuery.trim().toLowerCase(),
		terms,
		phrases
	};
}
// src/search/local-index.ts
/** Maximum size in bytes for indexing custom plain-text/code files into the in-memory full-text search index. */
const MAX_INDEXED_TEXT_FILE_BYTES = 2097152;
function makeDocKey(kbId, path) {
	return `${kbId}::${path}`;
}
function flattenFiles(nodes) {
	const out = [];
	for (const node of nodes) if (node.kind === "folder") out.push(...flattenFiles(node.children));
	else out.push(node);
	return out;
}
function buildSnippet(text, needles) {
	const lower = text.toLowerCase();
	let bestPos = -1;
	for (const needle of needles) {
		if (needle.length === 0) continue;
		const idx = lower.indexOf(needle);
		if (idx >= 0 && (bestPos < 0 || idx < bestPos)) bestPos = idx;
	}
	const windowRadius = 70;
	const start = bestPos < 0 ? 0 : Math.max(0, bestPos - windowRadius);
	const end = bestPos < 0 ? Math.min(text.length, 160) : Math.min(text.length, bestPos + windowRadius + 40);
	const slice = text.slice(start, end).replace(/\s+/g, " ");
	const sliceLower = slice.toLowerCase();
	const highlights = [];
	for (const needle of needles) {
		if (needle.length === 0) continue;
		let from = 0;
		while (highlights.length < 6) {
			const idx = sliceLower.indexOf(needle, from);
			if (idx < 0) break;
			highlights.push({
				start: idx,
				end: idx + needle.length
			});
			from = idx + needle.length;
		}
	}
	highlights.sort((a, b) => a.start - b.start);
	return {
		text: `${start > 0 ? "…" : ""}${slice}${end < text.length ? "…" : ""}`,
		highlights: start > 0 ? highlights.map((h) => ({
			start: h.start + 1,
			end: h.end + 1
		})) : highlights
	};
}
/**
* Local zero-external-dependency incremental full-text search index supporting Chinese (`Intl.Segmenter`)
* and English across both Markdown notes and extracted PDF/Word/Excel/CSV·TSV/PPT reference files.
*/
var LocalKnowledgeIndex = class {
	registry;
	extractor;
	getVisibleExtensions;
	id = "local-fulltext";
	docs = /* @__PURE__ */ new Map();
	inverted = /* @__PURE__ */ new Map();
	scopes = /* @__PURE__ */ new Map();
	constructor(registry, extractor, getVisibleExtensions) {
		this.registry = registry;
		this.extractor = extractor;
		this.getVisibleExtensions = getVisibleExtensions;
	}
	async resolveVisibleExtensions() {
		if (this.getVisibleExtensions === void 0) return DEFAULT_VISIBLE_EXTENSIONS;
		return await this.getVisibleExtensions();
	}
	addTokens(docKey, tokens) {
		for (const token of tokens) {
			let posting = this.inverted.get(token);
			if (posting === void 0) {
				posting = /* @__PURE__ */ new Set();
				this.inverted.set(token, posting);
			}
			posting.add(docKey);
		}
	}
	removeTokens(docKey, tokens) {
		for (const token of tokens) {
			const posting = this.inverted.get(token);
			if (posting === void 0) continue;
			posting.delete(docKey);
			if (posting.size === 0) this.inverted.delete(token);
		}
	}
	upsertRecord(record) {
		const existing = this.docs.get(record.key);
		if (existing !== void 0) this.removeTokens(existing.key, existing.tokens);
		this.docs.set(record.key, record);
		this.addTokens(record.key, record.tokens);
	}
	async indexMarkdown(kbId, kbName, path, content, mtimeMs, sizeBytes) {
		const parsed = parseFrontmatter(content);
		const headings = extractHeadings(content);
		const lines = parsed.body.replace(/\r\n/g, "\n").split("\n");
		const fmTitle = typeof parsed.frontmatter?.title === "string" ? parsed.frontmatter.title.trim() : "";
		const firstHeading = headings[0]?.text ?? "";
		const basename = path.split("/").pop()?.replace(/\.md$/i, "") ?? path;
		const title = fmTitle || firstHeading || basename;
		const sections = [];
		let currentHeading;
		let blockStart = parsed.bodyStartLine;
		let buffer = [];
		const flush = () => {
			const text = buffer.join("\n").trim();
			if (text !== "") sections.push({
				heading: currentHeading,
				line: blockStart,
				text,
				lowerText: text.toLowerCase()
			});
			buffer = [];
		};
		let inFence = false;
		let fenceChar = "";
		for (let i = 0; i < lines.length; i += 1) {
			const lineText = lines[i] ?? "";
			const lineNum = parsed.bodyStartLine + i;
			const fenceMatch = /^\s*(```+|~~~+)/.exec(lineText);
			if (fenceMatch !== null) {
				const marker = fenceMatch[1][0];
				if (!inFence) {
					inFence = true;
					fenceChar = marker;
				} else if (marker === fenceChar) {
					inFence = false;
					fenceChar = "";
				}
				if (buffer.length === 0) blockStart = lineNum;
				buffer.push(lineText);
				if (buffer.length >= 20) flush();
				continue;
			}
			const headingMatch = !inFence ? /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lineText) : null;
			if (headingMatch !== null) {
				flush();
				currentHeading = headingMatch[2].trim();
				blockStart = lineNum;
				buffer.push(lineText);
			} else {
				if (buffer.length === 0) blockStart = lineNum;
				buffer.push(lineText);
				if (buffer.length >= 20) flush();
			}
		}
		flush();
		const frontmatterText = parsed.rawFrontmatter ?? "";
		const headingsText = headings.map((h) => h.text).join(" ");
		const allTokens = /* @__PURE__ */ new Set([
			...tokenizeText(path),
			...tokenizeText(title),
			...tokenizeText(frontmatterText),
			...tokenizeText(headingsText),
			...tokenizeText(parsed.body)
		]);
		this.upsertRecord({
			key: makeDocKey(kbId, path),
			kbId,
			kbName,
			path,
			fileKind: "markdown",
			title,
			mtimeMs,
			size: sizeBytes ?? Buffer.byteLength(content, "utf8"),
			filenameLower: path.toLowerCase(),
			frontmatterLower: frontmatterText.toLowerCase(),
			headingsLower: headingsText.toLowerCase(),
			sections,
			tokens: allTokens
		});
	}
	/**
	* Index a plain-text or source-code file with 1-based line-numbered chunks for unified search.
	* @param kbId - owning knowledge base ID.
	* @param kbName - owning knowledge base display name.
	* @param path - normalized relative file path.
	* @param content - UTF-8 text content.
	* @param mtimeMs - last modified timestamp in milliseconds.
	* @param sizeBytes - optional file byte length.
	*/
	async indexTextFile(kbId, kbName, path, content, mtimeMs, sizeBytes) {
		const lines = content.replace(/\r\n/g, "\n").split("\n");
		const basename = path.split("/").pop() ?? path;
		const sections = [];
		let blockStart = 1;
		let buffer = [];
		const flush = () => {
			const text = buffer.join("\n").trim();
			if (text !== "") sections.push({
				line: blockStart,
				text,
				lowerText: text.toLowerCase()
			});
			buffer = [];
		};
		for (let i = 0; i < lines.length; i += 1) {
			if (buffer.length === 0) blockStart = i + 1;
			buffer.push(lines[i] ?? "");
			if (buffer.length >= 20) flush();
		}
		flush();
		const allTokens = /* @__PURE__ */ new Set([
			...tokenizeText(path),
			...tokenizeText(basename),
			...tokenizeText(content)
		]);
		this.upsertRecord({
			key: makeDocKey(kbId, path),
			kbId,
			kbName,
			path,
			fileKind: "text",
			title: basename,
			mtimeMs,
			size: sizeBytes ?? Buffer.byteLength(content, "utf8"),
			filenameLower: path.toLowerCase(),
			frontmatterLower: "",
			headingsLower: "",
			sections,
			tokens: allTokens
		});
	}
	async indexExtractedSource(kbId, kbName, path, fileKind, sections, mtimeMs, sizeBytes) {
		const basename = path.split("/").pop() ?? path;
		const indexedSections = sections.map((sec) => ({
			heading: sec.title,
			page: sec.locator.kind === "page" ? sec.locator.page : void 0,
			sheet: sec.locator.kind === "sheet" ? sec.locator.sheet : void 0,
			row: sec.locator.kind === "rows" ? sec.locator.rowStart : void 0,
			text: sec.text,
			lowerText: sec.text.toLowerCase()
		}));
		const titlesText = sections.map((s) => s.title ?? "").join(" ");
		const allText = sections.map((s) => s.text).join("\n");
		const allTokens = /* @__PURE__ */ new Set([
			...tokenizeText(path),
			...tokenizeText(basename),
			...tokenizeText(titlesText),
			...tokenizeText(allText)
		]);
		this.upsertRecord({
			key: makeDocKey(kbId, path),
			kbId,
			kbName,
			path,
			fileKind,
			title: basename,
			mtimeMs,
			size: sizeBytes ?? allText.length,
			filenameLower: path.toLowerCase(),
			frontmatterLower: "",
			headingsLower: titlesText.toLowerCase(),
			sections: indexedSections,
			tokens: allTokens
		});
	}
	async removeDocument(kbId, path) {
		const key = makeDocKey(kbId, path);
		const existing = this.docs.get(key);
		if (existing !== void 0) {
			this.removeTokens(existing.key, existing.tokens);
			this.docs.delete(key);
		}
	}
	async removeKnowledgeBase(kbId) {
		this.invalidate(kbId);
	}
	/**
	* Drop all indexed documents and sync scopes so the next search or sync rescans with updated visibility settings.
	*/
	invalidateAll() {
		this.scopes.clear();
		this.docs.clear();
		this.inverted.clear();
	}
	invalidate(kbId) {
		this.scopes.delete(kbId);
		for (const [key, doc] of [...this.docs.entries()]) if (doc.kbId === kbId) {
			this.removeTokens(key, doc.tokens);
			this.docs.delete(key);
		}
	}
	scopeFor(kb, force = false) {
		if (!this.registry.matchesIndexScope(kb)) return;
		const current = this.scopes.get(kb.id);
		if (!force && current && this.registry.matchesIndexScope(current.kb)) return current;
		this.invalidate(kb.id);
		const scope = {
			kb,
			synced: false
		};
		this.scopes.set(kb.id, scope);
		return scope;
	}
	isCurrent(scope) {
		return this.scopes.get(scope.kb.id) === scope && this.registry.matchesIndexScope(scope.kb);
	}
	/**
	* Incrementally index or remove one changed file inside a knowledge base.
	* @param kb - target knowledge base.
	* @param path - normalized relative file path.
	*/
	async syncFile(kb, path, force = false) {
		const scope = this.scopeFor(kb);
		if (!scope) return;
		return this.syncScopedFile(scope, path, force);
	}
	async syncScopedFile(scope, path, force) {
		const { kb } = scope;
		const visibleExtensions = await this.resolveVisibleExtensions();
		if (!matchesExtensionAllowlist(path, visibleExtensions)) {
			if (this.isCurrent(scope)) await this.removeDocument(kb.id, path);
			return;
		}
		try {
			const target = await resolveKbPath(kb, path, { mustExist: true });
			const info = await stat(target.absPath);
			if (!this.isCurrent(scope)) return;
			if (!info.isFile() || isInsideAssetsDir(path, kb.assetsDir) || isInsideAssetsDir(target.canonicalRelPath, kb.assetsDir) || isExcludedKbPath(path) || isExcludedKbPath(target.canonicalRelPath) || !matchesExtensionAllowlist(target.canonicalRelPath, visibleExtensions)) {
				await this.removeDocument(kb.id, path);
				return;
			}
			const fileKind = classifyAnyFileKind(target.canonicalRelPath);
			if (fileKind === "image" || fileKind === "file") {
				await this.removeDocument(kb.id, path);
				return;
			}
			const existing = this.docs.get(makeDocKey(kb.id, path));
			if (!force && existing !== void 0 && Math.trunc(existing.mtimeMs) === Math.trunc(info.mtimeMs) && existing.size === info.size && existing.kbName === kb.name) return;
			if (fileKind === "markdown") {
				const content = await readFile(target.absPath, "utf8");
				if (!this.isCurrent(scope)) return;
				await this.indexMarkdown(kb.id, kb.name, path, content, info.mtimeMs, info.size);
			} else if (fileKind === "text") {
				if (info.size > MAX_INDEXED_TEXT_FILE_BYTES) {
					await this.removeDocument(kb.id, path);
					return;
				}
				const rawBytes = await readFile(target.absPath);
				if (!this.isCurrent(scope)) return;
				if (hasBinaryNulByte(rawBytes)) {
					await this.removeDocument(kb.id, path);
					return;
				}
				await this.indexTextFile(kb.id, kb.name, path, rawBytes.toString("utf8"), info.mtimeMs, info.size);
			} else {
				const extracted = await this.extractor.extract(kb, path);
				if (!this.isCurrent(scope)) return;
				await this.indexExtractedSource(kb.id, kb.name, path, fileKind, extracted.sections, info.mtimeMs, info.size);
			}
		} catch (_unindexableFile) {
			if (this.isCurrent(scope)) await this.removeDocument(kb.id, path);
		}
	}
	/**
	* Synchronize all visible indexable files (Markdown, reference documents, and plain-text/code files)
	* for one knowledge base (reindexing only modified files).
	* @param kb - target knowledge base.
	* @param force - when true, reindexes every file regardless of cached mtime.
	*/
	async syncKnowledgeBase(kb, force = false) {
		const scope = this.scopeFor(kb, force);
		if (!scope) return;
		if (scope.pending) return scope.pending;
		scope.pending = this.scan(scope, force).finally(() => {
			scope.pending = void 0;
		});
		return scope.pending;
	}
	async scan(scope, force) {
		const { kb } = scope;
		const visibleExtensions = await this.resolveVisibleExtensions();
		let tree;
		try {
			tree = await listKnowledgeTree(kb, visibleExtensions);
		} catch (_unscannableKb) {
			return;
		}
		const files = flattenFiles(tree);
		const liveKeys = /* @__PURE__ */ new Set();
		for (const file of files) {
			if (!this.isCurrent(scope)) return;
			if (file.fileKind === "image" || file.fileKind === "file") continue;
			const key = makeDocKey(kb.id, file.path);
			liveKeys.add(key);
			const existing = this.docs.get(key);
			if (!force && existing !== void 0 && Math.trunc(existing.mtimeMs) === Math.trunc(file.mtimeMs) && existing.size === file.size && existing.kbName === kb.name) continue;
			await this.syncScopedFile(scope, file.path, force);
		}
		if (!this.isCurrent(scope)) return;
		for (const [key, doc] of [...this.docs.entries()]) if (doc.kbId === kb.id && !liveKeys.has(key)) {
			this.removeTokens(key, doc.tokens);
			this.docs.delete(key);
		}
		scope.synced = true;
	}
	async ensureSynced(kbIds) {
		const all = await this.registry.list();
		const targetKbs = kbIds !== void 0 && kbIds.length > 0 ? all.filter((kb) => kbIds.includes(kb.id)) : all;
		for (const kb of targetKbs) {
			const scope = this.scopeFor(kb);
			if (!kb.available || !scope || scope.synced) continue;
			await this.syncKnowledgeBase(kb);
		}
	}
	async search(query, signal) {
		const parsed = parseSearchQuery(query.query);
		if (parsed.raw === "" || parsed.terms.length === 0 && parsed.phrases.length === 0) return [];
		signal?.throwIfAborted();
		await this.ensureSynced(query.kbIds);
		signal?.throwIfAborted();
		const allowedKbs = query.kbIds !== void 0 && query.kbIds.length > 0 ? new Set(query.kbIds) : null;
		const allowedKinds = query.fileKinds !== void 0 && query.fileKinds.length > 0 ? new Set(query.fileKinds) : null;
		const limit = Math.min(Math.max(1, query.limit ?? 30), 100);
		let candidateKeys;
		if (parsed.terms.length > 0) {
			const matched = /* @__PURE__ */ new Set();
			for (const term of parsed.terms) {
				const posting = this.inverted.get(term);
				if (posting !== void 0) for (const key of posting) matched.add(key);
			}
			candidateKeys = matched.size > 0 ? matched : this.docs.keys();
		} else candidateKeys = this.docs.keys();
		const needles = [...parsed.phrases, ...parsed.terms].filter((n) => n.length > 0);
		const hits = [];
		for (const key of candidateKeys) {
			const doc = this.docs.get(key);
			if (doc === void 0) continue;
			const scope = this.scopes.get(doc.kbId);
			if (scope && !this.isCurrent(scope)) continue;
			if (allowedKbs !== null && !allowedKbs.has(doc.kbId)) continue;
			if (allowedKinds !== null && !allowedKinds.has(doc.fileKind)) continue;
			if (parsed.phrases.length > 0) {
				if (!parsed.phrases.every((phrase) => doc.filenameLower.includes(phrase) || doc.headingsLower.includes(phrase) || doc.frontmatterLower.includes(phrase) || doc.sections.some((sec) => sec.lowerText.includes(phrase)))) continue;
			}
			let score = 0;
			for (const needle of needles) {
				if (doc.filenameLower.includes(needle)) score += 4;
				if (doc.headingsLower.includes(needle)) score += 3;
				if (doc.frontmatterLower.includes(needle)) score += 2.5;
			}
			let bestSection;
			let bestSectionScore = 0;
			for (const sec of doc.sections) {
				let secScore = 0;
				for (const needle of needles) if (sec.lowerText.includes(needle)) secScore += 1;
				if (secScore > bestSectionScore) {
					bestSectionScore = secScore;
					bestSection = sec;
				}
			}
			score += bestSectionScore;
			if (score <= 0) continue;
			let hitLine = bestSection?.line;
			if ((doc.fileKind === "markdown" || doc.fileKind === "text") && bestSection !== void 0 && bestSection.line !== void 0) {
				const secLines = bestSection.text.split("\n");
				for (let i = 0; i < secLines.length; i += 1) {
					const lineLower = secLines[i].toLowerCase();
					if (needles.some((n) => lineLower.includes(n))) {
						hitLine = bestSection.line + i;
						break;
					}
				}
			}
			const snippets = query.includeSnippets === false ? [] : bestSection !== void 0 ? [buildSnippet(bestSection.text, needles)] : [buildSnippet(doc.title, needles)];
			hits.push({
				kbId: doc.kbId,
				kbName: doc.kbName,
				path: doc.path,
				fileKind: doc.fileKind,
				title: doc.title,
				matchedHeading: bestSection?.heading,
				line: hitLine,
				page: bestSection?.page,
				sheet: bestSection?.sheet,
				row: bestSection?.row,
				score,
				snippets
			});
		}
		hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
		return hits.slice(0, limit);
	}
};
// src/index.ts
/** Stable Cordis plugin name. */
const name = "oh-my-knowledge";
/** Services required before activating Host plugin logic. */
const inject = ["sessionProjections"];
/**
* Read the plugin version from this package's own `package.json` so Host diagnostics and update checks
* stay synchronized with release bumps across both source (`src/index.ts`) and bundled (`lib/index.js`) runs.
* @returns Package semver string, or `'0.0.0'` if the manifest cannot be read.
*/
function readPluginPackageVersion() {
	let raw;
	try {
		raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
	} catch (_readError) {
		return "0.0.0";
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch (_parseError) {
		return "0.0.0";
	}
	if (typeof parsed.version === "string" && parsed.version.trim() !== "") return parsed.version.trim();
	return "0.0.0";
}
const PLUGIN_VERSION = readPluginPackageVersion();
function resolveDshHome(env = process.env) {
	return env.DSH_HOME && env.DSH_HOME.trim() !== "" ? resolve(env.DSH_HOME.trim()) : join(homedir(), ".dsh");
}
/**
* Mount the oh-my-knowledge Host plugin.
* Initializes the portable KB registry, extractor cache, incremental search index, session projection,
* main-Chat Q&A read-only tools, isolated KB editor sessions, undo log, watcher, RPC channel, and Fetch routes.
* @param ctx - Cordis plugin context.
* @param input - Validated plugin configuration.
*/
async function apply(ctx, input = {}) {
	const config = resolveKnowledgeConfig(input);
	const readyAt = Date.now();
	const dshHome = resolveDshHome();
	const storageDir = join(dshHome, "storage", "oh-my-knowledge");
	const registryPath = join(storageDir, "registry.json");
	const cacheDir = join(dshHome, "cache", "oh-my-knowledge");
	const settings = new KnowledgeSettingsStore(storageDir, {
		visibleExtensions: config.visibleExtensions,
		aiOrganizeExtensions: config.aiOrganizeExtensions,
		aiEditExtensions: config.aiEditExtensions,
		versionsDir: config.versionsDir,
		maxFileVersions: config.maxFileVersions,
		baseDir: dshHome
	});
	const loadVisibleExtensions = async () => (await settings.load()).visibleExtensions;
	const registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(registryPath), loadVisibleExtensions);
	const extractor = new SourceExtractorService(cacheDir, config, () => resolveOptionalOfficeKit(ctx));
	const searchIndex = new LocalKnowledgeIndex(registry, extractor, loadVisibleExtensions);
	const undoLog = new KbUndoLog(cacheDir);
	const versions = new FileVersionStore({
		getVersionsDir: async () => (await settings.load()).versionsDir,
		getMaxVersions: async () => (await settings.load()).maxFileVersions,
		autoCoalesceMs: config.versionAutoCoalesceMs,
		maxFileBytes: config.maxSourceFileBytes
	});
	const updater = new PluginUpdaterService(ctx, {
		pluginVersion: PLUGIN_VERSION,
		storageDir,
		cacheDir
	});
	const sessionState = await KbSessionStateService.register(ctx);
	const events = new KnowledgeEventBus();
	let disposed = false;
	const backgroundTasks = /* @__PURE__ */ new Set();
	const trackTask = (task) => {
		backgroundTasks.add(task);
		task.finally(() => {
			backgroundTasks.delete(task);
		});
	};
	const syncPath = (kbId, path) => {
		if (disposed) return;
		const task = registry.get(kbId).then((kb) => disposed ? void 0 : path !== void 0 ? searchIndex.syncFile(kb, path, true) : searchIndex.syncKnowledgeBase(kb), () => void 0);
		trackTask(task);
	};
	const watcher = new KnowledgeWatcher(events, config.watchDebounceMs, (kbId, path) => syncPath(kbId, path), () => settings.getSnapshot().visibleExtensions);
	const kbSessions = new KbEditorSessionService(ctx, storageDir, {
		registry,
		undoLog,
		versions,
		events,
		watcher,
		sessionState,
		getAiPolicy: () => settings.load(),
		maxDeleteBackupBytes: config.maxSourceFileBytes,
		onDocumentChanged: (kbId, path) => syncPath(kbId, path)
	});
	installMainChatQaBinding(ctx, {
		registry,
		extractor,
		searchIndex,
		sessionState,
		getAiPolicy: () => settings.getSnapshot(),
		loadAiPolicy: () => settings.load(),
		getVisibleExtensions: () => settings.getSnapshot().visibleExtensions,
		loadVisibleExtensions
	});
	trackTask(settings.load().catch(() => void 0));
	trackTask(registry.preload().catch(() => void 0));
	ctx.effect(() => async () => {
		disposed = true;
		await updater.dispose();
		await kbSessions.disposeAll();
		await Promise.allSettled([...backgroundTasks]);
		await versions.dispose();
		watcher.close();
		events.close();
	}, "oh-my-knowledge: ordered host shutdown");
	registerHostTransport(ctx, {
		pluginVersion: PLUGIN_VERSION,
		readyAt,
		config,
		settings,
		registry,
		extractor,
		searchIndex,
		sessionState,
		kbSessions,
		undoLog,
		versions,
		updater,
		events,
		watcher,
		onDocumentChanged: syncPath
	});
}
export { Config, KbError, KbToolError, apply, inject, name, readPluginPackageVersion };

//# sourceMappingURL=index.js.map