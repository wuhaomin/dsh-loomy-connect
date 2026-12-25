import { resolveImageAttachmentAccess, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import Schema from "@deepseek-ai/schemastery";
import { readFile, readdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, release } from "node:os";
import { basename, join } from "node:path";
import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
// src/leveldb.ts
/**
* Shared readers for Chromium's LevelDB-backed `localStorage`.
*
* Loomy is an Electron app, so its renderer state lives in a LevelDB log under
* `Local Storage/leveldb`. The log is append-only: a key's older values stay in
* the file behind newer ones, so callers must expect several records per key
* and pick the one they want rather than trusting the first hit.
*
* @module dsh-loomy-connect/leveldb
*/
/**
* Slice one balanced JSON object starting at `start`.
*
* Braces inside strings are skipped, and the scan stops at an unbalanced
* closing brace so a truncated tail never swallows the record after it.
*/
function readJsonObject(text, start) {
	if (text[start] !== "{") return void 0;
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i += 1) {
		const char = text[i];
		if (char === void 0) break;
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === "\"") inString = false;
			continue;
		}
		if (char === "\"") inString = true;
		else if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth === 0) return text.slice(start, i + 1);
			if (depth < 0) return void 0;
		}
	}
}
/** Every JSON object stored under `key`, in the order it appears in the log. */
function extractLevelDbRecords(text, key) {
	const found = [];
	let index = text.indexOf(key);
	while (index !== -1) {
		const brace = text.indexOf("{", index + key.length);
		if (brace !== -1) {
			const raw = readJsonObject(text, brace);
			if (raw !== void 0) found.push(raw);
		}
		index = text.indexOf(key, index + key.length);
	}
	return found;
}
/** The log files Chromium keeps live records in. */
function levelDbFileNames(entries) {
	return entries.filter((name) => name.endsWith(".log") || name.endsWith(".ldb"));
}
/**
* Read every log file in `dir`, oldest-first by name. `latin1` keeps every byte
* so offsets stay honest; the JSON we want is pure ASCII either way.
*/
async function readLevelDbTexts(dir) {
	const names = levelDbFileNames(await readdir(dir)).sort();
	const texts = [];
	for (const name of names) texts.push(await readFile(join(dir, name), "latin1"));
	return texts;
}
/**
* A cheap fingerprint of the directory's contents. Callers memoize on it so a
* polling reader does not re-scan a multi-megabyte log on every tick.
*/
async function fingerprintLevelDbDir(dir) {
	let fingerprint = dir;
	try {
		const info = await stat(dir);
		fingerprint = `${dir}:${info.mtimeMs}:${info.size}`;
		for (const name of levelDbFileNames(await readdir(dir))) {
			const file = await stat(join(dir, name));
			fingerprint += `|${name}:${file.mtimeMs}:${file.size}`;
		}
	} catch {}
	return fingerprint;
}
// src/points.ts
/**
* Read Loomy's own points summary straight off disk.
*
* Loomy is an Electron app whose renderer keeps the account's points summary in
* `localStorage` under the key `loomy-points-summary`, shaped
* `{ balance, dailyBalance, updatedAt, … }`. Loomy's own sidebar reads that
* cache to render 永久积分 / 每日赠送积分, so the numbers the card shows are
* the same numbers the user sees in the app.
*
* There is no documented HTTP endpoint for this: the model gateway at
* `loomyad.xunfei.cn` answers 404 for `/v1/credits`, and the points calls the
* renderer makes go through `window.electronAPI.points.*` IPC, which only the
* running app can serve. Reading the cache is therefore the only external way
* to get these numbers, and it is read-only.
*
* Chromium's `localStorage` lives in a LevelDB log, which is append-only: a
* key's old values stay in the file behind newer ones. We parse every candidate
* record and keep the newest by `updatedAt` rather than trusting file order.
*
* @module dsh-loomy-connect/points
*/
/** The localStorage key Loomy's renderer writes the points summary to. */
const LOOMY_POINTS_KEY = "loomy-points-summary";
/**
* Candidate locations of Loomy's Electron `Local Storage/leveldb` cache,
* most-likely platform first. Loomy is an Electron app, so its data dir
* follows the platform convention: macOS `~/Library/Application Support/loomy`,
* Windows `%APPDATA%/loomy`. Searching every candidate keeps the points card
* working on whichever of the two Loomy was installed on.
*/
function defaultLoomyLocalStorageCandidates() {
	const appData = process.env.APPDATA;
	const candidates = [join(homedir(), "Library", "Application Support", "loomy", "Local Storage", "leveldb")];
	if (appData !== void 0) candidates.push(join(appData, "loomy", "Local Storage", "leveldb"));
	return candidates;
}
/** The first existing localStorage dir, or the primary platform default when none yet. */
function defaultLoomyLocalStorageDir() {
	for (const candidate of defaultLoomyLocalStorageCandidates()) if (existsSync(candidate)) return candidate;
	return defaultLoomyLocalStorageCandidates()[0];
}
/** Parse one cached record, keeping only the fields the card renders. */
function parseLoomyPointsRecord(raw) {
	try {
		const value = JSON.parse(raw);
		if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
		const record = value;
		const permanent = Number(record.balance);
		const daily = Number(record.dailyBalance);
		if (!Number.isFinite(permanent) && !Number.isFinite(daily)) return void 0;
		const updatedAt = typeof record.updatedAt === "string" ? record.updatedAt : void 0;
		return {
			permanent: Number.isFinite(permanent) ? permanent : 0,
			daily: Number.isFinite(daily) ? daily : 0,
			...updatedAt === void 0 ? {} : { updatedAt }
		};
	} catch {
		return;
	}
}
/** Every cached summary in one LevelDB log, oldest first. */
function extractLoomyPoints(text) {
	const found = [];
	for (const raw of extractLevelDbRecords(text, LOOMY_POINTS_KEY)) {
		const parsed = parseLoomyPointsRecord(raw);
		if (parsed !== void 0) found.push(parsed);
	}
	return found;
}
/** Newest record wins; `updatedAt` decides, file order breaks ties. */
function newestLoomyPoints(records) {
	let best;
	for (const record of records) {
		if (best === void 0) {
			best = record;
			continue;
		}
		const bestTime = best.updatedAt === void 0 ? -Infinity : Date.parse(best.updatedAt);
		if ((record.updatedAt === void 0 ? -Infinity : Date.parse(record.updatedAt)) >= bestTime) best = record;
	}
	return best;
}
/**
* Memoize on the directory's mtime/size so a polling card does not re-read a
* multi-megabyte log on every tick.
*/
let cache;
/**
* Read the account's points summary from Loomy's localStorage.
*
* Returns `undefined` when Loomy has never cached a summary (or is not
* installed) so the card can degrade instead of showing a bogus zero.
*/
async function readLoomyPoints(dir) {
	const path = dir ?? process.env.LOOMY_LOCAL_STORAGE_DIR ?? defaultLoomyLocalStorageDir();
	const fingerprint = await fingerprintLevelDbDir(path);
	if (cache !== void 0 && cache.key === fingerprint) return cache.value;
	const records = [];
	try {
		for (const text of await readLevelDbTexts(path)) records.push(...extractLoomyPoints(text));
	} catch {
		cache = {
			key: fingerprint,
			value: void 0
		};
		return;
	}
	const value = newestLoomyPoints(records);
	cache = {
		key: fingerprint,
		value
	};
	return value;
}
/** Drop the memoized read; tests and the status route use this. */
function resetLoomyPointsCache() {
	cache = void 0;
}
/**
* The `localStorage` key Loomy's renderer keeps the sign-in session under.
*
* Only the Windows build relies on it: there Loomy keeps the session in the
* renderer's own storage and never writes the `auth-session.json` sidecar the
* macOS build leaves in its Electron data dir.
*/
const LOOMY_AUTH_SESSION_KEY = "loomy-auth-session";
/** Loomy's OpenCode-style config home: `~/.config` on macOS. */
function configHome() {
	return join(homedir(), ".config");
}
/**
* Candidate locations of Loomy's desktop sign-in session, most-likely platform
* first. Loomy is an Electron app, so its data dir follows the platform
* convention: macOS `~/Library/Application Support/loomy`, Windows
* `%APPDATA%/loomy`. Searching every candidate keeps the plugin working
* whichever of the two it was installed on.
*/
function defaultLoomyAuthCandidates() {
	const appData = process.env.APPDATA;
	const candidates = [join(homedir(), "Library", "Application Support", "loomy", "auth-session.json")];
	if (appData !== void 0) candidates.push(join(appData, "loomy", "auth-session.json"));
	return candidates;
}
/** The first existing auth file, or the primary platform default when none yet. */
function defaultLoomyAuthPath() {
	for (const candidate of defaultLoomyAuthCandidates()) if (existsSync(candidate)) return candidate;
	return defaultLoomyAuthCandidates()[0];
}
/**
* Candidate locations of Loomy's generated OpenCode model config, most-likely
* platform first. macOS uses `~/.config/loomy-opencode`; on Windows the same
* layout lands under `%APPDATA%/loomy-opencode`.
*/
function defaultLoomyConfigCandidates() {
	const appData = process.env.APPDATA;
	const candidates = [join(configHome(), "loomy-opencode", "opencode.json")];
	if (appData !== void 0) candidates.push(join(appData, "loomy-opencode", "opencode.json"));
	return candidates;
}
/** The first existing config file, or the primary platform default when none yet. */
function defaultLoomyConfigPath() {
	for (const candidate of defaultLoomyConfigCandidates()) if (existsSync(candidate)) return candidate;
	return defaultLoomyConfigCandidates()[0];
}
/**
* Mask an 11-digit mainland-China phone for display: `132****2249`.
*
* The macOS build stores `phone` already masked; the Windows build keeps the
* raw number there and the masked form in a separate field. Masking here —
* rather than trusting either field — keeps one full number off the card.
*/
function maskPhone(value) {
	if (value.includes("*")) return value;
	if (/^\d{11}$/.test(value)) return `${value.slice(0, 3)}****${value.slice(7)}`;
	if (value.length <= 4) return value;
	return `${value.slice(0, Math.ceil(value.length / 3))}****${value.slice(-Math.ceil(value.length / 4))}`;
}
function parseLoomyAuth(text) {
	try {
		const value = JSON.parse(text);
		if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
		const record = value;
		const session = typeof record.session === "string" ? record.session.trim() : "";
		const userId = typeof record.userid === "string" ? record.userid.trim() : "";
		if (session === "" || userId === "") return void 0;
		const string = (field) => typeof field === "string" ? field.trim() : "";
		const phone = string(record.maskedPhone) || string(record.phone);
		return {
			session,
			userId,
			...phone === "" ? {} : { maskedPhone: maskPhone(phone) }
		};
	} catch {
		return;
	}
}
/** When Loomy last signed the session in, or -Infinity when it does not say. */
function loggedInAtOf(raw) {
	try {
		const value = JSON.parse(raw);
		if (typeof value !== "object" || value === null) return -Infinity;
		const at = value.loggedInAt;
		if (typeof at !== "string") return -Infinity;
		const parsed = Date.parse(at);
		return Number.isNaN(parsed) ? -Infinity : parsed;
	} catch {
		return -Infinity;
	}
}
/**
* Every session cached in one LevelDB log, oldest first.
*
* The log is append-only, so several records can share the key; `loggedInAt`
* decides which is current rather than file order.
*/
function extractLoomyAuthSessions(text) {
	const found = [];
	for (const raw of extractLevelDbRecords(text, LOOMY_AUTH_SESSION_KEY)) {
		const credential = parseLoomyAuth(raw);
		if (credential !== void 0) found.push({
			credential,
			time: loggedInAtOf(raw)
		});
	}
	found.sort((a, b) => a.time - b.time);
	return found.map((entry) => entry.credential);
}
/** The newest session in Loomy's localStorage, or undefined when there is none. */
async function readLoomySessionFromStorage(dir) {
	const path = dir ?? process.env.LOOMY_LOCAL_STORAGE_DIR ?? defaultLoomyLocalStorageDir();
	try {
		const sessions = [];
		for (const text of await readLevelDbTexts(path)) sessions.push(...extractLoomyAuthSessions(text));
		return sessions.at(-1);
	} catch {
		return;
	}
}
async function readLoomyCredential(authFile) {
	const override = authFile ?? process.env["LOOMY_AUTH_FILE"];
	const path = override ?? defaultLoomyAuthPath();
	const text = await readFile(path, "utf8").catch(() => void 0);
	if (text !== void 0) {
		const credential = parseLoomyAuth(text);
		if (credential !== void 0) return credential;
		if (override !== void 0) throw new Error(`Loomy sign-in file is not usable: ${path}`);
	}
	const stored = await readLoomySessionFromStorage();
	if (stored !== void 0) return stored;
	throw new Error("Loomy is not signed in. Sign in through the Loomy desktop app first.");
}
// src/upstream.ts
const LOOMY_API_BASE = "https://loomyad.xunfei.cn/api/v1";
var LoomyUpstreamClient = class {
	/**
	* The account's model list, carrying Loomy's own rate labels.
	*
	* Preferred over Loomy's generated OpenCode config: it is the same list the
	* app renders, it exists on every platform, and it is the only source that
	* says what each model costs.
	*/
	async models(credential, signal) {
		const response = await fetch(`${LOOMY_API_BASE}/models`, {
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${credential.session}`,
				token: credential.session,
				"X-User-Id": credential.userId
			},
			...signal === void 0 ? {} : { signal }
		});
		if (!response.ok) throw new Error(`Loomy model list failed (HTTP ${response.status})`);
		return response.text();
	}
	async chatStream(credential, body, signal) {
		const response = await fetch(`${LOOMY_API_BASE}/chat/completions`, {
			method: "POST",
			headers: {
				Accept: "text/event-stream",
				"Content-Type": "application/json",
				Authorization: `Bearer ${credential.session}`,
				token: credential.session,
				"X-User-Id": credential.userId
			},
			body,
			...signal === void 0 ? {} : { signal }
		});
		if (!response.ok) throw new Error(`Loomy request failed (HTTP ${response.status}): ${(await response.text()).slice(0, 400)}`);
		return response;
	}
};
/** Preserve tool calls; add the options Loomy sends for agent conversations. */
function prepareLoomyBody(source) {
	try {
		const value = JSON.parse(source);
		if (typeof value !== "object" || value === null || Array.isArray(value)) return source;
		const body = value;
		body.stream = true;
		if (typeof body.reasoning_effort === "string") body.reasoningEffort = body.reasoning_effort;
		if (Array.isArray(body.messages)) {
			for (const item of body.messages) if (typeof item === "object" && item !== null && item.role === "developer") item.role = "system";
		}
		return JSON.stringify(body);
	} catch {
		return source;
	}
}
// src/catalog.ts
/** Discover the models Loomy currently offers, with the rates it bills them at. */
/**
* Last resort when neither the API nor Loomy's own config can be read.
*
* A snapshot of Loomy's text models, so an offline start still yields a usable
* provider instead of an empty one.
*/
const FALLBACK = [
	{
		id: "deepseek-v4-flash-0731",
		name: "DeepSeek V4 Flash 0731",
		contextWindow: 1048576,
		maxTokens: 384e3,
		supportsImages: false,
		reasoning: true
	},
	{
		id: "mimo-v2.5",
		name: "MiMo V2.5",
		contextWindow: 1048576,
		maxTokens: 131072,
		supportsImages: true,
		reasoning: true
	},
	{
		id: "MiniMax-M3",
		name: "MiniMax M3",
		contextWindow: 1048576,
		maxTokens: 512e3,
		supportsImages: true,
		reasoning: true
	},
	{
		id: "Kimi-k2.6",
		name: "Kimi k2.6",
		contextWindow: 262144,
		maxTokens: 65536,
		supportsImages: true,
		reasoning: true
	},
	{
		id: "qwen-3.8-max",
		name: "Qwen 3.8 Max",
		contextWindow: 1e6,
		maxTokens: 65536,
		supportsImages: false,
		reasoning: true
	},
	{
		id: "GLM-5.3-Flash",
		name: "GLM 5.3 Flash",
		contextWindow: 1048576,
		maxTokens: 131072,
		supportsImages: true,
		reasoning: true
	},
	{
		id: "qwen3.8-flash",
		name: "Qwen 3.8 Flash",
		contextWindow: 1e6,
		maxTokens: 131072,
		supportsImages: true,
		reasoning: true
	},
	{
		id: "DeepSeek-V4-Pro-0813",
		name: "DeepSeek V4 Pro 0813",
		contextWindow: 1e6,
		maxTokens: 393216,
		supportsImages: false,
		reasoning: true
	},
	{
		id: "spark-x",
		name: "Spark X2.5",
		contextWindow: 1048576,
		maxTokens: 65536,
		supportsImages: false,
		reasoning: true
	},
	{
		id: "doubao-seed-2.0-mini",
		name: "Doubao Seed 2.0 mini",
		contextWindow: 262144,
		maxTokens: 131072,
		supportsImages: true,
		reasoning: true
	},
	{
		id: "qwen3.5-flash",
		name: "Qwen3.5 Flash",
		contextWindow: 1e6,
		maxTokens: 65536,
		supportsImages: true,
		reasoning: true
	}
];
/** A positive number, or `undefined` when the source does not carry one. */
function positiveOrUndefined(value) {
	return typeof value === "number" && value > 0 ? value : void 0;
}
/**
* Loomy prints the billing rate inside the model name — `…（x3.0）`,
* `…(x12.0)` — and flags giveaways there too, as `…（限时免费）`.
*/
const RATE_TAG = /[（(]\s*x\s*([0-9]+(?:\.[0-9]+)?)\s*[）)]/iu;
const PROMO_TAG = /[（(]([^（）()]*免费[^（）()]*)[）)]/u;
function rateOf(name) {
	const match = RATE_TAG.exec(name);
	if (match?.[1] === void 0) return void 0;
	const value = Number(match[1]);
	return Number.isFinite(value) ? value : void 0;
}
function promoOf(name) {
	return PROMO_TAG.exec(name)?.[1]?.trim();
}
/** Read a model entry out of Loomy's `/v1/models` list. */
function fromApiEntry(entry) {
	const id = typeof entry.id === "string" ? entry.id.trim() : "";
	if (id === "") return void 0;
	const name = typeof entry.name === "string" && entry.name.trim() !== "" ? entry.name.trim() : id;
	const capabilities = typeof entry.capabilities === "object" && entry.capabilities !== null && !Array.isArray(entry.capabilities) ? entry.capabilities : {};
	const arrayOf = (value) => Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
	const input = arrayOf(capabilities.input_modalities);
	const output = arrayOf(capabilities.output_modalities);
	const image = entry.type === "image" || output.length > 0 && !output.includes("text");
	return {
		id,
		name,
		contextWindow: positiveOrUndefined(entry.context_length),
		maxTokens: positiveOrUndefined(entry.max_output_tokens),
		supportsImages: input.includes("image"),
		reasoning: capabilities.reasoning === true,
		...image ? { image: true } : {},
		...rateOf(name) === void 0 ? {} : { rate: rateOf(name) },
		...promoOf(name) === void 0 ? {} : { promo: promoOf(name) }
	};
}
/** Parse Loomy's `/v1/models` response; every entry that has an id survives. */
function parseLoomyApiModels(text) {
	try {
		const document = JSON.parse(text);
		if (typeof document !== "object" || document === null) return [];
		const data = document.data;
		if (!Array.isArray(data)) return [];
		const models = [];
		for (const entry of data) {
			if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
			const model = fromApiEntry(entry);
			if (model !== void 0) models.push(model);
		}
		return models;
	} catch {
		return [];
	}
}
/** Parse Loomy's generated OpenCode config, the source the macOS build writes. */
function parseLoomyModels(text) {
	try {
		const document = JSON.parse(text);
		if (typeof document !== "object" || document === null || Array.isArray(document)) return [];
		const provider = document.provider;
		if (typeof provider !== "object" || provider === null || Array.isArray(provider)) return [];
		const imodel = provider.imodel;
		if (typeof imodel !== "object" || imodel === null || Array.isArray(imodel)) return [];
		const models = imodel.models;
		if (typeof models !== "object" || models === null || Array.isArray(models)) return [];
		const result = [];
		for (const [id, value] of Object.entries(models)) {
			if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
			const model = value;
			const modalities = model.modalities;
			const input = Array.isArray(modalities?.input) ? modalities.input : [];
			const output = Array.isArray(modalities?.output) ? modalities.output : ["text"];
			const name = typeof model.name === "string" && model.name.trim() !== "" ? model.name : id;
			const limit = model.limit;
			result.push({
				id,
				name,
				contextWindow: positiveOrUndefined(limit?.context),
				maxTokens: positiveOrUndefined(limit?.output),
				supportsImages: input.includes("image"),
				reasoning: model.reasoning === true || typeof model.variants === "object",
				...!output.includes("text") ? { image: true } : {},
				...rateOf(name) === void 0 ? {} : { rate: rateOf(name) },
				...promoOf(name) === void 0 ? {} : { promo: promoOf(name) }
			});
		}
		return result;
	} catch {
		return [];
	}
}
/**
* The account's model list.
*
* Loomy's `/v1/models` is authoritative and carries the rates, so it is the
* preferred source; the generated OpenCode config is the fallback for builds
* or sessions where the API cannot be reached.
*/
var LoomyCatalog = class {
	served = FALLBACK;
	discovered = FALLBACK;
	/** Models DSH can actually call. */
	current() {
		return this.served;
	}
	/** Everything Loomy lists, image generators included, for the card to show. */
	all() {
		return this.discovered;
	}
	accept(models) {
		if (models.length === 0) return;
		this.discovered = models;
		const text = models.filter((model) => model.image !== true);
		if (text.length > 0) this.served = text;
	}
	async refreshFromApi(credential, signal) {
		this.accept(parseLoomyApiModels(await new LoomyUpstreamClient().models(credential, signal)));
	}
	async refreshFromFile(configFile) {
		const path = configFile ?? process.env["LOOMY_CONFIG_FILE"] ?? defaultLoomyConfigPath();
		this.accept(parseLoomyModels(await readFile(path, "utf8")));
	}
};
// src/adapter.ts
const LOOMY_PROVIDER = "loomy";
const inertAuth$1 = {
	credentials: {
		async read() {},
		async list() {
			return [];
		},
		async modify() {
			throw new Error("Loomy credentials are managed by the Loomy desktop app");
		},
		async delete() {}
	},
	authContext: {
		async env() {},
		async fileExists() {
			return false;
		}
	}
};
const noCost$1 = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0
};
function modelFields$1(model, baseUrl) {
	return {
		id: model.id,
		name: model.name,
		provider: LOOMY_PROVIDER,
		api: "openai-completions",
		baseUrl,
		input: model.supportsImages ? ["text", "image"] : ["text"],
		reasoning: model.reasoning,
		...model.reasoning ? { thinkingLevelMap: {
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
			max: null
		} } : {},
		contextWindow: model.contextWindow ?? 128e3,
		maxTokens: model.maxTokens ?? 16384,
		cost: noCost$1
	};
}
function createLoomyAdapter(catalog, shim, host = {}) {
	const models = () => catalog.current().map((model) => modelFields$1(model, `${shim.baseUrl()}/v1`));
	const provider = {
		...createProvider({
			id: LOOMY_PROVIDER,
			name: "Loomy",
			models: models(),
			api: openAICompletionsApi(),
			auth: { apiKey: {
				name: "Loomy desktop session (loopback gateway)",
				/**
				* pi-ai hands the request-level override the adapter supplies through
				* `resolveApiKey` back here as `credential.key`, and treats an
				* `undefined` return as "this provider is not configured" — the stream
				* then ends in a PI_AI_ERROR without ever reaching the gateway.
				*
				* The value consumed here is the gateway's per-process secret, never
				* the Loomy session token: the gateway resolves that from disk itself,
				* once per request.
				*/
				resolve({ credential }) {
					const apiKey = credential?.key ?? shim.token();
					return Promise.resolve({
						auth: { apiKey },
						source: "Loomy desktop session"
					});
				}
			} }
		}),
		getModels: models
	};
	const profile = {
		provider: LOOMY_PROVIDER,
		displayName: "Loomy",
		streamIdleTimeoutMs: 12e5,
		retryPolicy: resolveRetryPolicy(void 0, "dsh-loomy-connect retryPolicy"),
		configuredMaxTokens: /* @__PURE__ */ new Map(),
		modelErrors: /* @__PURE__ */ new Map(),
		maxRequestImageBytes: 20971520,
		maxRequestImages: 10,
		imageOffloadCountQuantum: 10,
		requestImagePixelBudget: 4194304,
		requestImageMaxBytes: 1048576,
		piProvider: provider
	};
	let profiles = /* @__PURE__ */ new Map([[LOOMY_PROVIDER, profile]]);
	return {
		adapter: new PiAiAdapter({
			profiles: () => profiles,
			auth: inertAuth$1,
			resolveApiKey: async () => shim.token(),
			...host.resolveAttachments === void 0 ? {} : { resolveAttachments: host.resolveAttachments },
			...host.resolveImageAccess === void 0 ? {} : { resolveImageAccess: host.resolveImageAccess }
		}),
		invalidate() {
			profiles = /* @__PURE__ */ new Map([[LOOMY_PROVIDER, profile]]);
		}
	};
}
// src/guard.ts
var GuardError = class extends Error {
	kind;
	retryAfterMs;
	constructor(kind, message, retryAfterMs) {
		super(message);
		this.kind = kind;
		this.retryAfterMs = retryAfterMs;
		this.name = "GuardError";
	}
};
const MINUTE_MS = 6e4;
const HOUR_MS = 60 * MINUTE_MS;
const MAX_RETRY_AFTER_MS = 6e4;
function defaultSleep(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted === true) {
			reject(signal.reason ?? /* @__PURE__ */ new Error("aborted"));
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason ?? /* @__PURE__ */ new Error("aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
/** Parse `Retry-After` in seconds or HTTP-date form; `undefined` when absent. */
function parseRetryAfter(value, now = Date.now) {
	if (value === null || value.trim() === "") return void 0;
	const seconds = Number(value.trim());
	if (Number.isFinite(seconds) && seconds >= 0) return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1e3));
	const date = Date.parse(value);
	return Number.isNaN(date) ? void 0 : Math.min(MAX_RETRY_AFTER_MS, Math.max(0, date - now()));
}
/** Rough token estimate for quota accounting; deliberately conservative. */
function estimateRequestTokens(body) {
	return Math.max(1, Math.ceil(body.length / 3));
}
function isAborted(signal) {
	return signal?.aborted === true;
}
function isAbortError(error) {
	return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}
/**
* One guard instance per upstream provider.
*
* `run` acquires a single slot for the whole logical request, including its
* retries, so retrying an upstream failure never amplifies the configured rate.
*/
var UpstreamGuard = class {
	now;
	sleep;
	minIntervalMs;
	maxRequestsPerMinute;
	maxRequestsPerHour;
	maxConcurrency;
	maxTokensPerHour;
	maxRetries;
	retryBaseMs;
	retryMaxMs;
	failureThreshold;
	cooldownMs;
	requestTimes = [];
	tokenTimes = [];
	active = 0;
	concurrencyWaiters = [];
	lastAcceptedAt = -Infinity;
	queue = Promise.resolve();
	consecutiveFailures = 0;
	openedAt = -Infinity;
	state = "closed";
	halfOpenInFlight = false;
	requests = 0;
	rejected = 0;
	retries = 0;
	failures = 0;
	constructor(options = {}) {
		this.now = options.now ?? Date.now;
		this.sleep = options.sleep ?? defaultSleep;
		this.minIntervalMs = options.minIntervalMs ?? 1200;
		this.maxRequestsPerMinute = options.maxRequestsPerMinute ?? 20;
		this.maxRequestsPerHour = options.maxRequestsPerHour ?? 600;
		this.maxConcurrency = options.maxConcurrency ?? 2;
		this.maxTokensPerHour = options.maxTokensPerHour ?? 2e6;
		this.maxRetries = options.maxRetries ?? 2;
		this.retryBaseMs = options.retryBaseMs ?? 800;
		this.retryMaxMs = options.retryMaxMs ?? 8e3;
		this.failureThreshold = options.failureThreshold ?? 5;
		this.cooldownMs = options.cooldownMs ?? 6e4;
	}
	/** A snapshot of the guard's counters, safe to expose in a status document. */
	stats() {
		this.refreshCircuit();
		this.prune();
		const now = this.now();
		return {
			requests: this.requests,
			rejected: this.rejected,
			retries: this.retries,
			failures: this.failures,
			circuit: this.state,
			requestsLastMinute: this.requestTimes.filter((at) => now - at < MINUTE_MS).length,
			requestsLastHour: this.requestTimes.length,
			tokensLastHour: this.tokenTimes.reduce((sum, entry) => sum + entry.tokens, 0),
			active: this.active
		};
	}
	/** Forget all counters and close the circuit (for status-card refresh). */
	reset() {
		this.requestTimes = [];
		this.tokenTimes = [];
		this.active = 0;
		this.wakeConcurrencyWaiters();
		this.lastAcceptedAt = -Infinity;
		this.consecutiveFailures = 0;
		this.openedAt = -Infinity;
		this.state = "closed";
		this.halfOpenInFlight = false;
		this.requests = 0;
		this.rejected = 0;
		this.retries = 0;
		this.failures = 0;
	}
	/**
	* Execute one upstream call under the guard.
	*
	* Retries only the *connection-establishment* phase: once a 2xx response is
	* returned, its body is streamed to the caller and is never replayed.
	*/
	async run(estimatedTokens, attempt, signal) {
		const lease = await this.acquire(estimatedTokens, signal);
		let attemptNo = 0;
		try {
			for (;;) {
				if (isAborted(signal)) throw signal?.reason ?? /* @__PURE__ */ new Error("aborted");
				let response;
				try {
					response = await attempt();
				} catch (error) {
					if (isAborted(signal) || isAbortError(error)) throw error;
					if (!await this.backoff(attemptNo, void 0, signal)) {
						lease.settle(false);
						throw error;
					}
					attemptNo += 1;
					continue;
				}
				if (response.status === 429 || response.status >= 500) {
					const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), this.now);
					await response.body?.cancel().catch(() => {});
					if (!await this.backoff(attemptNo, retryAfterMs, signal)) {
						lease.settle(false);
						return response;
					}
					attemptNo += 1;
					continue;
				}
				lease.settle(response.ok);
				return response;
			}
		} finally {
			lease.release();
		}
	}
	prune() {
		const now = this.now();
		this.requestTimes = this.requestTimes.filter((at) => now - at < HOUR_MS);
		this.tokenTimes = this.tokenTimes.filter((entry) => now - entry.at < HOUR_MS);
	}
	refreshCircuit() {
		if (this.state === "open" && this.now() - this.openedAt >= this.cooldownMs) {
			this.state = "half-open";
			this.halfOpenInFlight = false;
		}
	}
	/**
	* Serialize admission so the minimum interval and the concurrency ceiling
	* cannot be raced by parallel requests arriving in the same tick.
	*/
	async acquire(estimatedTokens, signal) {
		const prior = this.queue;
		let releaseQueue;
		this.queue = new Promise((resolve) => {
			releaseQueue = resolve;
		});
		await prior;
		try {
			this.refreshCircuit();
			if (this.state === "open") {
				this.rejected += 1;
				throw new GuardError("circuit_open", "upstream circuit is open; try again later", this.cooldownMs);
			}
			if (this.state === "half-open" && this.halfOpenInFlight) {
				this.rejected += 1;
				throw new GuardError("circuit_open", "upstream circuit is half-open; one probe in flight", this.cooldownMs);
			}
			this.prune();
			const now = this.now();
			const minute = this.requestTimes.filter((at) => now - at < MINUTE_MS).length;
			const hour = this.requestTimes.length;
			const tokens = this.tokenTimes.reduce((sum, entry) => sum + entry.tokens, 0);
			if (minute >= this.maxRequestsPerMinute || hour >= this.maxRequestsPerHour || tokens + estimatedTokens > this.maxTokensPerHour) {
				this.rejected += 1;
				throw new GuardError("quota_exceeded", "upstream usage quota exceeded; slow down", minute >= this.maxRequestsPerMinute || tokens + estimatedTokens > this.maxTokensPerHour ? MINUTE_MS : HOUR_MS);
			}
			const wait = this.minIntervalMs - (now - this.lastAcceptedAt);
			if (wait > 0) await this.sleep(wait, signal);
			while (this.active >= this.maxConcurrency) await new Promise((resolve, reject) => {
				const waiter = () => {
					signal?.removeEventListener("abort", onAbort);
					resolve();
				};
				const onAbort = () => {
					const index = this.concurrencyWaiters.indexOf(waiter);
					if (index >= 0) this.concurrencyWaiters.splice(index, 1);
					reject(signal?.reason ?? /* @__PURE__ */ new Error("aborted"));
				};
				this.concurrencyWaiters.push(waiter);
				signal?.addEventListener("abort", onAbort, { once: true });
			});
			const acceptedAt = this.now();
			this.lastAcceptedAt = acceptedAt;
			this.requestTimes.push(acceptedAt);
			this.tokenTimes.push({
				at: acceptedAt,
				tokens: estimatedTokens
			});
			this.requests += 1;
			this.active += 1;
			if (this.state === "half-open") this.halfOpenInFlight = true;
			let settled = false;
			return {
				settle: (ok) => {
					if (settled) return;
					settled = true;
					if (ok) {
						this.consecutiveFailures = 0;
						if (this.state === "half-open") {
							this.state = "closed";
							this.halfOpenInFlight = false;
						}
					} else {
						this.failures += 1;
						this.consecutiveFailures += 1;
						if (this.state === "half-open" || this.consecutiveFailures >= this.failureThreshold) {
							this.state = "open";
							this.openedAt = this.now();
							this.halfOpenInFlight = false;
						}
					}
				},
				release: () => {
					this.active = Math.max(0, this.active - 1);
					this.wakeConcurrencyWaiters();
				}
			};
		} finally {
			releaseQueue();
		}
	}
	wakeConcurrencyWaiters() {
		if (this.active < this.maxConcurrency && this.concurrencyWaiters.length > 0) this.concurrencyWaiters.shift()?.();
	}
	/** Returns true when another attempt should be made. */
	async backoff(attemptNo, retryAfterMs, signal) {
		if (attemptNo >= this.maxRetries) return false;
		const exponential = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** attemptNo);
		const jitter = .8 + Math.random() * .4;
		const delay = Math.min(MAX_RETRY_AFTER_MS, Math.max(retryAfterMs ?? 0, exponential * jitter));
		this.retries += 1;
		await this.sleep(delay, signal);
		return true;
	}
};
/** Build a fixed header set; callers cannot smuggle arbitrary headers upstream. */
function normalizeHeaders(entries) {
	const result = {};
	for (const [key, value] of Object.entries(entries)) {
		if (value === void 0 || value === "") continue;
		if (!/^[A-Za-z0-9-]+$/u.test(key)) continue;
		result[key] = value.trim().replace(/[\r\n]/gu, "");
	}
	return result;
}
/** Guard options parsed from environment variables, shared by all providers. */
function guardOptionsFromEnv() {
	const num = (name) => {
		const raw = process.env[name];
		if (raw === void 0 || raw.trim() === "") return void 0;
		const value = Number(raw);
		return Number.isFinite(value) && value >= 0 ? value : void 0;
	};
	return {
		minIntervalMs: num("DLC_MIN_INTERVAL_MS"),
		maxRequestsPerMinute: num("DLC_MAX_RPM"),
		maxRequestsPerHour: num("DLC_MAX_RPH"),
		maxConcurrency: num("DLC_MAX_CONCURRENCY"),
		maxTokensPerHour: num("DLC_MAX_TOKENS_PER_HOUR"),
		maxRetries: num("DLC_MAX_RETRIES"),
		retryBaseMs: num("DLC_RETRY_BASE_MS"),
		retryMaxMs: num("DLC_RETRY_MAX_MS"),
		failureThreshold: num("DLC_CIRCUIT_FAILURE_THRESHOLD"),
		cooldownMs: num("DLC_CIRCUIT_COOLDOWN_MS")
	};
}
// src/loopback.ts
/**
* Shared loopback gates for the plugin's local HTTP surfaces: the credential
* shim and the same-origin web-status route. Both are only ever meant to be
* addressed through the machine's loopback interface.
*
* @module dsh-loomy-connect/loopback
*/
/**
* A `Host` header value names loopback. A DNS-rebinding page (an attacker
* domain re-resolved to 127.0.0.1) still sends its own domain in `Host`, so
* this check drops those before any routing happens.
*/
function loopbackHost(value) {
	if (value === void 0) return false;
	const bare = value.trim().toLowerCase().replace(/^\[|\]$/gu, "").replace(/:\d+$/u, "");
	return bare === "127.0.0.1" || bare === "localhost" || bare === "::1";
}
/**
* A browser-sent `Origin` must be loopback. Non-browser clients (the OpenAI
* client pi-ai drives) send no `Origin` at all and pass.
*/
function loopbackOrigin(value) {
	if (value === void 0 || value.trim() === "") return true;
	try {
		const url = new URL(value);
		return loopbackHost(url.host) && (url.protocol === "http:" || url.protocol === "https:");
	} catch {
		return false;
	}
}
// src/gateway.ts
/**
* Credential-protected loopback gateway shared by every provider.
*
* The DSH side only ever holds the per-process random key; each provider's own
* session token is resolved on demand inside this process and never crosses
* back to the caller. Every upstream call goes through that provider's guard.
*
* @module dsh-loomy-connect/gateway
*/
const REQUEST_BODY_LIMIT = 67108864;
const REQUEST_TIMEOUT_MS = 12e5;
function json$1(res, status, value, headers) {
	const body = JSON.stringify(value);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(body),
		...headers
	});
	res.end(body);
}
function authorized(req, secret) {
	const bearer = /^Bearer\s+(.+)$/iu.exec(req.headers.authorization ?? "")?.[1];
	if (bearer === void 0) return false;
	const a = Buffer.from(bearer);
	const b = Buffer.from(secret);
	return a.length === b.length && timingSafeEqual(a, b);
}
function isJson(req) {
	const type = req.headers["content-type"];
	return typeof type === "string" && type.trim().toLowerCase().startsWith("application/json");
}
async function readBody(req) {
	const chunks = [];
	let length = 0;
	for await (const chunk of req) {
		const buffer = Buffer.from(chunk);
		length += buffer.length;
		if (length > REQUEST_BODY_LIMIT) throw new Error("request body too large");
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}
/** Keep session-shaped strings and upstream details out of local error replies. */
function redactUpstreamError(value) {
	return (value instanceof Error ? value.message : String(value)).replace(/[A-Za-z0-9_-]{24,}/gu, "[redacted]").slice(0, 500);
}
function createProviderGateway(options) {
	const secret = randomBytes(32).toString("base64url");
	const server = createServer((req, res) => {
		handle(req, res);
	});
	const ready = new Promise((resolve, reject) => {
		server.once("listening", resolve);
		server.once("error", reject);
	});
	server.listen(0, "127.0.0.1");
	const baseUrl = () => {
		const address = server.address();
		if (address === null || typeof address === "string") throw new Error("Provider gateway is not listening");
		return `http://127.0.0.1:${address.port}`;
	};
	const { handler } = options;
	async function handle(req, res) {
		if (!loopbackHost(req.headers.host)) return json$1(res, 403, { error: { message: "loopback host required" } });
		if (!loopbackOrigin(req.headers.origin)) return json$1(res, 403, { error: { message: "loopback origin required" } });
		if (!authorized(req, secret)) return json$1(res, 401, { error: { message: "invalid gateway credential" } });
		const url = req.url ?? "/";
		if (req.method === "GET" && url.startsWith("/healthz")) return json$1(res, 200, { ok: true });
		if (req.method === "GET" && url.startsWith("/v1/models")) return json$1(res, 200, {
			object: "list",
			data: handler.models().map((model) => ({
				id: model.id,
				object: "model",
				created: 0,
				owned_by: handler.provider
			}))
		});
		if (req.method !== "POST" || !url.startsWith("/v1/chat/completions")) return json$1(res, 404, { error: { message: "not found" } });
		if (!isJson(req)) return json$1(res, 415, { error: { message: "Content-Type must be application/json" } });
		const controller = new AbortController();
		res.on("close", () => {
			if (!res.writableEnded) controller.abort();
		});
		const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
		try {
			const body = handler.prepareBody(await readBody(req));
			const credential = await handler.credential();
			const response = await handler.guard.run(estimateRequestTokens(body), () => handler.chatStream(credential, body, signal), signal);
			if (!response.ok) {
				const detail = redactUpstreamError((await response.text().catch(() => "")).slice(0, 400));
				return json$1(res, response.status === 429 || response.status === 402 ? response.status : 502, { error: { message: `${handler.provider} upstream failed (HTTP ${response.status})${detail === "" ? "" : `: ${detail}`}` } });
			}
			res.writeHead(200, {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
				"X-Accel-Buffering": "no"
			});
			if (response.body === null) {
				res.end("data: [DONE]\n\n");
				return;
			}
			const stream = Readable.fromWeb(response.body);
			let sawDone = false;
			stream.on("data", (chunk) => {
				if (chunk.includes("[DONE]")) sawDone = true;
			});
			stream.on("error", (error) => {
				handler.logger?.warn(`dsh-loomy-connect: ${handler.provider} upstream stream failed mid-flight`, error);
				if (!sawDone && res.writable) res.end("data: [DONE]\n\n");
			});
			stream.pipe(res);
		} catch (error) {
			if (res.headersSent) {
				res.end();
				return;
			}
			if (error instanceof GuardError) return json$1(res, error.kind === "circuit_open" ? 503 : 429, { error: {
				message: redactUpstreamError(error.message),
				code: error.kind
			} }, error.retryAfterMs === void 0 ? void 0 : { "Retry-After": String(Math.ceil(error.retryAfterMs / 1e3)) });
			json$1(res, 502, { error: { message: redactUpstreamError(error) } });
		}
	}
	return {
		ready,
		baseUrl,
		token: () => secret,
		close: () => new Promise((resolve, reject) => {
			server.close((error) => error === void 0 ? resolve() : reject(error));
			server.closeAllConnections();
		})
	};
}
// src/shim.ts
/** A credential-protected loopback gateway; DSH never receives Loomy's session token. */
/** Resolve a possibly-dynamic auth-file location at call time. */
function resolveAuthFile(value) {
	return typeof value === "function" ? value() : value;
}
function createLoomyShim(options) {
	const client = new LoomyUpstreamClient();
	return createProviderGateway({ handler: {
		provider: "loomy",
		models: () => options.catalog.current(),
		credential: () => readLoomyCredential(resolveAuthFile(options.authFile)),
		prepareBody: prepareLoomyBody,
		chatStream: (credential, body, signal) => client.chatStream(credential, body, signal),
		guard: options.guard ?? new UpstreamGuard(guardOptionsFromEnv()),
		logger: options.logger
	} });
}
// src/status-paths.ts
/** Node-free constants and types shared by the Host and browser halves. */
/** Plugin-owned status endpoint consumed by its browser half. */
const LOOMY_STATUS_PATH = "/plugins/dsh-loomy-connect/status";
// src/web-status.ts
function json(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(payload)
	});
	res.end(payload);
}
/** Strip anything session-shaped before a message crosses to the browser. */
function safeMessage(error) {
	return (error instanceof Error ? error.message : String(error)).replace(/[A-Za-z0-9_-]{24,}/gu, "[redacted]").slice(0, 500);
}
/**
* The request must be addressed to the loopback interface, and a
* browser-attached Origin must be loopback too. The Host check drops
* DNS-rebinding pages (their Host is the attacker's domain, not loopback);
* the card's same-origin fetches carry no Origin and pass on Host alone.
*/
function loopbackRequest(req) {
	return loopbackHost(req.headers.host) && loopbackOrigin(req.headers.origin);
}
/**
* Assemble the card's status document.
*
* `force` re-reads everything before answering: the model list is re-pulled and
* the memoized points read is dropped. Without it the answer is assembled from
* whatever the host already holds, which is what the card's polling wants.
*
* Points come from Loomy's own cache, so a missing or unreadable cache
* degrades to `pointsError` rather than failing the whole document.
*/
async function loomyWebStatus(deps, force = false) {
	if (force) await deps.refresh?.();
	const providers = await deps.providers?.().catch(() => void 0);
	const extras = providers === void 0 || providers.length === 0 ? {} : { providers };
	let credential;
	try {
		credential = await deps.credential();
	} catch {
		return {
			status: "signed-out",
			...extras
		};
	}
	if (credential === void 0) return {
		status: "signed-out",
		...extras
	};
	const models = deps.models?.();
	const status = {
		status: "signed-in",
		modelCount: deps.modelCount(),
		...models === void 0 || models.length === 0 ? {} : { models },
		...credential.maskedPhone === void 0 ? {} : { account: credential.maskedPhone },
		...extras
	};
	try {
		const points = await deps.points();
		if (points === void 0) return status;
		return {
			...status,
			points: {
				permanent: points.permanent,
				daily: points.daily,
				...points.updatedAt === void 0 ? {} : { updatedAt: points.updatedAt }
			}
		};
	} catch (error) {
		return {
			...status,
			pointsError: safeMessage(error)
		};
	}
}
/** The status route's request handler, extracted so tests can mount it on a bare server. */
function loomyStatusHandler(deps) {
	return async (req, res) => {
		if (req.method !== "GET") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		const url = new URL(req.url ?? "/", "http://localhost");
		try {
			json(res, 200, await loomyWebStatus(deps, url.searchParams.get("refresh") === "1"));
		} catch (error) {
			json(res, 500, { error: safeMessage(error) });
		}
	};
}
/** Mount the GET status route on an optional webServer context. */
function registerLoomyStatusRoute(ctx, deps) {
	ctx.effect(() => {
		const dispose = ctx.webServer.register({
			kind: "exact",
			path: LOOMY_STATUS_PATH,
			handler: loomyStatusHandler(deps)
		});
		return () => {
			dispose();
		};
	}, "dsh-loomy-connect: Web status route");
}
// src/providers/adapter.ts
/** Shared pi-ai provider adapter for non-Loomy upstreams. */
const inertAuth = {
	credentials: {
		async read() {},
		async list() {
			return [];
		},
		async modify() {
			throw new Error("Credentials are managed by the desktop app");
		},
		async delete() {}
	},
	authContext: {
		async env() {},
		async fileExists() {
			return false;
		}
	}
};
const noCost = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0
};
function modelFields(model, provider, baseUrl) {
	const label = [
		model.name,
		model.rate,
		model.promo
	].filter((part) => part !== void 0 && part !== "").join(" · ");
	return {
		id: model.id,
		name: label,
		provider,
		api: "openai-completions",
		baseUrl,
		input: model.supportsImages === true ? ["text", "image"] : ["text"],
		reasoning: model.reasoning === true,
		...model.reasoning === true ? { thinkingLevelMap: {
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max"
		} } : {},
		contextWindow: model.contextWindow ?? 2e5,
		maxTokens: model.maxTokens ?? 32e3,
		cost: noCost
	};
}
/** Build the adapter pointing at a provider's own loopback gateway. */
function createProviderGatewayAdapter(options) {
	const models = () => options.models().map((model) => modelFields(model, options.provider, `${options.baseUrl()}/v1`));
	const provider = {
		...createProvider({
			id: options.provider,
			name: options.displayName,
			models: models(),
			api: openAICompletionsApi(),
			auth: { apiKey: {
				name: `${options.displayName} desktop session (loopback gateway)`,
				resolve({ credential }) {
					const apiKey = credential?.key ?? options.token();
					return Promise.resolve({
						auth: { apiKey },
						source: `${options.displayName} desktop session`
					});
				}
			} }
		}),
		getModels: models
	};
	const profile = {
		provider: options.provider,
		displayName: options.displayName,
		streamIdleTimeoutMs: 3e5,
		retryPolicy: resolveRetryPolicy(void 0, `dsh-loomy-connect ${options.provider} retryPolicy`),
		configuredMaxTokens: /* @__PURE__ */ new Map(),
		modelErrors: /* @__PURE__ */ new Map(),
		maxRequestImageBytes: 20971520,
		maxRequestImages: 10,
		imageOffloadCountQuantum: 10,
		requestImagePixelBudget: 4194304,
		requestImageMaxBytes: 1048576,
		piProvider: provider
	};
	const profiles = /* @__PURE__ */ new Map([[options.provider, profile]]);
	return new PiAiAdapter({
		profiles: () => profiles,
		auth: inertAuth,
		resolveApiKey: async () => options.token(),
		...options.host?.resolveAttachments === void 0 ? {} : { resolveAttachments: options.host.resolveAttachments },
		...options.host?.resolveImageAccess === void 0 ? {} : { resolveImageAccess: options.host.resolveImageAccess }
	});
}
// src/providers/workbuddy/auth.ts
/**
* Read-only WorkBuddy desktop credential discovery.
*
* The desktop app never has its files modified by this plugin. An expired
* access token can be refreshed in memory through the app's own refresh
* endpoint, but the refreshed token is never written back to disk.
*/
const WORKBUDDY_AUTH_FILE_ENV = "WORKBUDDY_AUTH_FILE";
const WORKBUDDY_TOKEN_ENV = "WORKBUDDY_TOKEN";
const DESKTOP_AUTH_RELATIVE_PATH = [
	"CodeBuddyExtension",
	"Data",
	"Public",
	"auth",
	"workbuddy-desktop.info"
];
const REFRESH_MARGIN_MS$1 = 3e5;
function isWsl$1() {
	if (process.platform !== "linux") return false;
	if (process.env["WSL_DISTRO_NAME"] !== void 0 || process.env["WSL_INTEROP"] !== void 0) return true;
	return release().toLowerCase().includes("microsoft");
}
function windowsPathForWsl(value) {
	const path = value?.trim();
	if (path === void 0 || path === "" || path.startsWith("/")) return path;
	const match = /^([a-z]):[\\/](.*)$/iu.exec(path);
	return match === null ? void 0 : join("/mnt", match[1].toLowerCase(), ...match[2].split(/[\\/]+/u));
}
/** Platform-default candidate paths for the WorkBuddy desktop auth file. */
function defaultWorkBuddyAuthCandidates() {
	const home = homedir();
	if (process.platform === "darwin") return [join(home, "Library", "Application Support", ...DESKTOP_AUTH_RELATIVE_PATH)];
	if (process.platform === "win32") return [join(home, "AppData", "Local", ...DESKTOP_AUTH_RELATIVE_PATH), join(home, "AppData", "Roaming", ...DESKTOP_AUTH_RELATIVE_PATH)];
	if (process.platform === "linux") {
		const linux = join(home, ".config", ...DESKTOP_AUTH_RELATIVE_PATH);
		if (!isWsl$1()) return [linux];
		const profile = windowsPathForWsl(process.env["USERPROFILE"]) ?? join("/mnt/c/Users", basename(home));
		const local = windowsPathForWsl(process.env["LOCALAPPDATA"]) ?? join(profile, "AppData", "Local");
		const roaming = windowsPathForWsl(process.env["APPDATA"]) ?? join(profile, "AppData", "Roaming");
		return [
			join(local, ...DESKTOP_AUTH_RELATIVE_PATH),
			join(roaming, ...DESKTOP_AUTH_RELATIVE_PATH),
			linux
		];
	}
	return [];
}
function expiryToMs(value) {
	if (value <= 0) return 0;
	return value > 0xe8d4a51000 ? value : value * 1e3;
}
function optionalString(value) {
	return typeof value === "string" && value !== "" ? value : void 0;
}
/** Parse either the nested OAuth document or the flat panel document. */
function parseWorkBuddyAuth(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const document = parsed;
	const nested = typeof document["auth"] === "object" && document["auth"] !== null;
	const auth = nested ? document["auth"] : document;
	const identity = nested && typeof document["account"] === "object" && document["account"] !== null ? document["account"] : document;
	const accessToken = typeof auth["accessToken"] === "string" ? auth["accessToken"].trim() : "";
	if (accessToken === "") return void 0;
	return {
		accessToken,
		refreshToken: optionalString(auth["refreshToken"]),
		expiresAtMs: typeof auth["expiresAt"] === "number" ? expiryToMs(auth["expiresAt"]) : void 0,
		uid: optionalString(identity["uid"]),
		domain: optionalString(auth["domain"]),
		enterpriseId: optionalString(identity["enterpriseId"]),
		nickname: optionalString(identity["nickname"])
	};
}
/**
* Resolves the active credential at request time, with a single-flight refresh
* when the access token is near expiry. Never writes to the desktop app's files.
*/
var WorkBuddyAuthStore = class {
	options;
	cached;
	refreshInFlight;
	constructor(options = {}) {
		this.options = options;
	}
	candidates() {
		const explicit = this.options.authFile?.()?.trim() || process.env["WORKBUDDY_AUTH_FILE"]?.trim();
		return explicit === void 0 || explicit === "" ? defaultWorkBuddyAuthCandidates() : [explicit];
	}
	async readDisk() {
		for (const candidate of this.candidates()) try {
			const found = parseWorkBuddyAuth(await readFile(candidate, "utf8"));
			if (found !== void 0) return found;
		} catch {}
	}
	/** Read-only sign-in summary, never refreshes and never throws. */
	async status() {
		try {
			const credential = await this.current();
			if (credential === void 0) return { state: "signed-out" };
			const account = credential.nickname ?? credential.uid;
			return {
				state: "signed-in",
				...account === void 0 ? {} : { account },
				...credential.expiresAtMs === void 0 ? {} : { expiresAtMs: credential.expiresAtMs }
			};
		} catch {
			return { state: "signed-out" };
		}
	}
	/** Current credential without refreshing. */
	async current() {
		const disk = await this.readDisk();
		if (disk !== void 0 && (this.cached === void 0 || disk.accessToken !== this.cached.accessToken)) this.cached = disk;
		return this.cached;
	}
	/** Credential ready for an upstream call, refreshed once if near expiry. */
	async resolve() {
		const envToken = process.env[WORKBUDDY_TOKEN_ENV]?.trim();
		if (envToken !== void 0 && envToken !== "") return {
			accessToken: envToken,
			refreshToken: process.env["WORKBUDDY_REFRESH_TOKEN"]?.trim() || void 0,
			uid: process.env["WORKBUDDY_UID"]?.trim() || void 0,
			domain: process.env["WORKBUDDY_DOMAIN"]?.trim() || void 0
		};
		const credential = await this.current();
		if (credential === void 0) throw new Error("workbuddy: no signed-in WorkBuddy account found; sign in in the WorkBuddy desktop app or set WORKBUDDY_TOKEN");
		const expiresAt = credential.expiresAtMs;
		if (!(expiresAt !== void 0 && expiresAt > 0 && expiresAt - Date.now() < REFRESH_MARGIN_MS$1) || this.options.refresh === void 0 || credential.refreshToken === void 0 || credential.refreshToken === "") return credential;
		this.refreshInFlight ??= this.options.refresh(credential).then((outcome) => {
			const refreshed = {
				...credential,
				accessToken: outcome.accessToken,
				refreshToken: outcome.refreshToken ?? credential.refreshToken,
				expiresAtMs: outcome.expiresInSec === void 0 ? credential.expiresAtMs : Date.now() + outcome.expiresInSec * 1e3,
				domain: outcome.domain ?? credential.domain
			};
			this.cached = refreshed;
			return refreshed;
		}).finally(() => {
			this.refreshInFlight = void 0;
		});
		return this.refreshInFlight;
	}
};
// src/providers/workbuddy/upstream.ts
/**
* WorkBuddy upstream client (CN / Global), normalized to OpenAI chat
* completions. Endpoints and header conventions follow the public
* Sliverkiss/workbuddy2api and chunleiding/dsh-workbuddy-bridge references.
*/
const CN_CHAT_BASE = "https://copilot.tencent.com";
const CN_BILLING_BASE = "https://www.codebuddy.cn";
const GLOBAL_BASE = "https://www.workbuddy.ai";
const CLIENT_UA = "CLI/2.63.2 CodeBuddy/2.63.2";
const JSON_TIMEOUT_MS$1 = 3e4;
function workbuddyRegion(domain) {
	const lowered = (domain ?? "").trim().toLowerCase();
	return lowered === "workbuddy.ai" || lowered.endsWith(".workbuddy.ai") ? "global" : "cn";
}
function chatBase(credential) {
	return workbuddyRegion(credential.domain) === "global" ? GLOBAL_BASE : CN_CHAT_BASE;
}
function billingBase(credential) {
	return workbuddyRegion(credential.domain) === "global" ? GLOBAL_BASE : CN_BILLING_BASE;
}
function commonHeaders(credential) {
	const origin = workbuddyRegion(credential.domain) === "global" ? GLOBAL_BASE : CN_BILLING_BASE;
	return {
		Accept: "application/json, text/plain, */*",
		"X-Requested-With": "XMLHttpRequest",
		Origin: origin,
		Referer: `${origin}/`,
		"User-Agent": CLIENT_UA
	};
}
/** Chat headers: the refresh token must never accompany a chat request. */
function workbuddyChatHeaders(credential) {
	return normalizeHeaders({
		...commonHeaders(credential),
		Authorization: `Bearer ${credential.accessToken}`,
		"Content-Type": "application/json",
		...credential.uid === void 0 ? { "X-No-User-Id": "1" } : { "X-User-Id": credential.uid },
		...credential.enterpriseId === void 0 ? { "X-No-Enterprise-Id": "1" } : { "X-Enterprise-Id": credential.enterpriseId },
		...credential.domain === void 0 || credential.domain === "" ? { "X-No-Department-Info": "1" } : { "X-Domain": credential.domain },
		"X-Product": "SaaS"
	});
}
/** Normalize an OpenAI chat body for the WorkBuddy upstream. */
function prepareWorkBuddyBody(source) {
	let parsed;
	try {
		parsed = JSON.parse(source);
	} catch {
		return source;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return source;
	const body = parsed;
	body["stream"] = true;
	if (Array.isArray(body["messages"])) {
		for (const message of body["messages"]) if (typeof message === "object" && message !== null && !Array.isArray(message)) {
			const wrapped = message;
			if (wrapped["role"] === "developer") wrapped["role"] = "system";
		}
	}
	const choice = body["tool_choice"];
	if (typeof choice === "object" && choice !== null && !Array.isArray(choice)) {
		const wrapped = choice;
		const type = typeof wrapped["type"] === "string" ? wrapped["type"].trim().toLowerCase() : "";
		if (type === "none") {
			delete body["tool_choice"];
			delete body["tools"];
			delete body["functions"];
		} else if (type === "auto" || type === "required") body["tool_choice"] = type;
		else if (type === "function") {
			const fn = typeof wrapped["function"] === "object" && wrapped["function"] !== null ? wrapped["function"] : void 0;
			const name = (typeof fn?.["name"] === "string" ? fn["name"] : typeof wrapped["name"] === "string" ? wrapped["name"] : "").trim();
			body["tool_choice"] = name === "" ? "auto" : name;
		} else delete body["tool_choice"];
	} else if (typeof choice === "string" && choice.trim().toLowerCase() === "none") {
		delete body["tool_choice"];
		delete body["tools"];
		delete body["functions"];
	}
	return JSON.stringify(body);
}
async function readEnvelope(response) {
	const text = await response.text();
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error("workbuddy upstream returned non-JSON");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("workbuddy upstream returned an unexpected document");
	const document = parsed;
	return {
		code: typeof document["code"] === "number" ? document["code"] : 0,
		msg: typeof document["msg"] === "string" ? document["msg"] : "",
		data: document["data"]
	};
}
var WorkBuddyUpstreamClient = class {
	async chatStream(credential, body, signal) {
		return fetch(`${chatBase(credential)}/v2/chat/completions`, {
			method: "POST",
			headers: workbuddyChatHeaders(credential),
			body,
			...signal === void 0 ? {} : { signal }
		});
	}
	async refreshToken(credential) {
		const response = await fetch(`${chatBase(credential)}/v2/plugin/auth/token/refresh`, {
			method: "POST",
			headers: normalizeHeaders({
				...commonHeaders(credential),
				"X-Refresh-Token": credential.refreshToken,
				"X-Auth-Refresh-Source": "workbuddy",
				...credential.enterpriseId === void 0 ? {} : { "X-Enterprise-Id": credential.enterpriseId }
			}),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS$1)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw new Error(`workbuddy token refresh failed: ${envelope.msg.slice(0, 160)}`);
		const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const accessToken = typeof data["accessToken"] === "string" ? data["accessToken"] : "";
		if (accessToken === "") throw new Error("workbuddy token refresh returned no accessToken");
		return {
			accessToken,
			refreshToken: typeof data["refreshToken"] === "string" ? data["refreshToken"] : void 0,
			expiresInSec: typeof data["expiresIn"] === "number" ? data["expiresIn"] : void 0,
			domain: typeof data["domain"] === "string" ? data["domain"] : void 0
		};
	}
	/** Fetch the account's CLI-agent model roster. */
	async models(credential) {
		const response = await fetch(`${chatBase(credential)}/console/enterprises/personal/models`, {
			headers: normalizeHeaders({
				...commonHeaders(credential),
				Authorization: `Bearer ${credential.accessToken}`
			}),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS$1)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw new Error(`workbuddy model catalog failed: ${envelope.msg.slice(0, 160)}`);
		return parseWorkBuddyModels(JSON.stringify(envelope.data));
	}
	/** Aggregated remaining credits, for the status card. */
	async credits(credential) {
		const now = /* @__PURE__ */ new Date();
		const format = (date) => [
			date.getFullYear().toString().padStart(4, "0"),
			(date.getMonth() + 1).toString().padStart(2, "0"),
			date.getDate().toString().padStart(2, "0")
		].join("-") + " " + [
			date.getHours().toString().padStart(2, "0"),
			date.getMinutes().toString().padStart(2, "0"),
			date.getSeconds().toString().padStart(2, "0")
		].join(":");
		const response = await fetch(`${billingBase(credential)}/v2/billing/meter/get-user-resource`, {
			method: "POST",
			headers: normalizeHeaders({
				Authorization: `Bearer ${credential.accessToken}`,
				Accept: "application/json",
				"Content-Type": "application/json",
				...credential.uid === void 0 ? {} : { "X-User-Id": credential.uid },
				...credential.enterpriseId === void 0 ? {} : {
					"X-Enterprise-Id": credential.enterpriseId,
					"X-Tenant-Id": credential.enterpriseId
				},
				...credential.domain === void 0 || credential.domain === "" ? {} : { "X-Domain": credential.domain }
			}),
			body: JSON.stringify({
				PageNumber: 1,
				PageSize: 100,
				ProductCode: "p_tcaca",
				Status: [0, 3],
				PackageEndTimeRangeBegin: format(now),
				PackageEndTimeRangeEnd: format(new Date(now.getTime() + 3185136e6))
			}),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS$1)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw new Error(`workbuddy credits failed: ${envelope.msg.slice(0, 160)}`);
		const wrapper = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const responseData = typeof wrapper["Response"] === "object" && wrapper["Response"] !== null ? wrapper["Response"] : {};
		const inner = typeof responseData["Data"] === "object" && responseData["Data"] !== null ? responseData["Data"] : {};
		const accounts = Array.isArray(inner["Accounts"]) ? inner["Accounts"] : [];
		let total = 0;
		for (const raw of accounts) {
			if (typeof raw !== "object" || raw === null) continue;
			const account = raw;
			const num = (key) => typeof account[key] === "number" ? account[key] : 0;
			const size = num("CycleCapacitySize");
			const cycleRemain = num("CycleCapacityRemain");
			const cycleUsed = num("CycleCapacityUsed");
			const remain = size > 0 ? cycleRemain : cycleRemain > 0 || cycleUsed > 0 ? cycleRemain : num("CapacityRemain");
			if (remain > 0) total += remain;
		}
		return total;
	}
};
const BADGE_PREFIX = "badge:";
function billingOf(model) {
	const raw = typeof model["credits"] === "string" ? model["credits"].trim() : "";
	const rate = raw === "" ? void 0 : raw.replace(/\s+credits?$/iu, "").trim();
	const tags = Array.isArray(model["tags"]) ? model["tags"] : [];
	const badges = [];
	for (const tag of tags) if (typeof tag === "string" && tag.toLowerCase().startsWith(BADGE_PREFIX)) {
		const label = tag.slice(6).split(":")[0] ?? "";
		if (label !== "") badges.push(label);
	}
	return {
		rate,
		promo: badges.length === 0 ? void 0 : badges.join(" · ")
	};
}
/** Parse the `data` object of WorkBuddy's `/console/enterprises/personal/models`. */
function parseWorkBuddyModels(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return [];
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
	const data = parsed;
	const models = Array.isArray(data["models"]) ? data["models"] : [];
	const agents = Array.isArray(data["agents"]) ? data["agents"] : [];
	let cliIds;
	for (const agent of agents) if (typeof agent === "object" && agent !== null) {
		const wrapped = agent;
		if (wrapped["name"] === "cli" && Array.isArray(wrapped["models"])) {
			cliIds = wrapped["models"].filter((id) => typeof id === "string");
			break;
		}
	}
	if (cliIds === void 0 || cliIds.length === 0) return [];
	const byId = /* @__PURE__ */ new Map();
	for (const entry of models) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
		const model = entry;
		const id = typeof model["id"] === "string" ? model["id"].trim() : "";
		if (id === "" || model["disabled"] === true) continue;
		const input = typeof model["maxInputTokens"] === "number" ? model["maxInputTokens"] : 0;
		const output = typeof model["maxOutputTokens"] === "number" ? model["maxOutputTokens"] : 0;
		if (input <= 0 || output <= 0) continue;
		const reasoning = model["reasoning"];
		const supports = model["supportsReasoning"] === true || typeof reasoning === "object" && reasoning !== null;
		const billing = billingOf(model);
		byId.set(id, {
			id,
			name: typeof model["name"] === "string" && model["name"] !== "" ? model["name"] : id,
			contextWindow: input,
			maxTokens: output,
			supportsImages: model["supportsImages"] === true && model["disabledMultimodal"] !== true,
			reasoning: supports,
			...billing.rate === void 0 ? {} : { rate: billing.rate },
			...billing.promo === void 0 ? {} : { promo: billing.promo }
		});
	}
	return cliIds.map((id) => byId.get(id)).filter((model) => model !== void 0);
}
/** Offline fallback CLI roster observed on the CN endpoint. */
const FALLBACK_WORKBUDDY_MODELS = [
	{
		id: "auto",
		name: "Auto",
		contextWindow: 168e3,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: true
	},
	{
		id: "hy3",
		name: "Hy3",
		contextWindow: 192e3,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: true,
		rate: "x0.00",
		promo: "限时免费"
	},
	{
		id: "glm-5.3",
		name: "GLM-5.3",
		contextWindow: 1e6,
		maxTokens: 48e3,
		supportsImages: true,
		reasoning: true,
		rate: "x0.79"
	},
	{
		id: "glm-5.3-flash",
		name: "GLM-5.3-Flash",
		contextWindow: 1e6,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: true,
		rate: "x0.06"
	},
	{
		id: "glm-5.2",
		name: "GLM-5.2",
		contextWindow: 1e6,
		maxTokens: 48e3,
		supportsImages: true,
		reasoning: true,
		rate: "x0.79"
	},
	{
		id: "glm-5.1",
		name: "GLM-5.1",
		contextWindow: 2e5,
		maxTokens: 48e3,
		supportsImages: false,
		reasoning: true,
		rate: "x0.79"
	},
	{
		id: "kimi-k3-1",
		name: "Kimi-K3",
		contextWindow: 1e6,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: true,
		rate: "x1.62"
	},
	{
		id: "kimi-k2.7",
		name: "Kimi-K2.7-Code",
		contextWindow: 256e3,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: true,
		rate: "x0.57"
	},
	{
		id: "kimi-k2.6",
		name: "Kimi-K2.6",
		contextWindow: 256e3,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: true,
		rate: "x0.52"
	},
	{
		id: "minimax-m3",
		name: "MiniMax-M3",
		contextWindow: 512e3,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: true,
		rate: "x0.25"
	},
	{
		id: "deepseek-v4-flash",
		name: "Deepseek-V4-Flash",
		contextWindow: 1e6,
		maxTokens: 5e4,
		supportsImages: true,
		reasoning: true,
		rate: "x0.17"
	},
	{
		id: "deepseek-v4-pro",
		name: "Deepseek-V4-Pro",
		contextWindow: 1e6,
		maxTokens: 5e4,
		supportsImages: true,
		reasoning: true,
		rate: "x0.51"
	},
	{
		id: "hy4-preview",
		name: "Hy4 preview",
		contextWindow: 1e6,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: true,
		rate: "x0.00",
		promo: "限时免费"
	},
	{
		id: "hy3-x",
		name: "Hy3",
		contextWindow: 192e3,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: true,
		rate: "x0.05"
	}
];
// src/providers/workbuddy/catalog.ts
var WorkBuddyCatalog = class {
	served = FALLBACK_WORKBUDDY_MODELS;
	current() {
		return this.served;
	}
	async refreshFromApi(client, credential) {
		const models = await client.models(credential);
		if (models.length > 0) this.served = models;
	}
};
// src/providers/workbuddy/index.ts
const WORKBUDDY_PROVIDER = "workbuddy";
const WORKBUDDY_DISPLAY_NAME = "WorkBuddy";
function createWorkBuddyProvider(options = {}) {
	const client = new WorkBuddyUpstreamClient();
	const auth = new WorkBuddyAuthStore({
		authFile: options.authFile,
		refresh: (credential) => client.refreshToken(credential)
	});
	const catalog = new WorkBuddyCatalog();
	const guard = options.guard ?? new UpstreamGuard(guardOptionsFromEnv());
	const gateway = createProviderGateway({ handler: {
		provider: WORKBUDDY_PROVIDER,
		models: () => catalog.current(),
		credential: () => auth.resolve(),
		prepareBody: prepareWorkBuddyBody,
		chatStream: (credential, body, signal) => client.chatStream(credential, body, signal),
		guard,
		logger: options.logger
	} });
	return {
		gateway,
		adapter: createProviderGatewayAdapter({
			provider: WORKBUDDY_PROVIDER,
			displayName: WORKBUDDY_DISPLAY_NAME,
			models: () => catalog.current(),
			baseUrl: gateway.baseUrl,
			token: gateway.token,
			host: options.host
		}),
		catalog,
		auth,
		guard,
		async status() {
			return {
				...await auth.status(),
				modelCount: catalog.current().length,
				guard: guard.stats()
			};
		},
		async refresh() {
			const credential = await auth.resolve();
			await catalog.refreshFromApi(client, credential);
		}
	};
}
// src/providers/trae/decrypt.ts
/**
* Read-only decoder for the local `tc` storage format used by Trae CN builds.
*
* Only reads the signed-in user's own local `storage.json`; never writes to
* Electron's storage and never bypasses any network control. The format and
* salts are documented in the public trae-local-api reference implementation.
*/
const SALT_A = Uint8Array.from([
	82,
	9,
	106,
	213,
	48,
	54,
	165,
	56,
	191,
	64,
	163,
	158,
	129,
	243,
	215,
	251,
	124,
	227,
	57,
	130,
	155,
	47,
	255,
	135,
	52,
	142,
	67,
	68,
	196,
	222,
	233,
	203,
	84,
	123,
	148,
	50,
	166,
	194,
	35,
	61,
	238,
	76,
	149,
	11,
	66,
	250,
	195,
	78,
	8,
	46,
	161,
	102,
	40,
	217,
	36,
	178,
	118,
	91,
	162,
	73,
	109,
	139,
	209,
	37
]);
const SALT_B = Uint8Array.from([
	31,
	221,
	168,
	51,
	136,
	7,
	199,
	49,
	177,
	18,
	16,
	89,
	39,
	128,
	236,
	95,
	96,
	81,
	127,
	169,
	25,
	181,
	74,
	13,
	45,
	229,
	122,
	159,
	147,
	201,
	156,
	239,
	160,
	224,
	59,
	77,
	174,
	42,
	245,
	176,
	200,
	235,
	187,
	60,
	131,
	83,
	153,
	97,
	23,
	43,
	4,
	126,
	186,
	119,
	214,
	38,
	225,
	105,
	20,
	99,
	85,
	33,
	12,
	125
]);
const SALT_C = Uint8Array.from([
	191,
	192,
	216,
	250,
	122,
	246,
	220,
	97,
	31,
	254,
	98,
	27,
	8,
	72,
	71,
	176,
	135,
	99,
	96,
	18,
	127,
	101,
	203,
	104,
	211,
	102,
	191,
	125,
	37,
	72,
	150,
	156,
	51,
	229,
	121,
	35,
	17,
	153,
	141,
	177,
	110,
	131,
	150,
	128,
	172,
	255,
	254,
	6,
	18,
	140,
	55,
	62,
	236,
	249,
	135,
	64,
	135,
	12,
	117,
	4,
	89,
	149,
	168,
	209
]);
const SALT_D = Uint8Array.from([
	246,
	204,
	26,
	232,
	232,
	70,
	129,
	109,
	223,
	146,
	169,
	242,
	23,
	241,
	105,
	145,
	50,
	196,
	165,
	42,
	254,
	120,
	3,
	54,
	244,
	207,
	209,
	85,
	53,
	6,
	138,
	106,
	175,
	148,
	31,
	204,
	186,
	186,
	165,
	182,
	87,
	142,
	49,
	10,
	39,
	110,
	26,
	154,
	86,
	56,
	173,
	125,
	18,
	64,
	198,
	225,
	99,
	99,
	83,
	82,
	191,
	134,
	76,
	170
]);
function xorSalts(a, b) {
	const out = Buffer.allocUnsafe(a.length);
	for (let i = 0; i < a.length; i += 1) out[i] = a[i] ^ b[i];
	return out;
}
function deriveKeyAndIv(random, salt) {
	const hash = createHash("sha512").update(random).digest();
	const final = createHash("sha512").update(Buffer.concat([hash, salt])).digest();
	return {
		key: final.subarray(0, 16),
		iv: final.subarray(16, 32)
	};
}
/** Decode a `tc`-prefixed base64 value back to its UTF-8 JSON text. */
function decodeTcValue(base64) {
	try {
		const buffer = Buffer.from(base64.trim(), "base64");
		if (buffer.length <= 38) return void 0;
		const header = buffer.subarray(0, 6);
		const random = buffer.subarray(6, 38);
		const encrypted = buffer.subarray(38);
		let salt;
		if (header[0] === 116 && header[1] === 99 && header[2] === 5 && header[3] === 16) salt = xorSalts(SALT_A, SALT_B);
		else if (header[0] === 18 && header[1] === 57 && header[2] === 32 && header[3] === 32) salt = xorSalts(SALT_C, SALT_D);
		else return;
		const { key, iv } = deriveKeyAndIv(random, salt);
		const decipher = createDecipheriv("aes-128-cbc", key, iv);
		const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
		if (decrypted.length <= 64) return void 0;
		const storedHash = decrypted.subarray(0, 64);
		const plaintext = decrypted.subarray(64);
		if (!storedHash.equals(createHash("sha512").update(plaintext).digest())) return void 0;
		return plaintext.toString("utf8");
	} catch {
		return;
	}
}
// src/providers/trae/auth.ts
/**
* Read-only Trae desktop credential discovery.
*
* Supports the four documented desktop editions (CN / SOLO CN / SG / SOLO SG)
* via their `globalStorage/storage.json`. The token is decoded in memory only;
* Electron's storage is never modified. Device identifiers are derived once
* from the local profile so headers stay stable across requests.
*/
const TRAE_AUTH_FILE_ENV = "TRAE_AUTH_FILE";
const TRAE_TOKEN_ENV = "TRAE_TOKEN";
const TRAE_EDITION_ENV = "TRAE_EDITION";
const AUTH_KEY = "iCubeAuthInfo://icube.cloudide";
const CLIENT_ID_CN = "ono9krqynydwx5";
const CLIENT_ID_SG = "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8";
const REFRESH_HOST_CN = "https://api.trae.cn";
const REFRESH_HOST_SG = "https://api-sg-central.trae.ai";
const REFRESH_MARGIN_MS = 18e5;
const EDITION_DIRS = {
	cn: "Trae CN",
	solo: "TRAE SOLO CN",
	sg: "Trae",
	"solo-sg": "TRAE SOLO"
};
function isWsl() {
	if (process.platform !== "linux") return false;
	if (process.env["WSL_DISTRO_NAME"] !== void 0 || process.env["WSL_INTEROP"] !== void 0) return true;
	return release().toLowerCase().includes("microsoft");
}
/** Candidate `storage.json` paths, ordered by edition. */
function defaultTraeAuthCandidates() {
	const home = homedir();
	const base = (edition) => {
		const dir = EDITION_DIRS[edition];
		if (process.platform === "darwin") return join(home, "Library", "Application Support", dir, "User", "globalStorage", "storage.json");
		if (process.platform === "win32") {
			const appData = process.env["APPDATA"] ?? join(home, "AppData", "Roaming");
			return join(appData, dir, "User", "globalStorage", "storage.json");
		}
		return join(home, ".config", dir, "User", "globalStorage", "storage.json");
	};
	const editions = [
		"cn",
		"solo",
		"sg",
		"solo-sg"
	];
	const candidates = editions.map((edition) => ({
		edition,
		path: base(edition)
	}));
	if (isWsl()) {
		const profile = process.env["USERPROFILE"] ?? `/mnt/c/Users/${home.split(/[\\/]/u).at(-1) ?? ""}`;
		const appData = process.env["APPDATA"] ?? join(profile, "AppData", "Roaming");
		candidates.unshift(...editions.map((edition) => ({
			edition,
			path: join(appData, EDITION_DIRS[edition], "User", "globalStorage", "storage.json")
		})));
	}
	return candidates;
}
function parseTraeAuthText(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const storage = parsed;
	const raw = storage[AUTH_KEY];
	if (typeof raw !== "string" || raw.trim() === "") return void 0;
	const json = raw.trim().startsWith("{") ? raw.trim() : decodeTcValue(raw);
	if (json === void 0) return void 0;
	let auth;
	try {
		auth = JSON.parse(json);
	} catch {
		return;
	}
	if (typeof auth !== "object" || auth === null || Array.isArray(auth)) return void 0;
	const record = auth;
	const token = typeof record["token"] === "string" ? record["token"].trim() : "";
	if (token === "") return void 0;
	const expiredAt = typeof record["expiredAt"] === "string" ? Date.parse(record["expiredAt"]) : NaN;
	const device = typeof storage["telemetry"] === "object" && storage["telemetry"] !== null ? storage["telemetry"] : {};
	return {
		token,
		refreshToken: typeof record["refreshToken"] === "string" ? record["refreshToken"] : void 0,
		userId: typeof record["userId"] === "string" ? record["userId"] : void 0,
		expiredAtMs: Number.isNaN(expiredAt) ? void 0 : expiredAt,
		device: {
			telemetryMachineId: typeof device["machineId"] === "string" ? device["machineId"] : void 0,
			telemetryDevDeviceId: typeof device["devDeviceId"] === "string" ? device["devDeviceId"] : void 0,
			telemetrySqmId: typeof device["sqmId"] === "string" ? device["sqmId"] : void 0
		}
	};
}
function stableDeviceFields(telemetry) {
	const seed = telemetry.telemetryMachineId ?? telemetry.telemetryDevDeviceId ?? telemetry.telemetrySqmId ?? randomBytes(16).toString("hex");
	const machineId = createHash("sha256").update(seed).digest("hex").slice(0, 64);
	return {
		machineId,
		deviceId: createHash("sha256").update(machineId).digest("hex").slice(0, 32),
		osVersion: process.platform === "win32" ? "Windows 10" : process.platform === "darwin" ? "macOS" : "Linux",
		deviceType: process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux"
	};
}
var TraeAuthStore = class {
	options;
	cached;
	refreshInFlight;
	processDevice = stableDeviceFields({});
	constructor(options = {}) {
		this.options = options;
	}
	candidates() {
		const explicit = this.options.authFile?.()?.trim() || process.env["TRAE_AUTH_FILE"]?.trim();
		const edition = this.options.edition?.() ?? process.env["TRAE_EDITION"]?.trim();
		if (explicit !== void 0 && explicit !== "") return [{
			edition: edition === "sg" || edition === "solo-sg" ? edition : "cn",
			path: explicit
		}];
		const all = defaultTraeAuthCandidates();
		return edition === void 0 ? all : all.filter((candidate) => candidate.edition === edition);
	}
	async readDisk() {
		for (const candidate of this.candidates()) try {
			const parsed = parseTraeAuthText(await readFile(candidate.path, "utf8"));
			if (parsed === void 0) continue;
			return {
				token: parsed.token,
				refreshToken: parsed.refreshToken,
				userId: parsed.userId,
				expiredAtMs: parsed.expiredAtMs,
				edition: candidate.edition,
				...stableDeviceFields(parsed.device)
			};
		} catch {}
	}
	async status() {
		try {
			const credential = await this.current();
			if (credential === void 0) return { state: "signed-out" };
			return {
				state: "signed-in",
				edition: credential.edition,
				...credential.userId === void 0 ? {} : { account: credential.userId },
				...credential.expiredAtMs === void 0 ? {} : { expiredAtMs: credential.expiredAtMs }
			};
		} catch {
			return { state: "signed-out" };
		}
	}
	async current() {
		const disk = await this.readDisk();
		if (disk !== void 0 && (this.cached === void 0 || disk.token !== this.cached.token)) this.cached = disk;
		return this.cached;
	}
	async resolve() {
		const envToken = process.env[TRAE_TOKEN_ENV]?.trim();
		if (envToken !== void 0 && envToken !== "") {
			const edition = this.options.edition?.() ?? process.env["TRAE_EDITION"]?.trim() ?? "cn";
			return {
				token: envToken,
				refreshToken: process.env["TRAE_REFRESH_TOKEN"]?.trim() || void 0,
				userId: process.env["TRAE_USER_ID"]?.trim() || void 0,
				edition: edition === "sg" || edition === "solo-sg" ? edition : "cn",
				...this.processDevice
			};
		}
		const credential = await this.current();
		if (credential === void 0) throw new Error("trae: no signed-in Trae account found; sign in in the Trae IDE or set TRAE_TOKEN");
		const expiresAt = credential.expiredAtMs;
		if (!(expiresAt !== void 0 && expiresAt > 0 && expiresAt - Date.now() < REFRESH_MARGIN_MS) || this.options.refresh === void 0 || credential.refreshToken === void 0 || credential.refreshToken === "") return credential;
		this.refreshInFlight ??= this.options.refresh(credential).then((outcome) => {
			const refreshed = {
				...credential,
				token: outcome.token,
				refreshToken: outcome.refreshToken ?? credential.refreshToken,
				expiredAtMs: outcome.expiredAtMs ?? credential.expiredAtMs
			};
			this.cached = refreshed;
			return refreshed;
		}).finally(() => {
			this.refreshInFlight = void 0;
		});
		return this.refreshInFlight;
	}
};
/** Refresh endpoint host and client id per edition. */
function traeRefreshTarget(edition) {
	return edition === "sg" || edition === "solo-sg" ? {
		host: REFRESH_HOST_SG,
		clientId: CLIENT_ID_SG
	} : {
		host: REFRESH_HOST_CN,
		clientId: CLIENT_ID_CN
	};
}
// src/providers/trae/sse.ts
/** Translate Trae's native SSE event stream into OpenAI chat-completion chunks. */
function eventKind(event, data) {
	if (event !== "") return event.trim().toLowerCase();
	try {
		const parsed = JSON.parse(data);
		if (typeof parsed === "object" && parsed !== null) {
			const record = parsed;
			for (const key of [
				"event",
				"type",
				"event_type"
			]) if (typeof record[key] === "string" && record[key] !== "") return record[key].toLowerCase();
			if ("response" in record || "reasoning_content" in record) return "output";
			if ("finish_reason" in record) return "done";
		}
	} catch {}
	return "";
}
function safeJson(data) {
	try {
		const parsed = JSON.parse(data);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : void 0;
	} catch {
		return;
	}
}
function chunk(model, id, delta) {
	return `data: ${JSON.stringify({
		id,
		object: "chat.completion.chunk",
		created: Math.floor(Date.now() / 1e3),
		model,
		choices: [{
			index: 0,
			delta,
			finish_reason: null
		}]
	})}\n\n`;
}
function finishChunk(model, id, reason) {
	return `data: ${JSON.stringify({
		id,
		object: "chat.completion.chunk",
		created: Math.floor(Date.now() / 1e3),
		model,
		choices: [{
			index: 0,
			delta: {},
			finish_reason: reason
		}]
	})}\n\n`;
}
/**
* Split arbitrary SSE bytes into events and emit OpenAI frames.
*
* Handles both CN frames (`event:output` + `data:…` + blank line) and SG frames
* that carry no `event:` line, by dispatching as soon as a data line identifies
* itself. Queue notices are dropped rather than injected into the assistant
* text, so they cannot pollute the conversation history.
*/
function createTraeSseTransformer(model) {
	const encoder = new TextEncoder();
	const decoder = new TextDecoder("utf-8");
	let buffer = "";
	let event = "";
	let dataLines = [];
	let id = `chatcmpl-${randomUUID()}`;
	let sawDone = false;
	const emit = (controller, text) => {
		if (text !== "") controller.enqueue(encoder.encode(text));
	};
	const dispatch = (controller) => {
		const data = dataLines.join("\n");
		const kind = eventKind(event, data);
		event = "";
		dataLines = [];
		if (data === "" || kind === "" || kind === "metadata" || kind === "request_wait_in_queue") return;
		const parsed = safeJson(data);
		if (kind === "output") {
			const content = typeof parsed?.["response"] === "string" ? parsed["response"] : "";
			const reasoning = typeof parsed?.["reasoning_content"] === "string" ? parsed["reasoning_content"] : "";
			if (content === "" && reasoning === "") return;
			const delta = { role: "assistant" };
			if (content !== "") delta["content"] = content;
			if (reasoning !== "") delta["reasoning_content"] = reasoning;
			emit(controller, chunk(model, id, delta));
		} else if (kind === "token_usage") {
			const usage = {};
			for (const key of [
				"prompt_tokens",
				"completion_tokens",
				"total_tokens"
			]) if (typeof parsed?.[key] === "number") usage[key] = parsed[key];
			if (Object.keys(usage).length > 0) emit(controller, `data: ${JSON.stringify({
				id,
				object: "chat.completion.chunk",
				created: Math.floor(Date.now() / 1e3),
				model,
				choices: [],
				usage
			})}\n\n`);
		} else if (kind === "done") {
			sawDone = true;
			emit(controller, finishChunk(model, id, typeof parsed?.["finish_reason"] === "string" ? parsed["finish_reason"] : "stop"));
			emit(controller, "data: [DONE]\n\n");
		} else if (kind === "error") {
			sawDone = true;
			emit(controller, finishChunk(model, id, "stop"));
			emit(controller, "data: [DONE]\n\n");
		}
	};
	const handleLine = (controller, line) => {
		const trimmed = line.trim();
		if (trimmed === "") dispatch(controller);
		else if (trimmed.toLowerCase().startsWith("event:")) event = trimmed.slice(6).trim();
		else if (trimmed.startsWith("data:")) {
			const data = trimmed.slice(5).trim();
			dataLines.push(data);
			if (eventKind(event, data) !== "") dispatch(controller);
		}
	};
	return new TransformStream({
		transform(view, controller) {
			buffer += decoder.decode(view, { stream: true });
			let newline = buffer.indexOf("\n");
			while (newline !== -1) {
				handleLine(controller, buffer.slice(0, newline).replace(/\r$/u, ""));
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
			}
		},
		flush(controller) {
			buffer += decoder.decode();
			for (const line of buffer.split("\n")) handleLine(controller, line);
			dispatch(controller);
			if (!sawDone) {
				emit(controller, finishChunk(model, id, "stop"));
				emit(controller, "data: [DONE]\n\n");
			}
		}
	});
}
// src/providers/trae/upstream.ts
/**
* Trae IDE upstream client (CN / SG editions), mapping OpenAI chat
* completions onto Trae's `/api/ide/v1/chat` and `/api/ide/v1/model_list`.
*
* Protocol references: A-23187/trae-api (MIT) and qtfy2021/trae-local-api.
* Every header is fixed and derived from stable local device metadata so the
* request shape matches the desktop client without per-request fingerprint churn.
*/
const BASE_CN = "https://trae-api-cn.mchost.guru";
const BASE_SG = "https://a0ai-api-sg.byteintlapi.com";
const APP_ID = "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8";
const IDE_VERSION = "3.3.67";
const IDE_VERSION_CODE = "20260401";
const JSON_TIMEOUT_MS = 3e4;
function traeApiBase(edition) {
	return edition === "sg" || edition === "solo-sg" ? BASE_SG : BASE_CN;
}
/** Fixed header set shared by Trae requests; device fields never rotate. */
function traeHeaders(credential) {
	return normalizeHeaders({
		"x-app-id": APP_ID,
		"x-device-brand": "generic",
		"x-device-cpu": "Intel",
		"x-device-id": credential.deviceId,
		"x-device-type": credential.deviceType,
		"x-ide-token": credential.token,
		Authorization: `Cloud-IDE-JWT ${credential.token}`,
		"x-uid": credential.userId,
		"x-ide-version": IDE_VERSION,
		"x-ide-version-code": IDE_VERSION_CODE,
		"x-ide-version-type": "release",
		"x-machine-id": credential.machineId,
		"x-os-version": credential.osVersion,
		"x-request-id": randomUUID(),
		Accept: "text/event-stream",
		"Content-Type": "application/json"
	});
}
function messageText(content) {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map((part) => {
		if (typeof part === "string") return part;
		if (typeof part === "object" && part !== null) {
			const wrapped = part;
			return typeof wrapped["text"] === "string" ? wrapped["text"] : "";
		}
		return "";
	}).join("\n");
	return "";
}
/** Convert an OpenAI chat-completions body into Trae's `/api/ide/v1/chat` body. */
function prepareTraeBody(source) {
	let parsed;
	try {
		parsed = JSON.parse(source);
	} catch {
		throw new Error("invalid JSON request body");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("invalid JSON request body");
	const body = parsed;
	const messages = Array.isArray(body["messages"]) ? body["messages"] : [];
	if (messages.length === 0) throw new Error("trae requires at least one message");
	const model = typeof body["model"] === "string" ? body["model"] : "";
	if (model === "") throw new Error("trae requires a model id");
	const history = messages.slice(0, -1).filter((message) => typeof message === "object" && message !== null && !Array.isArray(message));
	const last = messages.at(-1);
	const currentTurn = history.filter((item) => item["role"] === "user").length;
	const lastAssistant = [...history].reverse().find((item) => item["role"] === "assistant");
	const variables = JSON.stringify({
		locale: "zh-cn",
		current_time: (/* @__PURE__ */ new Date()).toISOString().replace("T", " ").slice(0, 19)
	});
	return JSON.stringify({
		chat_history: history.map((item) => ({
			role: item["role"],
			content: messageText(item["content"]),
			status: "success",
			locale: "zh-cn"
		})),
		context_resolvers: [],
		conversation_id: randomUUID(),
		current_turn: currentTurn,
		generate_suggested_questions: false,
		intent_name: "general_qa_intent",
		is_preset: true,
		last_llm_response_info: lastAssistant === void 0 ? {} : {
			turn: Math.max(0, currentTurn - 1),
			is_error: false,
			response: messageText(lastAssistant["content"])
		},
		model_name: model,
		multi_media: [],
		provider: "",
		session_id: randomUUID(),
		user_input: messageText(last["content"]),
		valid_turns: Array.from({ length: currentTurn }, (_, index) => index),
		variables
	});
}
var TraeUpstreamClient = class {
	/** POST the chat endpoint, translating Trae's SSE into OpenAI frames. */
	async chatStream(credential, body, signal) {
		const response = await fetch(`${traeApiBase(credential.edition)}/api/ide/v1/chat`, {
			method: "POST",
			headers: traeHeaders(credential),
			body,
			...signal === void 0 ? {} : { signal }
		});
		if (!response.ok || response.body === null) return response;
		const parsed = JSON.parse(body);
		const model = typeof parsed["model_name"] === "string" ? parsed["model_name"] : "trae";
		return new Response(response.body.pipeThrough(createTraeSseTransformer(model)), {
			status: 200,
			headers: {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				Connection: "keep-alive"
			}
		});
	}
	/** GET the account's available model configs. */
	async models(credential) {
		const response = await fetch(`${traeApiBase(credential.edition)}/api/ide/v1/model_list?type=llm_raw_chat`, {
			headers: {
				...traeHeaders(credential),
				Accept: "application/json"
			},
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		if (!response.ok) throw new Error(`trae model list failed (HTTP ${response.status})`);
		return parseTraeModels(await response.text());
	}
	/** Refresh an expiring JWT in memory; never writes back to storage.json. */
	async refreshToken(credential) {
		const { host, clientId } = traeRefreshTarget(credential.edition);
		const response = await fetch(`${host}/cloudide/api/v3/trae/oauth/ExchangeToken`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				ClientID: clientId,
				RefreshToken: credential.refreshToken,
				ClientSecret: "-",
				UserID: credential.userId ?? ""
			}),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		if (!response.ok) throw new Error(`trae token refresh failed (HTTP ${response.status})`);
		const result = (await response.json()).Result;
		const token = typeof result?.["Token"] === "string" ? result["Token"] : "";
		if (token === "") throw new Error("trae token refresh returned no Token");
		const expireAt = typeof result?.["TokenExpireAt"] === "string" ? Date.parse(result["TokenExpireAt"]) : NaN;
		return {
			token,
			refreshToken: typeof result?.["RefreshToken"] === "string" ? result["RefreshToken"] : void 0,
			expiredAtMs: Number.isNaN(expireAt) ? void 0 : expireAt
		};
	}
};
/** Parse Trae's `model_configs` list into provider models. */
function parseTraeModels(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return [];
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
	const configs = parsed["model_configs"];
	if (!Array.isArray(configs)) return [];
	const models = [];
	for (const entry of configs) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
		const config = entry;
		const id = typeof config["name"] === "string" ? config["name"].trim() : "";
		if (id === "") continue;
		const name = typeof config["display_name"] === "string" && config["display_name"] !== "" ? config["display_name"] : id;
		const context = typeof config["context_length"] === "number" ? config["context_length"] : void 0;
		const output = typeof config["max_output_tokens"] === "number" ? config["max_output_tokens"] : void 0;
		models.push({
			id,
			name,
			contextWindow: context,
			maxTokens: output,
			supportsImages: config["supports_images"] === true,
			reasoning: config["supports_reasoning"] === true || config["reasoning"] === true
		});
	}
	return models;
}
/** Offline fallback for Trae CN's commonly available models. */
const FALLBACK_TRAE_MODELS = [
	{
		id: "glm-5.2",
		name: "GLM-5.2",
		contextWindow: 1e6,
		maxTokens: 48e3,
		supportsImages: true,
		reasoning: true
	},
	{
		id: "glm-5.1",
		name: "GLM-5.1",
		contextWindow: 2e5,
		maxTokens: 48e3,
		supportsImages: false,
		reasoning: true
	},
	{
		id: "DeepSeek-V4-Pro",
		name: "DeepSeek-V4-Pro",
		contextWindow: 1e6,
		maxTokens: 5e4,
		supportsImages: false,
		reasoning: true
	},
	{
		id: "DeepSeek-V4-Flash",
		name: "DeepSeek-V4-Flash",
		contextWindow: 1e6,
		maxTokens: 5e4,
		supportsImages: false,
		reasoning: true
	},
	{
		id: "qwen-3.7-plus",
		name: "Qwen 3.7 Plus",
		contextWindow: 2e5,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: true
	},
	{
		id: "kimi-k2.6",
		name: "Kimi K2.6",
		contextWindow: 256e3,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: true
	},
	{
		id: "minimax-m3",
		name: "MiniMax M3",
		contextWindow: 512e3,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: true
	}
];
// src/providers/trae/catalog.ts
var TraeCatalog = class {
	served = FALLBACK_TRAE_MODELS;
	current() {
		return this.served;
	}
	async refreshFromApi(client, credential) {
		const models = await client.models(credential);
		if (models.length > 0) this.served = models;
	}
};
// src/providers/trae/index.ts
const TRAE_PROVIDER = "trae";
const TRAE_DISPLAY_NAME = "Trae";
function createTraeProvider(options = {}) {
	const client = new TraeUpstreamClient();
	const auth = new TraeAuthStore({
		authFile: options.authFile,
		edition: options.edition,
		refresh: (credential) => client.refreshToken(credential)
	});
	const catalog = new TraeCatalog();
	const guard = options.guard ?? new UpstreamGuard(guardOptionsFromEnv());
	const gateway = createProviderGateway({ handler: {
		provider: TRAE_PROVIDER,
		models: () => catalog.current(),
		credential: () => auth.resolve(),
		prepareBody: prepareTraeBody,
		chatStream: (credential, body, signal) => client.chatStream(credential, body, signal),
		guard,
		logger: options.logger
	} });
	return {
		gateway,
		adapter: createProviderGatewayAdapter({
			provider: TRAE_PROVIDER,
			displayName: TRAE_DISPLAY_NAME,
			models: () => catalog.current(),
			baseUrl: gateway.baseUrl,
			token: gateway.token,
			host: options.host
		}),
		catalog,
		auth,
		guard,
		async status() {
			return {
				...await auth.status(),
				modelCount: catalog.current().length,
				guard: guard.stats()
			};
		},
		async refresh() {
			const credential = await auth.resolve();
			await catalog.refreshFromApi(client, credential);
		}
	};
}
// src/index.ts
const name = "llm-loomy";
const inject = ["llm"];
/**
* Runtime config schema. cordis resolves a loader entry's config through this
* schema before calling `apply`. Without a schema it passes the raw value
* straight through — `undefined` for an entry whose patch has no `config:`
* block — and reading a field off that aborts the entire plugin tree at boot.
*/
const Config = Schema.object({
	authFile: Schema.string().description("Loomy desktop auth file (defaults to the app's own location)"),
	configFile: Schema.string().description("Loomy model configuration file (defaults to the app's own location)"),
	workbuddyAuthFile: Schema.string().description("WorkBuddy desktop auth file (defaults to the app's own location)"),
	traeAuthFile: Schema.string().description("Trae storage.json (defaults to the app's own location)"),
	traeEdition: Schema.string().description("Trae edition: cn, solo, sg, or solo-sg"),
	providers: Schema.object({
		loomy: Schema.boolean().default(true).description("Expose Loomy models in DSH"),
		workbuddy: Schema.boolean().default(true).description("Expose WorkBuddy models in DSH"),
		trae: Schema.boolean().default(true).description("Expose Trae models in DSH")
	}).default({
		loomy: true,
		workbuddy: true,
		trae: true
	}).description("Enabled upstream providers")
});
/**
* Settings namespace owning this provider's configuration section.
*
* The Plugin configuration tab dispatches its cards by namespace, so this
* string is load-bearing twice: the host half registers the namespace here and
* the browser half registers its card under the same key. A namespace no host
* serves is never dispatched — the card would exist and simply never render.
*/
const LOOMY_SETTINGS_NS = "loomy";
/** Minimum gap between two forced refreshes; each one costs upstream calls. */
const REFRESH_THROTTLE_MS = 5e3;
function hostHooks(ctx) {
	return {
		resolveAttachments: () => ctx.get("attachments"),
		resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(attachments, (hostPath) => ctx.get("fs")?.processPathFromHostPath(hostPath), ref)
	};
}
function apply(ctx, config = {}) {
	let source = () => config;
	const authFile = () => source().authFile;
	const configFile = () => source().configFile;
	const workbuddyAuthFile = () => source().workbuddyAuthFile;
	const traeAuthFile = () => source().traeAuthFile;
	const traeEdition = () => {
		const value = source().traeEdition;
		return value === "cn" || value === "solo" || value === "sg" || value === "solo-sg" ? value : void 0;
	};
	const enabled = (name) => source().providers?.[name] !== false;
	const catalog = new LoomyCatalog();
	const loomyGuard = new UpstreamGuard(guardOptionsFromEnv());
	const shim = createLoomyShim({
		catalog,
		authFile,
		logger: ctx.logger,
		guard: loomyGuard
	});
	const workbuddy = createWorkBuddyProvider({
		authFile: workbuddyAuthFile,
		logger: ctx.logger,
		host: hostHooks(ctx)
	});
	const trae = createTraeProvider({
		authFile: traeAuthFile,
		edition: traeEdition,
		logger: ctx.logger,
		host: hostHooks(ctx)
	});
	const providerStatus = async () => {
		const rows = [];
		if (enabled("loomy")) {
			let account;
			let state = "signed-out";
			try {
				account = (await readLoomyCredential(authFile())).maskedPhone;
				state = "signed-in";
			} catch {}
			rows.push({
				id: LOOMY_PROVIDER,
				displayName: "Loomy",
				state,
				...account === void 0 ? {} : { account },
				modelCount: catalog.current().length,
				guard: loomyGuard.stats()
			});
		}
		if (enabled("workbuddy")) {
			const status = await workbuddy.status();
			rows.push({
				id: WORKBUDDY_PROVIDER,
				displayName: WORKBUDDY_DISPLAY_NAME,
				state: status.state,
				...status.account === void 0 ? {} : { account: status.account },
				modelCount: status.modelCount,
				guard: status.guard
			});
		}
		if (enabled("trae")) {
			const status = await trae.status();
			rows.push({
				id: TRAE_PROVIDER,
				displayName: TRAE_DISPLAY_NAME,
				state: status.state,
				...status.account === void 0 ? {} : { account: status.account },
				modelCount: status.modelCount,
				guard: status.guard
			});
		}
		return rows;
	};
	ctx.inject(["webServer"], (webCtx) => registerLoomyStatusRoute(webCtx, {
		credential: async () => {
			try {
				return await readLoomyCredential(authFile());
			} catch {
				return;
			}
		},
		points: () => readLoomyPoints(),
		modelCount: () => catalog.current().length,
		models: () => catalog.all().map((model) => ({
			id: model.id,
			name: model.name,
			...model.rate === void 0 ? {} : { rate: model.rate },
			...model.promo === void 0 ? {} : { promo: model.promo },
			...model.image === true ? { image: true } : {},
			...model.contextWindow === void 0 ? {} : { contextWindow: model.contextWindow }
		})),
		providers: providerStatus,
		refresh: async () => {
			const now = Date.now();
			if (now - lastRefresh < REFRESH_THROTTLE_MS) return;
			lastRefresh = now;
			resetLoomyPointsCache();
			await reapply?.();
		}
	}));
	let reapply;
	let lastRefresh = 0;
	ctx.inject(["settings"], (settingsCtx) => {
		settingsCtx.settings.installSection?.(ctx, LOOMY_SETTINGS_NS, Config, config, {
			setSource(next) {
				source = next;
			},
			onChange() {
				reapply?.();
			}
		});
	});
	let closed = false;
	ctx.effect(() => () => {
		closed = true;
		Promise.all([
			shim.close(),
			workbuddy.gateway.close(),
			trae.gateway.close()
		]);
	});
	const register = async () => {
		if (closed) return;
		await Promise.all([
			shim.ready,
			workbuddy.gateway.ready,
			trae.gateway.ready
		]);
		if (closed) return;
		const releases = [];
		if (enabled("loomy")) {
			const loomy = createLoomyAdapter(catalog, shim, hostHooks(ctx));
			releases.push(ctx.llm.registerAdapter([LOOMY_PROVIDER], loomy.adapter));
			releases.push(ctx.llm.registerConfigurableProviders([{
				provider: LOOMY_PROVIDER,
				displayName: "Loomy",
				settingsNs: LOOMY_SETTINGS_NS,
				settingsPath: [],
				declared: false
			}]));
		}
		if (enabled("workbuddy")) {
			releases.push(ctx.llm.registerAdapter([WORKBUDDY_PROVIDER], workbuddy.adapter));
			releases.push(ctx.llm.registerConfigurableProviders([{
				provider: WORKBUDDY_PROVIDER,
				displayName: WORKBUDDY_DISPLAY_NAME,
				settingsNs: LOOMY_SETTINGS_NS,
				settingsPath: [],
				declared: false
			}]));
		}
		if (enabled("trae")) {
			releases.push(ctx.llm.registerAdapter([TRAE_PROVIDER], trae.adapter));
			releases.push(ctx.llm.registerConfigurableProviders([{
				provider: TRAE_PROVIDER,
				displayName: TRAE_DISPLAY_NAME,
				settingsNs: LOOMY_SETTINGS_NS,
				settingsPath: [],
				declared: false
			}]));
		}
		ctx.effect(() => () => {
			for (const release of releases) release();
		});
		reapply = async () => {
			if (closed) return;
			if (enabled("loomy")) try {
				try {
					await catalog.refreshFromApi(await readLoomyCredential(authFile()));
				} catch {
					await catalog.refreshFromFile(configFile());
				}
			} catch (error) {
				ctx.logger.warn("dsh-loomy-connect: using fallback Loomy catalog", error);
			}
			if (enabled("workbuddy")) try {
				await workbuddy.refresh();
			} catch (error) {
				ctx.logger.warn("dsh-loomy-connect: using fallback WorkBuddy catalog", error);
			}
			if (enabled("trae")) try {
				await trae.refresh();
			} catch (error) {
				ctx.logger.warn("dsh-loomy-connect: using fallback Trae catalog", error);
			}
		};
		await reapply();
	};
	register().catch((error) => ctx.logger.error("dsh-loomy-connect: failed to start loopback gateways", error));
}
export { Config, FALLBACK_TRAE_MODELS, FALLBACK_WORKBUDDY_MODELS, GuardError, LOOMY_API_BASE, LOOMY_AUTH_SESSION_KEY, LOOMY_POINTS_KEY, LOOMY_PROVIDER, LOOMY_SETTINGS_NS, LOOMY_STATUS_PATH, LoomyCatalog, LoomyUpstreamClient, TRAE_AUTH_FILE_ENV, TRAE_DISPLAY_NAME, TRAE_EDITION_ENV, TRAE_PROVIDER, TRAE_TOKEN_ENV, TraeAuthStore, TraeCatalog, TraeUpstreamClient, UpstreamGuard, WORKBUDDY_AUTH_FILE_ENV, WORKBUDDY_DISPLAY_NAME, WORKBUDDY_PROVIDER, WORKBUDDY_TOKEN_ENV, WorkBuddyAuthStore, WorkBuddyCatalog, WorkBuddyUpstreamClient, apply, createLoomyAdapter, createLoomyShim, createProviderGateway, createProviderGatewayAdapter, createTraeProvider, createTraeSseTransformer, createWorkBuddyProvider, decodeTcValue, defaultLoomyAuthPath, defaultLoomyConfigPath, defaultLoomyLocalStorageDir, defaultTraeAuthCandidates, defaultWorkBuddyAuthCandidates, estimateRequestTokens, extractLoomyAuthSessions, extractLoomyPoints, guardOptionsFromEnv, inject, loomyStatusHandler, loomyWebStatus, loopbackHost, loopbackOrigin, name, newestLoomyPoints, normalizeHeaders, parseLoomyApiModels, parseLoomyAuth, parseLoomyModels, parseLoomyPointsRecord, parseRetryAfter, parseTraeAuthText, parseTraeModels, parseWorkBuddyAuth, parseWorkBuddyModels, prepareLoomyBody, prepareTraeBody, prepareWorkBuddyBody, readLoomyCredential, readLoomyPoints, readLoomySessionFromStorage, redactUpstreamError, registerLoomyStatusRoute, resetLoomyPointsCache, resolveAuthFile, traeApiBase, traeHeaders, traeRefreshTarget, workbuddyChatHeaders };
