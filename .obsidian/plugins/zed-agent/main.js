"use strict";

/*
 * Zed Agent — a Zed-style ACP chat panel for OpenCode, inside Obsidian.
 *
 * The plugin spawns `opencode acp` and speaks JSON-RPC / Agent Client Protocol
 * over stdio. It intentionally supports one agent (OpenCode) so it can stay
 * small and focus on the panel experience.
 */

const {
	Plugin,
	ItemView,
	Notice,
	MarkdownRenderer,
	Setting,
	PluginSettingTab,
	FuzzySuggestModal,
	Component,
	TFile,
	setIcon,
} = require("obsidian");

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { pathToFileURL } = require("url");

const VIEW_TYPE = "zed-agent-view";
const PANEL_TITLE = "Zed Agent";
const PROTOCOL_VERSION = 1;

const MAX_ATTACHMENT_CHARS = 200_000;
const MAX_TOTAL_CONTEXT_CHARS = 400_000;

const DEFAULT_SETTINGS = {
	command: "",
	args: "acp",
	showThoughts: true,
};

function detectOpencodeBinary() {
	const candidates = [
		"/opt/homebrew/bin/opencode",
		"/usr/local/bin/opencode",
		path.join(os.homedir(), ".opencode/bin/opencode"),
		path.join(os.homedir(), ".local/bin/opencode"),
	];
	for (const candidate of candidates) {
		try {
			if (fs.existsSync(candidate)) return candidate;
		} catch (error) {
			/* ignore */
		}
	}
	return "opencode";
}

function getVaultPath(plugin) {
	const adapter = plugin.app.vault.adapter;
	if (adapter && adapter.basePath) return adapter.basePath;
	return process.cwd();
}

function getVaultRelativePath(plugin, absolutePath) {
	const base = getVaultPath(plugin);
	const normalized = path.resolve(absolutePath);
	if (normalized !== base && !normalized.startsWith(base + path.sep)) return null;
	return path.relative(base, normalized).split(path.sep).join("/");
}

function splitArgs(value) {
	const args = [];
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
	let match;
	while ((match = re.exec(value || ""))) {
		args.push(match[1] !== undefined ? match[1] : match[2] !== undefined ? match[2] : match[3]);
	}
	return args;
}

function errorMessage(error) {
	if (!error) return "Unknown error";
	if (typeof error === "string") return error;
	if (error.message) return error.message;
	try {
		return JSON.stringify(error);
	} catch (e) {
		return String(error);
	}
}

function basename(filePath) {
	if (!filePath) return "";
	const parts = String(filePath).split(/[\\/]/);
	return parts[parts.length - 1] || String(filePath);
}

function formatTokens(value) {
	const n = Number(value) || 0;
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(n);
}

function contentToText(content) {
	if (!content) return "";
	if (typeof content === "string") return content;
	if (content.type === "text") return content.text || "";
	if (content.type === "resource_link") return `@${content.name || content.uri || ""}`;
	return "";
}

function flattenSelectOptions(options) {
	const out = [];
	for (const item of options || []) {
		if (!item) continue;
		if (Array.isArray(item.options)) {
			out.push(...flattenSelectOptions(item.options));
		} else if (item.value !== undefined) {
			out.push(item);
		}
	}
	return out;
}

function toolStatusIcon(status) {
	switch (status) {
		case "in_progress":
			return "loader-2";
		case "completed":
			return "check";
		case "failed":
		case "rejected":
		case "cancelled":
			return "x";
		case "waiting_for_confirmation":
			return "circle-alert";
		default:
			return "circle";
	}
}

function permissionOptionIcon(option) {
	const kind = String(option?.kind || "");
	const name = String(option?.name || "").toLowerCase();
	const allow = kind.startsWith("allow") || (!kind && /allow|approve|accept|yes/.test(name));
	if (allow) return kind.includes("always") ? "check-check" : "check";
	if (kind.startsWith("reject") || /reject|deny|no/.test(name)) {
		return kind.includes("always") ? "ban" : "x";
	}
	return "circle-dot";
}

function actionIcon(label) {
	const text = String(label || "").toLowerCase();
	if (/settings|config/.test(text)) return "settings";
	if (/retry|reconnect|restart|refresh/.test(text)) return "rotate-cw";
	if (/new|create|add/.test(text)) return "plus";
	if (/stop|cancel|close/.test(text)) return "x";
	return "arrow-right";
}

function toolIcon(kind) {
	switch (kind) {
		case "read":
			return "file-text";
		case "edit":
			return "pencil";
		case "delete":
			return "trash-2";
		case "move":
			return "move";
		case "search":
			return "search";
		case "execute":
			return "terminal";
		case "fetch":
			return "globe";
		case "think":
			return "brain";
		default:
			return "wrench";
	}
}

function toolTitle(data) {
	const raw = data.rawInput || {};
	const kind = data.kind || "other";

	if (kind === "execute" && raw.command) return `$ ${raw.command}`;
	if (kind === "search" && raw.pattern) return `Search "${raw.pattern}"`;
	if (raw.path) {
		const prefix =
			kind === "edit"
				? "Edit"
				: kind === "delete"
					? "Delete"
					: kind === "move"
						? "Move"
						: kind === "read"
							? "Read"
							: "";
		return prefix ? `${prefix} ${basename(raw.path)}` : basename(raw.path);
	}
	if (raw.pattern) return String(raw.pattern);
	if (data.title && !/^(shell|write|edit|read|grep|glob|ls|task)$/i.test(data.title)) {
		return data.title;
	}
	return data.name || data.title || "Tool";
}

/* ------------------------------------------------------------------ */
/* ACP client                                                          */
/* ------------------------------------------------------------------ */

class AcpClient {
	constructor(plugin, options) {
		this.plugin = plugin;
		this.options = options || {};
		this.child = null;
		this.pending = new Map();
		this.nextId = 1;
		this.buffer = "";
		this.sessionId = null;
		this.stderrTail = "";
		this.alive = false;
		this.disposed = false;
		this.started = false;
		this.exitHandled = false;
		this.agentInfo = null;
		this.authMethods = [];
	}

	get cwd() {
		return this.options.cwd || getVaultPath(this.plugin);
	}

	async start() {
		if (this.child) throw new Error("The agent is already running.");

		const settings = this.plugin.settings || {};
		const command = (settings.command || "").trim() || detectOpencodeBinary();
		const args = splitArgs((settings.args || "").trim() || "acp");

		const env = Object.assign({}, process.env);
		const pathParts = [
			"/opt/homebrew/bin",
			"/usr/local/bin",
			path.join(os.homedir(), ".local/bin"),
			path.join(os.homedir(), ".opencode/bin"),
			"/usr/bin",
			"/bin",
			"/usr/sbin",
			"/sbin",
		];
		const existing = (env.PATH || "").split(":").filter(Boolean);
		env.PATH = Array.from(new Set([...pathParts, ...existing])).join(":");
		if (!env.HOME) env.HOME = os.homedir();
		if (!env.SHELL) env.SHELL = "/bin/zsh";

		this.log(`spawn ${command} ${args.join(" ")} (cwd: ${this.cwd})`);

		let child;
		try {
			child = spawn(command, args, {
				cwd: this.cwd,
				env,
				stdio: ["pipe", "pipe", "pipe"],
			});
		} catch (error) {
			throw new Error(`Could not start OpenCode (${command}): ${errorMessage(error)}`);
		}

		this.child = child;
		this.alive = true;

		const handleExit = (error) => {
			this.alive = false;
			this.failAll(error);
			if (this.disposed || this.exitHandled) return;
			this.exitHandled = true;
			this.options.onExit?.(error);
		};

		child.on("error", (error) => {
			handleExit(error);
		});

		child.on("exit", (code, signal) => {
			const reason = signal ? `signal ${signal}` : `exit code ${code}`;
			handleExit(
				new Error(
					`OpenCode exited (${reason}).${this.stderrTail ? "\n\n" + this.stderrTail : ""}`,
				),
			);
		});

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => this.onStdout(chunk));

		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk) => {
			this.stderrTail = (this.stderrTail + chunk).slice(-4000);
			this.options.onStderr?.(chunk);
		});

		const init = await this.request(
			"initialize",
			{
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: {
					fs: { readTextFile: true, writeTextFile: true },
					terminal: false,
				},
				clientInfo: {
					name: "zed-agent",
					title: PANEL_TITLE,
					version: this.plugin.manifest.version,
				},
			},
			20_000,
		);

		this.agentInfo = init?.agentInfo || null;
		this.authMethods = init?.authMethods || [];

		const session = await this.request("session/new", { cwd: this.cwd, mcpServers: [] }, 30_000);
		this.sessionId = session.sessionId;
		this.started = true;
		return { init, session };
	}

	async newSession() {
		const session = await this.request("session/new", { cwd: this.cwd, mcpServers: [] }, 30_000);
		this.sessionId = session.sessionId;
		return session;
	}

	setConfigOption(configId, value) {
		return this.request(
			"session/set_config_option",
			{ sessionId: this.sessionId, configId, value },
			20_000,
		);
	}

	prompt(prompt) {
		return this.request("session/prompt", { sessionId: this.sessionId, prompt }, 0);
	}

	cancel() {
		if (!this.sessionId) return;
		this.notify("session/cancel", { sessionId: this.sessionId });
	}

	request(method, params, timeoutMs = 30_000) {
		if (!this.child || !this.alive) return Promise.reject(new Error("OpenCode is not running."));
		const id = this.nextId++;
		const message = { jsonrpc: "2.0", id, method };
		if (params !== undefined) message.params = params;

		return new Promise((resolve, reject) => {
			const entry = { resolve, reject, timer: null };
			if (timeoutMs > 0) {
				entry.timer = setTimeout(() => {
					this.pending.delete(id);
					reject(new Error(`Timed out waiting for ${method}.`));
				}, timeoutMs);
			}
			this.pending.set(id, entry);
			try {
				this.sendRaw(message);
			} catch (error) {
				this.pending.delete(id);
				if (entry.timer) clearTimeout(entry.timer);
				reject(error);
			}
		});
	}

	notify(method, params) {
		if (!this.child || !this.alive) return;
		const message = { jsonrpc: "2.0", method };
		if (params !== undefined) message.params = params;
		this.sendRaw(message);
	}

	respond(id, result) {
		this.sendRaw({ jsonrpc: "2.0", id, result });
	}

	respondError(id, code, message) {
		this.sendRaw({ jsonrpc: "2.0", id, error: { code, message } });
	}

	sendRaw(message) {
		if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
			throw new Error("The agent input stream is closed.");
		}
		this.child.stdin.write(JSON.stringify(message) + "\n");
	}

	onStdout(chunk) {
		this.buffer += chunk;
		let index;
		while ((index = this.buffer.indexOf("\n")) !== -1) {
			const line = this.buffer.slice(0, index).replace(/\r$/, "");
			this.buffer = this.buffer.slice(index + 1);
			if (!line.trim()) continue;
			let message;
			try {
				message = JSON.parse(line);
			} catch (error) {
				this.log(`ignoring non-JSON output: ${line.slice(0, 200)}`);
				continue;
			}
			this.handleMessage(message);
		}
	}

	handleMessage(message) {
		if (message.method !== undefined) {
			if (message.id !== undefined && message.id !== null) {
				void this.handleAgentRequest(message);
			} else {
				this.handleAgentNotification(message);
			}
			return;
		}

		if (message.id === undefined) return;
		const entry = this.pending.get(message.id);
		if (!entry) return;
		this.pending.delete(message.id);
		if (entry.timer) clearTimeout(entry.timer);
		if (message.error) {
			entry.reject(new Error(message.error.message || `Request failed (${message.error.code})`));
		} else {
			entry.resolve(message.result);
		}
	}

	handleAgentNotification(message) {
		if (message.method === "session/update") {
			const params = message.params || {};
			this.options.onUpdate?.(params.sessionId, params.update);
			return;
		}
		this.log(`unhandled notification: ${message.method}`);
	}

	async handleAgentRequest(message) {
		const { id, method, params } = message;
		try {
			if (method === "session/request_permission") {
				let outcome;
				try {
					outcome = await this.options.onPermission?.(params || {});
				} catch (error) {
					outcome = { outcome: "cancelled" };
				}
				this.respond(id, { outcome: outcome || { outcome: "cancelled" } });
				return;
			}

			if (method === "fs/read_text_file") {
				this.respond(id, await this.readTextFile(params || {}));
				return;
			}

			if (method === "fs/write_text_file") {
				await this.writeTextFile(params || {});
				this.respond(id, {});
				return;
			}

			if (method.startsWith("terminal/")) {
				this.respondError(id, -32601, "Terminal support is not enabled in Zed Agent.");
				return;
			}

			this.respondError(id, -32601, `Method not supported: ${method}`);
		} catch (error) {
			this.respondError(id, -32603, errorMessage(error));
		}
	}

	async readTextFile(params) {
		const target = this.resolvePath(params.path);
		let content = await fs.promises.readFile(target, "utf8");
		const lines = content.split("\n");
		const start = typeof params.line === "number" && params.line > 0 ? params.line - 1 : 0;
		const limit = typeof params.limit === "number" && params.limit > 0 ? params.limit : null;
		content = lines.slice(start, limit ? start + limit : lines.length).join("\n");
		return { content };
	}

	async writeTextFile(params) {
		const target = this.resolvePath(params.path);
		await fs.promises.mkdir(path.dirname(target), { recursive: true });
		await fs.promises.writeFile(target, params.content ?? "", "utf8");
	}

	resolvePath(filePath) {
		if (!filePath) throw new Error("Missing file path.");
		if (path.isAbsolute(filePath)) return filePath;
		return path.join(this.cwd, filePath);
	}

	log(message) {
		this.options.onLog?.(message);
	}

	failAll(error) {
		for (const entry of this.pending.values()) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.reject(error);
		}
		this.pending.clear();
	}

	async dispose() {
		this.disposed = true;
		this.alive = false;
		this.failAll(new Error("The agent was stopped."));
		if (!this.child) return;
		const child = this.child;
		this.child = null;
		try {
			child.stdin.end();
		} catch (error) {
			/* ignore */
		}
		try {
			child.kill("SIGTERM");
		} catch (error) {
			/* ignore */
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
		if (child.exitCode === null) {
			try {
				child.kill("SIGKILL");
			} catch (error) {
				/* ignore */
			}
		}
	}
}

/* ------------------------------------------------------------------ */
/* Small helpers for the view                                          */
/* ------------------------------------------------------------------ */

class NoteSuggestModal extends FuzzySuggestModal {
	constructor(app, onChoose) {
		super(app);
		this.onChoose = onChoose;
		this.setPlaceholder("Attach a note…");
	}

	getItems() {
		return this.app.vault.getMarkdownFiles();
	}

	getItemText(file) {
		return file.path;
	}

	onChooseItem(file) {
		this.onChoose(file);
	}
}

/* ------------------------------------------------------------------ */
/* The panel                                                           */
/* ------------------------------------------------------------------ */

class ZedAgentView extends ItemView {
	constructor(leaf, plugin) {
		super(leaf);
		this.plugin = plugin;
		this.client = null;
		this.sessionId = null;
		this.agentLabel = "";
		this.state = "idle";
		this.turn = null;
		this.turnCounter = 0;
		this.attachments = [];
		this.commands = [];
		this.configOptions = [];
		this.pendingPermissions = new Set();
		this.workingTimer = null;
		this.workingStarted = 0;
		this.stopTimer = null;
		this.popupItems = null;
		this.popupIndex = 0;
		this.closed = false;
		this.connecting = false;
		this.creatingSession = false;
	}

	getViewType() {
		return VIEW_TYPE;
	}

	getDisplayText() {
		return PANEL_TITLE;
	}

	getIcon() {
		return "bot";
	}

	async onOpen() {
		this.buildUi();
		await this.connect();
	}

	async onClose() {
		this.closed = true;
		this.clearTimers();
		this.cancelPendingPermissions();
		this.closePopup();
		if (this.turn?.mdComponent) {
			this.turn.mdComponent.unload();
			this.turn.mdComponent = null;
		}
		if (this.client) {
			const client = this.client;
			this.client = null;
			await client.dispose();
		}
	}

	/* ---------------- UI construction ---------------- */

	buildUi() {
		const container = this.contentEl;
		container.empty();
		container.addClass("za-host");

		const root = container.createDiv({ cls: "za-root" });

		const header = root.createDiv({ cls: "za-header" });
		const brand = header.createDiv({ cls: "za-brand" });
		this.dotEl = brand.createDiv({ cls: "za-dot" });
		this.titleEl = brand.createDiv({ cls: "za-title", text: "New Thread" });
		this.statusEl = brand.createDiv({ cls: "za-status", text: "idle" });

		const actions = header.createDiv({ cls: "za-header-actions" });
		const newButton = actions.createEl("button", {
			cls: "za-icon-btn",
			attr: { "aria-label": "New session", title: "New session" },
		});
		setIcon(newButton, "plus");
		newButton.onclick = () => void this.startNewSession();

		const settingsButton = actions.createEl("button", {
			cls: "za-icon-btn",
			attr: { "aria-label": "Agent settings", title: "Agent settings" },
		});
		setIcon(settingsButton, "settings");
		settingsButton.onclick = () => this.plugin.openSettings();

		this.transcriptEl = root.createDiv({ cls: "za-transcript" });
		this.registerDomEvent(this.transcriptEl, "scroll", () => {
			const el = this.transcriptEl;
			this.userScrolledUp = el.scrollHeight - el.scrollTop - el.clientHeight > 60;
		});

		const composer = root.createDiv({ cls: "za-composer" });
		this.attachmentEl = composer.createDiv({ cls: "za-attachments za-hidden" });

		const inputWrap = composer.createDiv({ cls: "za-input-wrap" });
		this.cmdPopupEl = inputWrap.createDiv({ cls: "za-cmd-popup za-hidden" });
		this.inputEl = inputWrap.createEl("textarea", {
			cls: "za-input",
			attr: { placeholder: "Message OpenCode, @ to include notes, / for commands", rows: "3" },
		});

		const composerActions = composer.createDiv({ cls: "za-composer-actions" });
		this.hintEl = composerActions.createDiv({
			cls: "za-hint",
			text: "",
		});

		this.attachButton = composerActions.createEl("button", {
			cls: "za-icon-btn",
			attr: { "aria-label": "Attach note", title: "Attach note" },
		});
		setIcon(this.attachButton, "paperclip");
		this.attachButton.onclick = () => this.openNotePicker();
		composerActions.prepend(this.attachButton);

		this.usageEl = composerActions.createSpan({ cls: "za-usage za-hidden" });
		this.modeSelect = composerActions.createEl("select", { cls: "za-model za-mode-select" });
		this.modelSelect = composerActions.createEl("select", { cls: "za-model" });

		this.sendButton = composerActions.createEl("button", {
			cls: "za-send",
			attr: { "aria-label": "Send", title: "Send" },
		});
		setIcon(this.sendButton, "arrow-up");
		this.sendButton.onclick = () => this.onSendClicked();

		this.registerDomEvent(this.inputEl, "input", () => {
			this.resizeInput();
			this.updatePopup();
			this.updateSendButton();
		});

		this.registerDomEvent(this.inputEl, "keydown", (event) => this.onInputKeydown(event));

		this.registerDomEvent(document, "mousedown", (event) => {
			if (
				this.popupEl &&
				!this.popupEl.contains(event.target) &&
				event.target !== this.inputEl
			) {
				this.closePopup();
			}
		});

		this.showEmptyState();
		this.setStatus("idle");
	}

	/* ---------------- connection ---------------- */

	async connect() {
		if (this.closed || this.connecting) return;
		this.connecting = true;
		try {
			if (this.client) {
				const old = this.client;
				this.client = null;
				await old.dispose();
			}

			this.sessionId = null;
			this.setStatus("starting");

			const client = new AcpClient(this.plugin, {
				cwd: getVaultPath(this.plugin),
				onUpdate: (sessionId, update) => this.onUpdate(sessionId, update),
				onPermission: (params) => this.onPermission(params),
				onExit: (error) => this.handleClientExit(error),
				onStderr: (chunk) => console.debug("[zed-agent:stderr]", chunk),
				onLog: (message) => console.debug("[zed-agent]", message),
			});
			this.client = client;

			try {
				const { init, session } = await client.start();
				if (this.closed || this.client !== client) return;

				this.sessionId = session.sessionId;
				this.agentLabel = init?.agentInfo
					? `${init.agentInfo.name || "OpenCode"}${
							init.agentInfo.version ? " " + init.agentInfo.version : ""
						}`
					: "OpenCode";
				this.titleEl.title = this.agentLabel;
				this.renderConfigOptions(session.configOptions);
				this.clearTranscript();
				this.setStatus("ready");
			} catch (error) {
				if (this.closed || this.client !== client) return;
				this.client = null;
				await client.dispose();
				this.showConnectError(error);
			}
		} finally {
			this.connecting = false;
		}
	}

	showConnectError(error) {
		const message = errorMessage(error);
		const hint = /ENOENT|not found|Could not start/i.test(message)
			? "\n\nInstall OpenCode, or point Zed Agent at the binary in Settings → Zed Agent."
			: "";
		this.removeEmptyState();
		this.addSystem(`Could not start OpenCode.${hint}\n\n${message}`, true, [
			{ label: "Open settings", onClick: () => this.plugin.openSettings() },
			{ label: "Retry", onClick: () => void this.connect() },
		]);
		this.setStatus("error");
	}

	handleClientExit(error) {
		if (this.closed) return;
		const wasStarting = this.state === "starting";
		this.client = null;
		if (wasStarting) {
			this.showConnectError(error);
			return;
		}
		this.removeEmptyState();
		this.addSystem(`OpenCode stopped.\n\n${errorMessage(error)}`, true, [
			{ label: "Reconnect", onClick: () => void this.connect() },
			{ label: "Settings", onClick: () => this.plugin.openSettings() },
		]);
		this.setStatus("offline");
	}

	/* ---------------- status ---------------- */

	setStatus(state) {
		this.state = state;
		this.dotEl.className = "za-dot za-dot-" + state;
		switch (state) {
			case "starting":
				this.statusEl.textContent = "starting";
				break;
			case "ready":
				this.statusEl.textContent = "ready";
				break;
			case "working":
				this.statusEl.textContent = "working";
				this.startWorkingTimer();
				break;
			case "stopping":
				this.statusEl.textContent = "stopping";
				break;
			case "error":
				this.statusEl.textContent = "error";
				break;
			case "offline":
				this.statusEl.textContent = "offline";
				break;
			default:
				this.statusEl.textContent = state;
				break;
		}
		this.dotEl.title = `OpenCode: ${this.statusEl.textContent}`;
		this.dotEl.setAttribute("aria-label", this.dotEl.title);
		if (state !== "working") this.stopWorkingTimer();
		this.updateSendButton();
	}

	startWorkingTimer() {
		this.stopWorkingTimer();
		this.workingStarted = Date.now();
		this.workingTimer = window.setInterval(() => {
			const seconds = Math.floor((Date.now() - this.workingStarted) / 1000);
			this.statusEl.textContent = `working · ${seconds}s`;
			this.dotEl.title = `OpenCode: ${this.statusEl.textContent}`;
		}, 1000);
	}

	stopWorkingTimer() {
		if (this.workingTimer) {
			window.clearInterval(this.workingTimer);
			this.workingTimer = null;
		}
	}

	clearTimers() {
		this.stopWorkingTimer();
		if (this.stopTimer) {
			window.clearTimeout(this.stopTimer);
			this.stopTimer = null;
		}
		if (this.turn && this.turn.renderTimer) {
			window.clearTimeout(this.turn.renderTimer);
			this.turn.renderTimer = null;
		}
	}

	/* ---------------- config / usage ---------------- */

	renderConfigOptions(options) {
		if (!Array.isArray(options)) return;
		this.configOptions = options;
		const model = options.find((option) => option.category === "model" || option.id === "model");
		const mode = options.find((option) => option.category === "mode" || option.id === "mode");
		this.populateConfigSelect(this.modelSelect, model, "Model");
		this.populateConfigSelect(this.modeSelect, mode, "Mode");
	}

	populateConfigSelect(select, option, label) {
		select.empty();
		select.onchange = null;
		if (!option || option.type !== "select") {
			select.addClass("za-hidden");
			return;
		}
		select.removeClass("za-hidden");
		select.title = option.name || label;
		select.setAttribute("aria-label", option.name || label);

		const values = flattenSelectOptions(option.options);
		if (!values.length) {
			select.addClass("za-hidden");
			return;
		}

		for (const value of values) {
			select.createEl("option", {
				value: String(value.value),
				text: value.name || String(value.value),
			});
		}
		select.value = String(option.currentValue ?? "");

		select.onchange = async () => {
			const next = select.value;
			select.disabled = true;
			try {
				if (!this.client || !this.client.alive) {
					throw new Error("OpenCode is not running.");
				}
				const result = await this.client.setConfigOption(option.id, next);
				if (result?.configOptions) {
					this.renderConfigOptions(result.configOptions);
				} else {
					option.currentValue = next;
				}
			} catch (error) {
				new Notice(`Could not change ${label.toLowerCase()}: ${errorMessage(error)}`);
				select.value = String(option.currentValue ?? "");
			} finally {
				select.disabled = false;
			}
		};
	}

	setUsage(update) {
		if (!update || !update.size) {
			this.usageEl.addClass("za-hidden");
			return;
		}
		this.usageEl.removeClass("za-hidden");
		this.usageEl.textContent = `${formatTokens(update.used)}/${formatTokens(update.size)}`;
		let title = `Context: ${Number(update.used || 0).toLocaleString()} / ${Number(
			update.size,
		).toLocaleString()} tokens`;
		if (update.cost && Number(update.cost.amount)) {
			title += ` · $${Number(update.cost.amount).toFixed(4)}`;
		}
		this.usageEl.title = title;
	}

	/* ---------------- transcript ---------------- */

	showEmptyState() {
		this.removeEmptyState();
		this.emptyEl = this.transcriptEl.createDiv({ cls: "za-empty" });
		this.emptyEl.createEl("strong", { text: PANEL_TITLE });
		const line = this.emptyEl.createDiv({ cls: "za-empty-line" });
		line.setText(
			this.agentLabel
				? `Connected to ${this.agentLabel} over ACP.`
				: "Starting OpenCode over ACP…",
		);
		const hint = this.emptyEl.createDiv({ cls: "za-empty-hint" });
		hint.setText(
			"Ask about your vault. Type @ to attach notes, / for commands. Edits appear as diffs and sensitive actions ask before running.",
		);
	}

	removeEmptyState() {
		if (this.emptyEl) {
			this.emptyEl.remove();
			this.emptyEl = null;
		}
	}

	clearTranscript() {
		if (this.turn?.mdComponent) {
			this.turn.mdComponent.unload();
			this.turn.mdComponent = null;
		}
		this.transcriptEl.empty();
		this.turn = null;
		this.titleEl.setText("New Thread");
		this.removeEmptyState();
		this.showEmptyState();
	}

	addSystem(text, isError = false, actions = []) {
		this.removeEmptyState();
		const el = this.transcriptEl.createDiv({
			cls: "za-system" + (isError ? " za-error" : ""),
		});
		el.setText(text);
		if (actions.length) {
			const row = el.createDiv({ cls: "za-system-actions" });
			for (const action of actions) {
				const button = row.createEl("button", {
					cls: "za-icon-btn",
					attr: { "aria-label": action.label, title: action.label },
				});
				setIcon(button, action.icon || actionIcon(action.label));
				button.onclick = () => action.onClick();
			}
		}
		this.scrollToBottom(true);
		return el;
	}

	addUserMessage(text, attachments) {
		this.removeEmptyState();
		const message = this.transcriptEl.createDiv({ cls: "za-msg za-user" });
		if (attachments.length) {
			const context = message.createDiv({ cls: "za-user-context" });
			for (const file of attachments) {
				context.createSpan({ cls: "za-context-chip", text: "@" + file.path });
			}
		}
		message.createDiv({ cls: "za-user-text", text: text || "(attached notes)" });
		this.scrollToBottom(true);
	}

	startTurn() {
		const message = this.transcriptEl.createDiv({ cls: "za-msg za-agent" });
		const body = message.createDiv({ cls: "za-turn-body" });
		return {
			id: ++this.turnCounter,
			message,
			body,
			text: "",
			markdownEl: null,
			renderTimer: null,
			renderSeq: 0,
			thoughtEl: null,
			thoughtBody: null,
			thoughtText: "",
			tools: new Map(),
			planEl: null,
			planRows: null,
			finalized: false,
		};
	}

	finishTurn(turn, result) {
		if (!turn || turn.finalized) return;
		turn.finalized = true;
		this.cancelPendingPermissions();
		if (this.stopTimer) {
			window.clearTimeout(this.stopTimer);
			this.stopTimer = null;
		}
		const reason = result?.stopReason;
		if (reason === "cancelled") {
			this.addTurnNote(turn, "Stopped.");
		} else if (reason === "max_tokens") {
			this.addTurnError(turn, new Error("The agent reached its token limit."));
		} else if (reason === "max_turn_requests") {
			this.addTurnError(turn, new Error("The agent reached its request limit for this turn."));
		} else if (reason === "refusal") {
			this.addTurnError(turn, new Error("The agent refused to continue."));
		}

		if (
			!turn.text &&
			!turn.tools.size &&
			!turn.planEl &&
			!turn.hadError &&
			!turn.hadNote
		) {
			this.addTurnNote(turn, "(no response)");
		}
		this.setStatus(this.client && this.client.alive ? "ready" : "offline");
		this.scrollToBottom();
	}

	addTurnNote(turn, text) {
		if (!turn) return;
		turn.hadNote = true;
		turn.body.createDiv({ cls: "za-system", text });
	}

	addTurnError(turn, error) {
		if (!turn) return;
		turn.hadError = true;
		turn.body.createDiv({ cls: "za-system za-error", text: errorMessage(error) });
	}

	/* ---------------- prompt sending ---------------- */

	onSendClicked() {
		if (this.state === "working") {
			this.stop();
			return;
		}
		if (this.state === "stopping") return;
		void this.sendMessage();
	}

	async sendMessage() {
		if (this.state !== "ready" || !this.client) {
			new Notice("The agent is not ready yet.");
			return;
		}
		const text = this.inputEl.value.trim();
		if (!text && !this.attachments.length) return;

		const attachments = this.attachments.slice();
		this.attachments = [];
		this.renderAttachments();
		this.inputEl.value = "";
		this.resizeInput();
		this.closePopup();
		this.updateSendButton();

		if (this.titleEl.textContent === "New Thread" && text) {
			this.titleEl.setText(text.split("\n")[0].slice(0, 80));
		}
		this.addUserMessage(text, attachments);
		const turn = this.startTurn();
		this.turn = turn;
		this.setStatus("working");

		const turnId = turn.id;
		const sessionId = this.sessionId;

		try {
			const blocks = await this.buildPromptBlocks(text, attachments);
			if (
				this.closed ||
				this.turn !== turn ||
				this.sessionId !== sessionId ||
				this.state !== "working"
			) {
				return;
			}
			const result = await this.client.prompt(blocks);
			if (this.closed || this.turn !== turn) return;
			this.finishTurn(turn, result);
		} catch (error) {
			if (this.closed || this.turn !== turn) return;
			this.addTurnError(turn, error);
			this.finishTurn(turn, null);
		}
	}

	async buildPromptBlocks(text, attachments) {
		const blocks = [];
		if (text) blocks.push({ type: "text", text });

		const files = attachments.slice();
		for (const file of this.resolveMentions(text)) {
			if (!files.some((existing) => existing.path === file.path)) files.push(file);
		}

		let total = 0;
		for (const file of files) {
			try {
				let content = await this.app.vault.cachedRead(file);
				if (content.length > MAX_ATTACHMENT_CHARS) {
					content = content.slice(0, MAX_ATTACHMENT_CHARS) + "\n\n[truncated]";
				}
				if (total + content.length > MAX_TOTAL_CONTEXT_CHARS) break;
				total += content.length;
				blocks.push({
					type: "resource",
					resource: {
						uri: pathToFileURL(this.getAbsolutePath(file)).href,
						mimeType: "text/markdown",
						text: content,
					},
				});
			} catch (error) {
				console.warn("[zed-agent] could not read attachment", file.path, error);
			}
		}

		if (!blocks.length) blocks.push({ type: "text", text: "(empty prompt)" });
		return blocks;
	}

	resolveMentions(text) {
		const found = [];
		const seen = new Set();
		const sourcePath = this.app.workspace.getActiveFile()?.path || "";
		const re = /(^|[\s(])@([^\s@]+)/g;
		let match;
		while ((match = re.exec(text || ""))) {
			let token = match[2].replace(/[.,;:!?)\]}]+$/, "");
			token = token.replace(/^\[\[|\]\]$/g, "");
			if (!token) continue;

			let file = this.app.metadataCache.getFirstLinkpathDest(token, sourcePath);
			if (!file && !/\.md$/i.test(token)) {
				file = this.app.metadataCache.getFirstLinkpathDest(token + ".md", sourcePath);
			}
			if (!file) {
				const direct = this.app.vault.getAbstractFileByPath(token);
				if (direct instanceof TFile) file = direct;
			}
			if (file instanceof TFile && !seen.has(file.path)) {
				seen.add(file.path);
				found.push(file);
			}
		}
		return found;
	}

	getAbsolutePath(file) {
		const base = getVaultPath(this.plugin);
		return path.join(base, file.path);
	}

	stop() {
		if (!this.client || this.state !== "working") return;
		this.setStatus("stopping");
		this.cancelPendingPermissions();
		this.client.cancel();
		if (this.stopTimer) window.clearTimeout(this.stopTimer);
		this.stopTimer = window.setTimeout(() => {
			if (this.state !== "stopping") return;
			if (this.turn) this.finishTurn(this.turn, { stopReason: "cancelled" });
			this.setStatus(this.client && this.client.alive ? "ready" : "offline");
		}, 8000);
	}

	/* ---------------- ACP updates ---------------- */

	onUpdate(sessionId, update) {
		if (this.closed || !update) return;

		if (update.sessionUpdate === "available_commands_update") {
			this.commands = update.availableCommands || [];
			if (this.popupItems) this.updatePopup();
			return;
		}

		if (sessionId !== this.sessionId) return;

		const turn = this.turn;
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
				this.appendAgentText(turn, update.content);
				break;
			case "agent_thought_chunk":
				this.appendThought(turn, update.content);
				break;
			case "tool_call":
			case "tool_call_update":
				this.upsertTool(turn, update);
				break;
			case "plan":
				this.upsertPlan(turn, update.entries);
				break;
			case "config_option_update":
				this.renderConfigOptions(update.configOptions);
				break;
			case "current_mode_update":
				if (this.modeSelect) this.modeSelect.value = update.currentModeId || "";
				break;
			case "usage_update":
				this.setUsage(update);
				break;
			case "notice":
				this.addSystem(
					`${update.title || "Notice"}${update.description ? "\n\n" + update.description : ""}`,
					update.severity === "error",
				);
				break;
			case "user_message_chunk":
			case "session_message":
			case "session_message_chunk":
			case "subagent_update":
			case "session_info_update":
			case "plan_update":
			case "plan_removed":
			case "compaction_update":
			case "compaction_summary_chunk":
				break;
			default:
				console.debug("[zed-agent] unhandled update", update.sessionUpdate);
				break;
		}
	}

	appendAgentText(turn, content) {
		if (!turn) return;
		const text = contentToText(content);
		if (!text) return;
		if (!turn.markdownEl) {
			turn.markdownEl = turn.body.createDiv({ cls: "za-markdown" });
			turn.markdownEl.textContent = "";
		}
		turn.text += text;
		this.scheduleMarkdownRender(turn);
		this.scrollToBottom();
	}

	appendThought(turn, content) {
		if (!turn || !this.plugin.settings.showThoughts) return;
		const text = contentToText(content);
		if (!text) return;
		if (!turn.thoughtEl) {
			turn.thoughtEl = turn.body.createEl("details", { cls: "za-thought" });
			turn.thoughtEl.open = false;
			const summary = turn.thoughtEl.createEl("summary", {
				cls: "za-thought-summary",
			});
			const icon = summary.createSpan({ cls: "za-thought-icon" });
			setIcon(icon, "brain");
			summary.createSpan({ cls: "za-thought-title", text: "Thinking" });
			turn.thoughtChevron = summary.createSpan({ cls: "za-thought-chevron" });
			setIcon(turn.thoughtChevron, "chevron-right");
			turn.thoughtEl.addEventListener("toggle", () => {
				if (turn.thoughtChevron) {
					setIcon(
						turn.thoughtChevron,
						turn.thoughtEl.open ? "chevron-down" : "chevron-right",
					);
				}
			});
			turn.thoughtBody = turn.thoughtEl.createDiv({ cls: "za-thought-body" });
		}
		turn.thoughtText += text;
		turn.thoughtBody.textContent = turn.thoughtText;
		this.scrollToBottom();
	}

	scheduleMarkdownRender(turn) {
		if (!turn || !turn.markdownEl || turn.renderTimer) return;
		turn.renderTimer = window.setTimeout(() => {
			turn.renderTimer = null;
			void this.renderMarkdown(turn);
		}, 70);
	}

	async renderMarkdown(turn) {
		if (!turn || !turn.markdownEl || !turn.markdownEl.isConnected) return;
		const seq = ++turn.renderSeq;
		const text = turn.text;
		const holder = document.createElement("div");

		if (turn.mdComponent) {
			try {
				turn.mdComponent.unload();
			} catch (error) {
				/* ignore */
			}
			turn.mdComponent = null;
		}
		const component = new Component();
		component.load();
		turn.mdComponent = component;

		try {
			await MarkdownRenderer.render(
				this.app,
				text,
				holder,
				this.app.workspace.getActiveFile()?.path || "",
				component,
			);
		} catch (error) {
			holder.setText(text);
		}
		if (seq !== turn.renderSeq || !turn.markdownEl || !turn.markdownEl.isConnected) return;
		turn.markdownEl.empty();
		while (holder.firstChild) turn.markdownEl.appendChild(holder.firstChild);
		this.scrollToBottom();
	}

	upsertTool(turn, data) {
		if (!turn || !data?.toolCallId) return;
		const id = data.toolCallId;
		let entry = turn.tools.get(id);

		if (!entry) {
			const el = turn.body.createDiv({
				cls: "za-tool",
				attr: { "data-status": data.status || "pending" },
			});
			const head = el.createDiv({ cls: "za-tool-head" });
			const iconEl = head.createSpan({ cls: "za-tool-icon" });
			const titleEl = head.createSpan({ cls: "za-tool-title" });
			const statusEl = head.createSpan({ cls: "za-tool-status" });
			const chevron = head.createSpan({ cls: "za-tool-chevron" });
			setIcon(chevron, "chevron-right");
			const bodyEl = el.createDiv({ cls: "za-tool-body" });
			head.setAttribute("tabindex", "0");
			head.setAttribute("role", "button");
			const toggle = () => {
				entry.toggled = true;
				el.toggleClass("za-open", !el.hasClass("za-open"));
			};
			head.onclick = toggle;
			head.onkeydown = (event) => {
				if (event.key === "Enter" || event.key === " ") {
					event.preventDefault();
					toggle();
				}
			};
			const permHost = el.createDiv({ cls: "za-tool-perm" });
			entry = {
				data: {},
				el,
				iconEl,
				titleEl,
				statusEl,
				bodyEl,
				permHost,
				iconKind: "",
			};
			turn.tools.set(id, entry);
		}

		entry.data = Object.assign({}, entry.data, data);
		const merged = entry.data;
		entry.el.setAttribute("data-status", merged.status || "pending");

		const kind = merged.kind || "other";
		if (entry.iconKind !== kind) {
			entry.iconKind = kind;
			setIcon(entry.iconEl, toolIcon(kind));
		}
		entry.titleEl.setText(toolTitle(merged));
		entry.titleEl.title = merged.title || merged.name || "";
		setIcon(entry.statusEl, toolStatusIcon(merged.status));
		entry.statusEl.setAttribute("aria-label", merged.status || "pending");
		entry.el.setAttribute("data-kind", kind);
		if (!entry.toggled) {
			entry.el.toggleClass("za-open", kind === "execute" || kind === "edit" || merged.status === "failed");
		}
		this.renderToolBody(entry);
		this.scrollToBottom();
	}

	renderToolBody(entry) {
		const data = entry.data;
		const raw = data.rawInput || {};
		const body = entry.bodyEl;
		body.empty();

		let rendered = false;
		for (const item of Array.isArray(data.content) ? data.content : []) {
			if (!item) continue;
			if (item.type === "content" && item.content) {
				const text = contentToText(item.content);
				if (text) {
					body.createEl("pre", { text });
					rendered = true;
				}
			} else if (item.type === "diff") {
				this.renderDiff(body, item);
				rendered = true;
			} else if (item.type === "terminal") {
				body.createEl("pre", { text: `[terminal ${item.terminalId || ""}]` });
				rendered = true;
			}
		}

		if (!rendered) {
			if (raw.command) {
				body.createEl("pre", { text: `$ ${raw.command}` });
				rendered = true;
			} else if (raw.oldString !== undefined || raw.newString !== undefined) {
				this.renderDiff(body, {
					path: raw.path,
					oldText: raw.oldString,
					newText: raw.newString,
				});
				rendered = true;
			} else if (raw.path && raw.content !== undefined) {
				body.createEl("pre", { text: String(raw.content) });
				rendered = true;
			} else if (raw.pattern) {
				body.createEl("pre", { text: String(raw.pattern) });
				rendered = true;
			}
		}

		if (!rendered && Array.isArray(data.locations) && data.locations.length) {
			for (const location of data.locations) {
				if (!location?.path) continue;
				const line = body.createDiv({ cls: "za-tool-path", text: location.path });
				this.makePathClickable(line, location.path);
			}
		}
	}

	renderDiff(parent, diff) {
		const oldText = diff.oldText ?? "";
		const newText = diff.newText ?? "";
		const details = parent.createEl("details", { cls: "za-diff" });
		details.open = true;
		const summary = details.createEl("summary", {
			text: diff.path ? basename(diff.path) : "diff",
		});
		summary.title = diff.path || "";

		const body = details.createDiv({ cls: "za-diff-body" });
		const add = (text, cls) => {
			body.createDiv({ cls: "za-diff-line " + cls, text });
		};
		const lines = (value) => {
			const parts = String(value).split("\n");
			if (parts.length && parts[parts.length - 1] === "") parts.pop();
			return parts;
		};
		if (oldText) {
			for (const line of lines(oldText)) add("- " + line, "za-diff-del");
		}
		if (newText) {
			for (const line of lines(newText)) add("+ " + line, "za-diff-add");
		}
		if (!body.firstChild) body.createDiv({ cls: "za-diff-line", text: "(empty)" });
	}

	makePathClickable(el, absolutePath) {
		const relative = getVaultRelativePath(this.plugin, absolutePath);
		if (!relative) return;
		const file = this.app.vault.getAbstractFileByPath(relative);
		if (!(file instanceof TFile)) return;
		el.addClass("za-clickable-path");
		el.title = relative;
		el.onclick = () => {
			void this.app.workspace.getLeaf("tab").openFile(file);
		};
	}

	upsertPlan(turn, entries) {
		if (!turn) return;
		if (!turn.planEl) {
			turn.planEl = turn.body.createDiv({ cls: "za-plan" });
			turn.planEl.createDiv({ cls: "za-plan-title", text: "Plan" });
			turn.planRows = turn.planEl.createDiv();
		}
		turn.planRows.empty();
		for (const entry of entries || []) {
			const row = turn.planRows.createDiv({
				cls: "za-plan-row za-plan-" + (entry.status || "pending"),
			});
			row.createSpan({
				cls: "za-plan-mark",
				text:
					entry.status === "completed"
						? "✓"
						: entry.status === "in_progress"
							? "▸"
							: "·",
			});
			row.createSpan({ cls: "za-plan-text", text: entry.content || "" });
		}
		this.scrollToBottom();
	}

	/* ---------------- permissions ---------------- */

	onPermission(params) {
		return new Promise((resolve) => {
			if (this.closed) {
				resolve({ outcome: "cancelled" });
				return;
			}

			const turn = this.turn;
			const toolId = params?.toolCall?.toolCallId;
			let host = null;
			if (turn && toolId && turn.tools.has(toolId)) {
				host = turn.tools.get(toolId).permHost;
			}
			if (!host) host = turn ? turn.body : this.transcriptEl;

			const box = host.createDiv({ cls: "za-perm" });
			box.createDiv({ cls: "za-perm-title", text: "Permission required" });
			const description =
				params?.toolCall?.title ||
				params?.toolCall?.rawInput?.command ||
				"The agent wants to use a tool.";
			box.createDiv({ cls: "za-perm-desc", text: description });
			const buttons = box.createDiv({ cls: "za-perm-buttons" });

			let done = false;
			const finish = (outcome) => {
				if (done) return;
				done = true;
				this.pendingPermissions.delete(finish);
				for (const button of buttons.querySelectorAll("button")) button.disabled = true;
				const label =
					outcome.outcome === "selected"
						? params.options?.find((option) => option.optionId === outcome.optionId)?.name ||
							"Selected"
						: "Cancelled";
				box.createDiv({ cls: "za-perm-result", text: label });
				resolve(outcome);
				this.scrollToBottom();
			};
			this.pendingPermissions.add(finish);

			for (const option of params.options || []) {
				const isAllow = String(option.kind || "").startsWith("allow");
				const button = buttons.createEl("button", {
					cls: "za-btn " + (isAllow ? "za-btn-accent" : "za-btn-danger"),
					text: option.name || option.optionId,
				});
				button.onclick = () =>
					finish({ outcome: "selected", optionId: option.optionId });
			}
			const cancel = buttons.createEl("button", { cls: "za-btn", text: "Cancel" });
			cancel.onclick = () => finish({ outcome: "cancelled" });

			this.scrollToBottom(true);
		});
	}

	cancelPendingPermissions() {
		for (const finish of Array.from(this.pendingPermissions)) {
			try {
				finish({ outcome: "cancelled" });
			} catch (error) {
				/* ignore */
			}
		}
		this.pendingPermissions.clear();
	}

	/* ---------------- sessions ---------------- */

	async startNewSession() {
		if (this.creatingSession) return;
		if (this.state === "working" || this.state === "stopping") this.stop();
		if (!this.client || !this.client.alive || !this.client.started) {
			await this.connect();
			return;
		}

		this.creatingSession = true;
		const oldSession = this.sessionId;
		this.cancelPendingPermissions();
		this.setStatus("starting");
		try {
			const session = await this.client.newSession();
			if (this.closed) return;
			this.sessionId = session.sessionId;
			this.renderConfigOptions(session.configOptions);
			this.usageEl.addClass("za-hidden");
			this.clearTranscript();
			this.setStatus("ready");
			if (oldSession && oldSession !== this.sessionId) {
				try {
					this.client.notify("session/close", { sessionId: oldSession });
				} catch (error) {
					/* ignore */
				}
			}
		} catch (error) {
			this.addSystem(`Could not create a new session.\n\n${errorMessage(error)}`, true);
			this.setStatus(this.client && this.client.alive ? "ready" : "offline");
		} finally {
			this.creatingSession = false;
		}
	}

	/* ---------------- composer ---------------- */

	openNotePicker() {
		new NoteSuggestModal(this.app, (file) => this.addAttachment(file)).open();
	}

	addAttachment(file) {
		if (!(file instanceof TFile)) return;
		if (this.attachments.some((existing) => existing.path === file.path)) return;
		this.attachments.push(file);
		this.renderAttachments();
		this.updateSendButton();
		this.inputEl.focus();
	}

	renderAttachments() {
		this.attachmentEl.empty();
		if (!this.attachments.length) {
			this.attachmentEl.addClass("za-hidden");
			return;
		}
		this.attachmentEl.removeClass("za-hidden");
		for (const file of this.attachments) {
			const chip = this.attachmentEl.createDiv({ cls: "za-context-chip" });
			chip.createSpan({ cls: "za-context-name", text: "@" + file.path });
			const remove = chip.createEl("button", {
				cls: "za-context-remove",
				attr: { "aria-label": "Remove", title: "Remove" },
			});
			setIcon(remove, "x");
			remove.onclick = () => {
				this.attachments = this.attachments.filter((item) => item.path !== file.path);
				this.renderAttachments();
				this.updateSendButton();
			};
		}
	}

	resizeInput() {
		if (!this.inputEl) return;
		this.inputEl.style.height = "auto";
		this.inputEl.style.height = Math.min(this.inputEl.scrollHeight, 140) + "px";
	}

	updateSendButton() {
		if (!this.sendButton) return;
		const working = this.state === "working" || this.state === "stopping";
		this.sendButton.classList.toggle("za-stop", working);
		setIcon(this.sendButton, working ? "square" : "arrow-up");
		const title = working ? "Stop" : "Send";
		this.sendButton.title = title;
		this.sendButton.setAttribute("aria-label", title);
		if (working) {
			this.sendButton.disabled = this.state === "stopping";
		} else {
			this.sendButton.disabled = !this.canSend();
		}
	}

	canSend() {
		if (this.state !== "ready") return false;
		return this.inputEl.value.trim().length > 0 || this.attachments.length > 0;
	}

	scrollToBottom(force = false) {
		if (!this.transcriptEl) return;
		if (force || !this.userScrolledUp) {
			this.transcriptEl.scrollTop = this.transcriptEl.scrollHeight;
		}
	}

	/* ---------------- popup (commands / mentions) ---------------- */

	onInputKeydown(event) {
		if (this.popupItems && this.popupItems.length) {
			if (event.key === "ArrowDown") {
				event.preventDefault();
				this.movePopup(1);
				return;
			}
			if (event.key === "ArrowUp") {
				event.preventDefault();
				this.movePopup(-1);
				return;
			}
			if (event.key === "Enter" || event.key === "Tab") {
				event.preventDefault();
				this.choosePopupItem(this.popupIndex);
				return;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				this.closePopup();
				return;
			}
		}

		if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			this.onSendClicked();
		}
	}

	updatePopup() {
		if (!this.inputEl) return;
		const value = this.inputEl.value;
		const pos = this.inputEl.selectionStart ?? value.length;
		const before = value.slice(0, pos);

		const mention = before.match(/(^|\s)@([^\s@]*)$/);
		if (mention) {
			this.showMentionPopup(mention[2], before.length - mention[2].length - 1);
			return;
		}

		if (/^\/[^\s]*$/.test(before) && this.commands.length) {
			this.showCommandPopup(before.slice(1));
			return;
		}

		this.closePopup();
	}

	showCommandPopup(query) {
		const lower = query.toLowerCase();
		const items = this.commands
			.filter((command) => command.name.toLowerCase().includes(lower))
			.slice(0, 12)
			.map((command) => ({
				label: "/" + command.name,
				description: command.description || "",
				apply: () => {
					this.inputEl.value = "/" + command.name + " ";
					const end = this.inputEl.value.length;
					this.inputEl.setSelectionRange(end, end);
				},
			}));
		if (!items.length) {
			this.closePopup();
			return;
		}
		this.showPopup(items);
	}

	showMentionPopup(query, atIndex) {
		const lower = query.toLowerCase();
		const files = this.app.vault
			.getMarkdownFiles()
			.filter((file) => file.path.toLowerCase().includes(lower))
			.sort((a, b) => {
				const aStarts = a.path.toLowerCase().startsWith(lower) ? 0 : 1;
				const bStarts = b.path.toLowerCase().startsWith(lower) ? 0 : 1;
				return aStarts - bStarts || a.path.length - b.path.length;
			})
			.slice(0, 12);

		if (!files.length) {
			this.closePopup();
			return;
		}

		const items = files.map((file) => ({
			label: file.path,
			description: "",
			apply: () => {
				const value = this.inputEl.value;
				const pos = this.inputEl.selectionStart ?? value.length;
				const before = value.slice(0, pos);
				const after = value.slice(pos);
				const match = before.match(/(^|\s)@([^\s@]*)$/);
				if (match) {
					const start = before.length - match[2].length - 1;
					this.inputEl.value = value.slice(0, start) + value.slice(pos);
					const end = start + after.length;
					this.inputEl.setSelectionRange(end, end);
				} else {
					this.inputEl.value = value.slice(0, atIndex) + value.slice(atIndex + query.length + 1);
				}
				this.addAttachment(file);
			},
		}));
		this.showPopup(items);
	}

	showPopup(items) {
		this.popupItems = items;
		this.popupIndex = 0;
		this.popupEl = this.cmdPopupEl;
		this.popupEl.empty();
		this.popupEl.removeClass("za-hidden");
		items.forEach((item, index) => {
			const el = this.popupEl.createDiv({
				cls: "za-cmd-item" + (index === 0 ? " za-cmd-item-active" : ""),
			});
			el.createSpan({ cls: "za-cmd-name", text: item.label });
			if (item.description) {
				el.createSpan({ cls: "za-cmd-desc", text: item.description });
			}
			el.onmousedown = (event) => {
				event.preventDefault();
				this.choosePopupItem(index);
			};
		});
	}

	movePopup(delta) {
		if (!this.popupItems || !this.popupEl) return;
		const next =
			(this.popupIndex + delta + this.popupItems.length) % this.popupItems.length;
		this.popupIndex = next;
		const children = this.popupEl.children;
		for (let i = 0; i < children.length; i++) {
			children[i].classList.toggle("za-cmd-item-active", i === next);
		}
	}

	choosePopupItem(index) {
		const item = this.popupItems?.[index];
		if (!item) return;
		const apply = item.apply;
		this.closePopup();
		apply();
		this.resizeInput();
		this.updateSendButton();
		this.inputEl.focus();
	}

	closePopup() {
		this.popupItems = null;
		if (this.popupEl) {
			this.popupEl.addClass("za-hidden");
			this.popupEl.empty();
		}
	}
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

class ZedAgentSettingTab extends PluginSettingTab {
	constructor(app, plugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display() {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl("h2", { text: "Zed Agent" });
		containerEl.createEl("p", {
			cls: "setting-item-description",
			text: "A Zed-style agent panel for Obsidian that talks to OpenCode over the Agent Client Protocol (ACP). Desktop only.",
		});

		new Setting(containerEl)
			.setName("OpenCode binary")
			.setDesc(
				`Path to the OpenCode executable. Leave empty to auto-detect. Detected: ${detectOpencodeBinary()}`,
			)
			.addText((text) =>
				text
					.setPlaceholder(detectOpencodeBinary())
					.setValue(this.plugin.settings.command)
					.onChange(async (value) => {
						this.plugin.settings.command = value.trim();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Agent arguments")
			.setDesc("Arguments passed to the binary. The default starts OpenCode's ACP server.")
			.addText((text) =>
				text
					.setPlaceholder("acp")
					.setValue(this.plugin.settings.args)
					.onChange(async (value) => {
						this.plugin.settings.args = value.trim() || "acp";
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Show thinking")
			.setDesc("Show the agent's internal reasoning in a collapsible block.")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.showThoughts).onChange(async (value) => {
					this.plugin.settings.showThoughts = value;
					await this.plugin.saveSettings();
				}),
			);

		const help = containerEl.createEl("p", { cls: "setting-item-description" });
		help.setText(
			"OpenCode must be installed and authenticated. Run `opencode auth login` in a terminal if the agent cannot use a model. The agent runs with the same file and shell access it has in your terminal; permission requests are shown in the panel.",
		);
	}
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

class ZedAgentPlugin extends Plugin {
	async onload() {
		await this.loadSettings();

		this.registerView(VIEW_TYPE, (leaf) => new ZedAgentView(leaf, this));

		this.addRibbonIcon("bot", "Open Zed Agent", () => {
			void this.activateView();
		});

		this.addCommand({
			id: "open-zed-agent",
			name: "Open agent panel",
			callback: () => void this.activateView(),
		});

		this.addCommand({
			id: "new-zed-agent-session",
			name: "New agent session",
			callback: () => void this.newSession(),
		});

		this.addSettingTab(new ZedAgentSettingTab(this.app, this));
	}

	onunload() {
		this.app.workspace.detachLeavesOfType(VIEW_TYPE);
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, (await this.loadData()) || {});
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	async activateView() {
		let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
		if (!leaf) {
			leaf = this.app.workspace.getRightLeaf(false);
			if (!leaf) leaf = this.app.workspace.getRightLeaf(true);
			if (!leaf) leaf = this.app.workspace.getLeaf(true);
			await leaf.setViewState({ type: VIEW_TYPE, active: true });
		}
		this.app.workspace.revealLeaf(leaf);
		return leaf;
	}

	async newSession() {
		const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
		if (leaf?.view instanceof ZedAgentView) {
			this.app.workspace.revealLeaf(leaf);
			await leaf.view.startNewSession();
			return;
		}
		await this.activateView();
	}

	openSettings() {
		try {
			this.app.setting.open();
			this.app.setting.openTabById(this.manifest.id);
		} catch (error) {
			new Notice("Open Settings → Community Plugins → Zed Agent.");
		}
	}
}

module.exports = ZedAgentPlugin;
