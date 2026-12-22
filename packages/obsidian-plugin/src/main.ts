import { ItemView, Notice, Platform, Plugin, TFile, TFolder, TAbstractFile, setIcon } from "obsidian";
import {
	DEFAULT_SETTINGS,
	SyncEngine,
	S3Provider,
	SyncStateStore,
	UnlockCache,
	atRestCodec,
	convertFolderToAtRest,
	convertFolderToPlaintext,
	createKeyFile,
	isDotPath,
	pathsToSync,
	reencryptAtRestFolder,
	unlockKeyFile,
	type FolderKeyFile,
	shouldExclude,
	type CloudProvider,
	type LockedFolder,
	type PluginSettings,
	type SyncResult,
} from "@cloud-drive-sync/core";
import { FolderSecrets } from "./encryption/folder-secrets";
import { ConfirmModal, PasswordFormModal } from "./encryption/encryption-modals";
import { AtRestManager, ENCRYPTED_NOTE_VIEW, PRIVATE_NOTES_VIEW } from "./at-rest/at-rest-manager";
import { EncryptedNoteView } from "./at-rest/encrypted-note-view";
import { PrivateNotesView } from "./at-rest/private-notes-view";
import { CloudSyncSettingTab } from "./settings";
import { FolderPickerModal } from "./sync/folder-picker-modal";
import { GoogleDriveApi } from "./providers/google-drive/google-drive-api";
import { GoogleAuthExpiredError, GoogleDriveAuth } from "./providers/google-drive/google-drive-auth";
import { GoogleDriveReauthModal } from "./providers/google-drive/google-drive-reauth-modal";
import { GoogleDriveProvider } from "./providers/google-drive/google-drive-provider";
import { ObsidianHttpClient } from "./http/obsidian-http-client";
import { ObsidianLocalFileSystem } from "./fs/obsidian-local-fs";
import { ObsidianSyncUI } from "./sync/obsidian-sync-ui";
import { SyncResultsModal } from "./sync/sync-results-modal";

const DEBOUNCE_MS = 5000;
const STATUS_REFRESH_MS = 10_000;

function relativeTime(ms: number): string {
	const diff = Date.now() - ms;
	if (diff < 60_000) return "< 1m ago";
	if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
	if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
	return new Date(ms).toLocaleDateString();
}

export default class CloudSyncPlugin extends Plugin {
	settings: PluginSettings = DEFAULT_SETTINGS;
	private syncIntervalId: number | null = null;
	private statusRefreshId: number | null = null;
	private statusBarEl: HTMLElement | null = null;
	private ribbonEl: HTMLElement | null = null;
	private mobileActionEl: HTMLElement | null = null;
	// Phone only: opens Private notes (the ribbon isn't reachable there)
	private mobilePrivateEl: HTMLElement | null = null;
	private pendingPaths: Set<string> = new Set();
	private debounceTimer: number | null = null;
	private currentStage = "";
	// Set when Google rejects the refresh token. Automatic syncs stop until the
	// user signs in again; a manual sync reopens the reconnect prompt.
	googleAuthExpired = false;
	private reauthModalOpen = false;
	// True for the whole of a sync, including while it waits on a conflict,
	// results or plan dialog. Without it the interval timer started another
	// sync every few minutes and stacked a new dialog over the unanswered one.
	private syncInFlight = false;
	// Encrypted folders
	secrets!: FolderSecrets;
	// Survives engine rebuilds, so PBKDF2 runs once per folder per launch
	private unlockCache = new UnlockCache();
	lockedFolders: LockedFolder[] = [];
	atRest!: AtRestManager;
	// Lock notices already shown this session (folder + reason)
	private shownLocks = new Set<string>();
	// Too-big paths already announced by an automatic sync, so the same
	// oversized file doesn't raise a notice on every interval.
	private announcedTooBig: Set<string> = new Set();

	async onload(): Promise<void> {
		await this.loadSettings();
		this.secrets = new FolderSecrets(this.app);
		this.atRest = new AtRestManager(this);
		this.atRest.load();
		this.registerView(ENCRYPTED_NOTE_VIEW, (leaf) => new EncryptedNoteView(leaf, this));
		this.registerView(PRIVATE_NOTES_VIEW, (leaf) => new PrivateNotesView(leaf, this));
		this.registerExtensions(["cdse"], ENCRYPTED_NOTE_VIEW);
		this.addCommand({ id: "open-private-notes", name: "Open private notes", callback: () => void this.openPrivateNotes() });
		this.addCommand({
			id: "lock-private-notes",
			name: "Lock private notes",
			callback: async () => {
				await this.atRest.lockAll("manual");
				new Notice("Private notes locked");
			},
		});
		this.addRibbonIcon("lock", "Private notes", () => void this.openPrivateNotes());
		// Leaving the app (phone to background, window minimized) locks
		// everything at once.
		this.registerDomEvent(document, "visibilitychange", () => {
			if (document.visibilityState === "hidden") void this.atRest.lockAll("background");
		});

		this.addSettingTab(new CloudSyncSettingTab(this.app, this));

		// Ribbon icon only on desktop; phones use the native view-header
		// action button added in setupMobileAction().
		if (!Platform.isPhone) {
			this.ribbonEl = this.addRibbonIcon("cloud", "Cloud Sync", () => {
				this.runSync(true);
			});
		}
		this.updateRibbon("idle");

		this.addCommand({
			id: "sync-now",
			name: "Sync now",
			callback: () => {
				this.runSync(true);
			},
		});

		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.addClass("mod-clickable");
		this.statusBarEl.addEventListener("click", () => this.runSync(true));
		this.statusBarEl.setAttribute("aria-label", "Click to sync");
		this.updateStatusBar("idle");

		this.setupSyncInterval();
		this.setupStatusRefresh();
		this.setupFileWatcher();

		this.app.workspace.onLayoutReady(async () => {
			this.setupMobileAction();
			// An interrupted encryption change keeps its folder locked on every
			// device until it finishes, so resume it before anything else.
			if (this.settings.pendingEncryptionOp) await this.resumeEncryptionOp();
			if (this.settings.syncOnStartup) this.runSync();
		});
	}

	onunload(): void {
		if (this.syncIntervalId !== null) window.clearInterval(this.syncIntervalId);
		if (this.statusRefreshId !== null) window.clearInterval(this.statusRefreshId);
		if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
		this.mobileActionEl?.remove();
		this.mobileActionEl = null;
		this.mobilePrivateEl?.remove();
		this.mobilePrivateEl = null;
	}

	// Phone only: add a "cloud" action to the active view's header using
	// Obsidian's native addAction API, which positions and styles the button
	// for us. Re-added on leaf change since each view has its own header.
	private setupMobileAction(): void {
		if (!Platform.isPhone) return;
		this.addMobileActionToLeaf();
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => this.addMobileActionToLeaf())
		);
		// The lock button shows only once an at-rest folder is known here
		this.register(this.atRest.onChange(() => this.addMobilePrivateAction()));
	}

	private addMobileActionToLeaf(): void {
		const leaf = this.app.workspace.getMostRecentLeaf();
		if (!leaf || !(leaf.view instanceof ItemView)) return;
		this.mobileActionEl?.remove();
		this.mobileActionEl = leaf.view.addAction("cloud", "Cloud Sync", () => this.runSync(true));
		this.addMobilePrivateAction();
		this.updateRibbon(this.isGoogleAuthExpired() ? "error" : "idle");
	}

	private addMobilePrivateAction(): void {
		this.mobilePrivateEl?.remove();
		this.mobilePrivateEl = null;
		if (!Platform.isPhone || this.atRest.sessions.size === 0) return;
		const leaf = this.app.workspace.getMostRecentLeaf();
		if (!leaf || !(leaf.view instanceof ItemView)) return;
		this.mobilePrivateEl = leaf.view.addAction("lock", "Private notes", () => void this.openPrivateNotes());
	}

	private setupFileWatcher(): void {
		this.registerEvent(
			this.app.vault.on("create", (file: TAbstractFile) => {
				if (file instanceof TFile || file instanceof TFolder) this.queuePath(file.path);
			})
		);
		this.registerEvent(
			this.app.vault.on("modify", (file: TAbstractFile) => {
				if (file instanceof TFile) this.queuePath(file.path);
			})
		);
		this.registerEvent(
			this.app.vault.on("delete", (file: TAbstractFile) => {
				if (file instanceof TFile || file instanceof TFolder) this.queuePath(file.path);
			})
		);
		this.registerEvent(
			this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
				if (file instanceof TFile || file instanceof TFolder) {
					this.queuePath(oldPath);
					this.queuePath(file.path);
				}
			})
		);
	}

	private isConfigured(): boolean {
		if (this.settings.provider === "s3") {
			const s3 = this.settings.s3;
			return !!(s3.endpoint && s3.bucket && s3.accessKey && s3.secretKey);
		}
		const gd = this.settings.googleDrive;
		return !!(gd.refreshToken && gd.rootFolderId);
	}

	private queuePath(path: string): void {
		if (isDotPath(path) || shouldExclude(path, this.settings.excludePatterns)) return;
		if (!this.isConfigured()) return;
		// Don't queue before first sync
		if (this.settings.syncState.lastSyncTime === 0) return;

		this.pendingPaths.add(path);

		if (this.debounceTimer !== null) {
			window.clearTimeout(this.debounceTimer);
		}
		this.debounceTimer = window.setTimeout(() => {
			this.debounceTimer = null;
			this.flushPendingSync();
		}, DEBOUNCE_MS);
	}

	private async flushPendingSync(): Promise<void> {
		if (this.pendingPaths.size === 0) return;

		// Left queued; flushed when the running sync finishes.
		if (this.syncInFlight) return;

		const paths = new Set(this.pendingPaths);
		this.pendingPaths.clear();

		// The full sync after reconnecting picks up these paths.
		if (this.isGoogleAuthExpired()) return;

		const engine = this.getSyncEngine();
		if (!engine) return;

		this.syncInFlight = true;
		try {
			// The vault reports files a sync wrote the same way as the user's
			// edits. Keep only what no longer matches its sync record, or every
			// sync that downloads something is followed by one with nothing to do.
			const changed = await pathsToSync(
				paths,
				new SyncStateStore(this.settings.syncState, () => this.saveSettings()),
				new ObsidianLocalFileSystem(this.app),
				"",
			);
			if (changed.size === 0) return;

			this.updateStatusBar("syncing");
			this.updateRibbon("syncing");
			const result = await engine.syncPaths(changed);
			this.noteLockedFolders(result.lockedFolders);
			await this.atRest.onSynced(this.unlockCache, result.atRestFolders);
			this.reportTooBig(result, false);
			this.updateStatusBar("idle");
			this.updateRibbon("idle");
		} catch (e) {
			if (e instanceof GoogleAuthExpiredError) {
				this.handleGoogleAuthExpired(e);
				return;
			}
			this.updateStatusBar("error");
			this.updateRibbon("error");
			console.error("File watcher sync failed:", e);
		} finally {
			this.syncFinished();
		}
	}

	async loadSettings(): Promise<void> {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
		this.settings.googleDrive = Object.assign(
			{},
			DEFAULT_SETTINGS.googleDrive,
			this.settings.googleDrive
		);
		this.settings.s3 = Object.assign(
			{},
			DEFAULT_SETTINGS.s3,
			this.settings.s3
		);
		if (!this.settings.conflictStrategy) {
			this.settings.conflictStrategy = DEFAULT_SETTINGS.conflictStrategy;
		}
		this.settings.syncState = Object.assign(
			{},
			DEFAULT_SETTINGS.syncState,
			this.settings.syncState
		);
		if (!this.settings.syncState.files) {
			this.settings.syncState.files = {};
		}
		if (!this.settings.encryptedFolders) this.settings.encryptedFolders = [];
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	setupStatusRefresh(): void {
		if (this.statusRefreshId !== null) window.clearInterval(this.statusRefreshId);
		this.statusRefreshId = window.setInterval(() => {
			if (this.currentStage === "idle") {
				this.updateStatusBar("idle");
				this.updateRibbon("idle");
			}
		}, STATUS_REFRESH_MS);
		this.registerInterval(this.statusRefreshId);
	}

	setupSyncInterval(): void {
		if (this.syncIntervalId !== null) {
			window.clearInterval(this.syncIntervalId);
			this.syncIntervalId = null;
		}

		const minutes = this.settings.syncIntervalMinutes;
		if (minutes > 0) {
			this.syncIntervalId = window.setInterval(
				() => this.runSync(),
				minutes * 60 * 1000
			);
			this.registerInterval(this.syncIntervalId);
		}
	}

	private buildEngine(provider: CloudProvider, stateStore: SyncStateStore): SyncEngine {
		const ui = new ObsidianSyncUI(
			this.app, provider, stateStore,
			this.settings.debugMode ?? false,
			this.settings.mergeToolCommand,
		);
		ui.labelFor = async (path) => {
			const session = this.atRest.sessionFor(path);
			if (!session?.unlocked) return null;
			try {
				return `🔒 ${await session.plainPathOf(path)}`;
			} catch {
				return null;
			}
		};
		const engine = new SyncEngine(
			new ObsidianLocalFileSystem(this.app), "",
			provider, stateStore, ui,
			{
				conflictStrategy: this.settings.conflictStrategy,
				excludePatterns: this.settings.excludePatterns,
				debugMode: this.settings.debugMode,
				atRestCodec: atRestCodec((path) => this.atRest.sessionFor(path)),
				encryption: {
					folders: this.settings.encryptedFolders ?? [],
					passwordFor: (folder) => this.secrets.get(folder),
					unlockCache: this.unlockCache,
				},
				maxFileSize: this.maxFileSizeBytes(),
			},
		);
		engine.onNotice = (msg) => new Notice(msg);
		// Syncs run every few minutes and on every edit; show each lock once
		// per session, not on every pass.
		engine.onLocked = (locked) => {
			const key = `${locked.path}\u0000${locked.reason}`;
			if (this.shownLocks.has(key)) return;
			this.shownLocks.add(key);
			new Notice(`${locked.reason}. Nothing in it is synced on this device. Open Cloud Sync settings to fix it.`, 10_000);
		};
		return engine;
	}

	private noteLockedFolders(locked: LockedFolder[]): void {
		this.lockedFolders = locked;
		// Forget notices for folders that unlocked, so a later re-lock shows again
		const stillLocked = new Set(locked.map((l) => `${l.path}\u0000${l.reason}`));
		for (const key of this.shownLocks) if (!stillLocked.has(key)) this.shownLocks.delete(key);
	}

	// Mobile WebViews run out of memory on large whole-file buffers, so the
	// limit applies there only. undefined = no limit.
	private maxFileSizeBytes(): number | undefined {
		if (!Platform.isMobile) return undefined;
		const mb = this.settings.mobileMaxFileSizeMB;
		return mb > 0 ? Math.round(mb * 1024 * 1024) : undefined;
	}

	// Manual sync: list the files in the results dialog. Automatic sync: a
	// notice, only when a file is newly too big, since nothing about these
	// files changes from one interval to the next.
	private reportTooBig(result: SyncResult, manual: boolean): void {
		const paths = result.tooBig.map((i) => i.vaultPath);
		if (manual) {
			if (paths.length > 0) void new SyncResultsModal(this.app, result.tooBig).openAndWait();
		} else if (paths.some((p) => !this.announcedTooBig.has(p))) {
			new Notice(
				`Cloud Sync: ${paths.length} file(s) too big for this device, not synced. Sync manually to see the list.`
			);
		}
		for (const p of paths) this.announcedTooBig.add(p);
	}

	private getSyncEngine(): SyncEngine | null {
		if (this.settings.provider === "s3") {
			const s3 = this.settings.s3;
			if (!s3.endpoint || !s3.bucket || !s3.accessKey || !s3.secretKey) {
				new Notice("Configure S3 in plugin settings first");
				return null;
			}
			const provider = new S3Provider({
				endpoint: s3.endpoint,
				bucket: s3.bucket,
				accessKey: s3.accessKey,
				secretKey: s3.secretKey,
				region: s3.region || "us-east-1",
			}, new ObsidianHttpClient());
			const stateStore = new SyncStateStore(this.settings.syncState, () => this.saveSettings());
			return this.buildEngine(provider, stateStore);
		}

		if (this.settings.provider !== "google-drive") {
			new Notice("Only Google Drive and S3 are supported currently");
			return null;
		}

		const gd = this.settings.googleDrive;
		if (!gd.refreshToken || !gd.clientId || !gd.clientSecret || !gd.rootFolderId) {
			new Notice("Configure Google Drive in plugin settings first");
			return null;
		}

		const auth = new GoogleDriveAuth(gd, (updates) => {
			Object.assign(this.settings.googleDrive, updates);
			this.saveSettings();
		});

		const api = new GoogleDriveApi(() => auth.ensureValidToken());
		const provider = new GoogleDriveProvider(api, gd.rootFolderId);
		const stateStore = new SyncStateStore(this.settings.syncState, () =>
			this.saveSettings()
		);

		return this.buildEngine(provider, stateStore);
	}

	async runSync(manual = false): Promise<void> {
		if (this.isGoogleAuthExpired()) {
			if (manual) this.promptGoogleReauth();
			return;
		}

		if (this.syncInFlight) {
			if (manual) new Notice("Sync already running. Finish any open sync dialog first.");
			return;
		}

		const engine = this.getSyncEngine();
		if (!engine) return;

		this.syncInFlight = true;
		engine.onProgress = () => {
			this.currentStage = "syncing";
			this.updateStatusBar("syncing");
			this.updateRibbon("syncing");
		};

		this.currentStage = "syncing";
		this.updateStatusBar("syncing", "Connecting...");
		this.updateRibbon("syncing");
		try {
			const result = await engine.sync();
			this.noteLockedFolders(result.lockedFolders);
			await this.atRest.onSynced(this.unlockCache, result.atRestFolders);
			this.currentStage = "idle";
			this.updateStatusBar("idle");
			this.updateRibbon("idle");
			const parts: string[] = [];
			if (result.uploaded > 0) parts.push(`${result.uploaded} uploaded`);
			if (result.downloaded > 0) parts.push(`${result.downloaded} downloaded`);
			if (result.deleted > 0) parts.push(`${result.deleted} deleted`);
			if (result.conflicts > 0) parts.push(`${result.conflicts} conflicts resolved`);
			if (result.errors > 0) parts.push(`${result.errors} errors`);
			if (result.lockedFolders.length > 0) parts.push(`${result.lockedFolders.length} locked folder${result.lockedFolders.length === 1 ? "" : "s"} skipped`);
			if (result.tooBig.length > 0) parts.push(`${result.tooBig.length} too big for this device`);
			if (manual) {
				new Notice(parts.length > 0 ? `Sync: ${parts.join(", ")}` : "Everything up to date");
			}
			this.reportTooBig(result, manual);
		} catch (e) {
			if (e instanceof GoogleAuthExpiredError) {
				this.handleGoogleAuthExpired(e);
				return;
			}
			this.currentStage = "idle";
			this.updateStatusBar("error");
			this.updateRibbon("error");
			new Notice(
				`Sync failed: ${e instanceof Error ? e.message : String(e)}`
			);
		} finally {
			this.syncFinished();
		}
	}

	private syncFinished(): void {
		this.syncInFlight = false;
		// Edits made while a dialog was open
		if (this.pendingPaths.size > 0) this.flushPendingSync();
	}

	private isGoogleAuthExpired(): boolean {
		return this.googleAuthExpired && this.settings.provider === "google-drive";
	}

	private handleGoogleAuthExpired(e: GoogleAuthExpiredError): void {
		console.warn(e.message);
		this.googleAuthExpired = true;
		this.currentStage = "auth-expired";
		this.updateStatusBar("error", "Reconnect Google Drive");
		this.updateRibbon("error", "Cloud Sync · reconnect Google Drive");
		this.promptGoogleReauth();
	}

	promptGoogleReauth(): void {
		if (this.reauthModalOpen) return;
		const modal = new GoogleDriveReauthModal(
			this.app,
			this.settings.googleDrive.clientId,
			async (code) => {
				await this.completeGoogleAuth(code);
				new Notice("Reconnected to Google Drive");
				this.runSync(true);
			},
			() => {
				this.reauthModalOpen = false;
			},
		);
		this.reauthModalOpen = true;
		modal.open();
	}

	// Swaps in fresh tokens from an auth code. Leaves the sync folder and sync
	// state alone, so it serves both first sign-in and reconnecting.
	async completeGoogleAuth(code: string): Promise<void> {
		const gd = this.settings.googleDrive;
		const tokens = await GoogleDriveAuth.exchangeCode(code, gd.clientId, gd.clientSecret);
		gd.accessToken = tokens.accessToken;
		gd.refreshToken = tokens.refreshToken;
		gd.tokenExpiry = Date.now() + tokens.expiresIn * 1000;
		await this.saveSettings();
		this.googleAuthExpired = false;
		this.currentStage = "idle";
		this.updateStatusBar("idle");
		this.updateRibbon("idle");
	}

	async showFolderPicker(): Promise<void> {
		const gd = this.settings.googleDrive;
		const auth = new GoogleDriveAuth(gd, (updates) => {
			Object.assign(this.settings.googleDrive, updates);
			this.saveSettings();
		});
		const api = new GoogleDriveApi(() => auth.ensureValidToken());

		const appFolderId = await api.ensureAppFolder();
		const folders = await api.listFolders(appFolderId);
		const modal = new FolderPickerModal(this.app, folders, this.app.vault.getName());
		const choice = await modal.openAndWait();
		if (!choice) return;

		const chosen =
			"create" in choice
				? { id: await api.createFolder(appFolderId, choice.create), name: choice.create }
				: choice;

		if (chosen.id !== gd.rootFolderId) {
			// Sync history records remote ids in the old folder. Kept, every file
			// would look deleted remotely and be deleted locally; cleared, the
			// next sync is a first sync and asks which side wins.
			const state = this.settings.syncState;
			state.files = {};
			state.lastSyncTime = 0;
			delete state.remoteChangeToken;
		}
		gd.rootFolderId = chosen.id;
		gd.rootFolderName = chosen.name;
		await this.saveSettings();
		new Notice(`Sync folder set to: ${chosen.name}`);
	}

	// ---------- encrypted-at-rest folders ----------

	async openPrivateNotes(): Promise<void> {
		const existing = this.app.workspace.getLeavesOfType(PRIVATE_NOTES_VIEW)[0];
		const leaf = existing ?? this.app.workspace.getLeftLeaf(false) ?? this.app.workspace.getLeaf(true);
		if (!existing) await leaf.setViewState({ type: PRIVATE_NOTES_VIEW, active: true });
		await this.app.workspace.revealLeaf(leaf);
		// A tab restored at startup is deferred: Obsidian doesn't build its view
		// until something loads it, and the pane stays blank until then.
		await leaf.loadIfDeferred();
		if (!(leaf.view instanceof PrivateNotesView)) {
			await leaf.setViewState({ type: PRIVATE_NOTES_VIEW, active: true });
		}
		if (leaf.view instanceof PrivateNotesView) await leaf.view.renderPanel();
	}

	// Ask for the password and unlock; true when unlocked
	async unlockAtRest(folder: string): Promise<boolean> {
		const session = this.atRest.sessions.get(folder);
		if (!session) return false;
		const r = await new PasswordFormModal(this.app, {
			title: `Unlock ${folder}`,
			fields: [{ key: "password", label: "Password" }],
			submitText: "Unlock",
		}).openAndWait();
		if (!r) return false;
		try {
			await session.unlock(r.values.password!);
		} catch {
			new Notice(`Wrong password for ${folder}`);
			return false;
		}
		this.atRest.notifyChanged();
		return true;
	}

	// New empty at-rest folder: key file to the server, then cache it here
	async createAtRestFolder(folder: string, password: string): Promise<void> {
		if (this.syncInFlight) throw new Error("A sync is running. Try again when it finishes.");
		const engine = this.requireEngine();
		if (this.app.vault.getAbstractFileByPath(folder)) {
			throw new Error(`${folder} already exists in this vault; pick a new folder name`);
		}
		const keyFile = await engine.createAtRestFolder(folder, password);
		await this.app.vault.createFolder(folder);
		const session = await this.atRest.register(folder, keyFile);
		await session.unlock(password);
		this.atRest.notifyChanged();
		await this.openPrivateNotes();
		new Notice(`${folder} created. Keep its password in 1Password; it's never stored on this device.`, 10_000);
	}

	// Runs an at-rest folder operation with syncs before and after, holding the
	// sync lock and recording it as pending so it can be resumed. Resuming
	// needs the passwords again (they're never stored), so it's a button in
	// settings rather than automatic.
	private async runAtRestOp(
		op: { kind: "at-rest-convert" | "at-rest-plain" | "at-rest-change"; folder: string },
		label: string,
		run: (engine: SyncEngine) => Promise<void>,
	): Promise<boolean> {
		if (this.syncInFlight) throw new Error("A sync is running. Try again when it finishes.");
		const engine = this.requireEngine();
		this.syncInFlight = true;
		this.updateStatusBar("syncing", `${label} ${op.folder}…`);
		this.updateRibbon("syncing");
		try {
			// Pick up other devices' latest edits first, so nothing is lost
			await engine.sync();
			this.settings.pendingEncryptionOp = op;
			await this.saveSettings();
			await run(engine);
			// Carry the result to the server
			const result = await engine.sync();
			await this.atRest.onSynced(this.unlockCache, result.atRestFolders);
			delete this.settings.pendingEncryptionOp;
			await this.saveSettings();
			new Notice(`${label} ${op.folder}: done`);
			return true;
		} catch (e) {
			new Notice(`${label} ${op.folder} stopped: ${e instanceof Error ? e.message : String(e)}. Use Resume in Cloud Drive Sync settings.`, 15_000);
			return false;
		} finally {
			this.updateStatusBar("idle");
			this.updateRibbon("idle");
			this.syncFinished();
		}
	}

	private plaintextRemover(): (path: string) => Promise<void> {
		// Delete outright: Obsidian's trash would keep the plaintext around
		return async (path) => {
			const f = this.app.vault.getAbstractFileByPath(path);
			if (f instanceof TFile) await this.app.vault.delete(f);
		};
	}

	// Plaintext or transit-encrypted folder → encrypted at rest
	async convertToAtRest(folder: string, password: string): Promise<boolean> {
		const wasTransit = this.isEncryptedFolder(folder);
		if (wasTransit && this.lockedFolders.some((l) => l.path === folder)) {
			throw new Error(`Unlock the encrypted folder ${folder} on this device first, so its files are here to convert`);
		}
		if (this.atRest.sessions.has(folder) && this.settings.pendingEncryptionOp?.folder !== folder) {
			throw new Error(`${folder} is already encrypted at rest`);
		}
		return this.runAtRestOp({ kind: "at-rest-convert", folder }, "Encrypting at rest", async (engine) => {
			const probe = await engine.probeEncryption(folder, password);
			let keyFile: FolderKeyFile;
			if (probe.state === "encrypted" && probe.mode === "at-rest") {
				// Resuming: the key file is already there
				if (!probe.passwordOk) throw new Error(`Wrong password for ${folder}`);
				keyFile = probe.keyFile;
			} else {
				keyFile = (await createKeyFile(password, { mode: "at-rest" })).keyFile;
				await engine.writeKeyFileToServer(folder, keyFile);
				// The transit objects on the server are replaced by the at-rest
				// files this device uploads next
				if (wasTransit || probe.state === "encrypted") await engine.deleteServerObjectsUnder(folder);
			}
			const keys = await unlockKeyFile(keyFile, password);
			const fs = new ObsidianLocalFileSystem(this.app);
			await convertFolderToAtRest(fs, "", folder, keys, {
				removePlaintext: this.plaintextRemover(),
				onProgress: (n, total) => this.updateStatusBar("syncing", `Encrypting ${folder}: ${n}/${total}`),
			});
			if (wasTransit) await this.forgetEncryptedFolder(folder, false);
			const session = await this.atRest.register(folder, keyFile);
			await session.unlock(password);
		});
	}

	// Encrypted at rest → plaintext again
	async convertAtRestToPlaintext(folder: string, password: string): Promise<boolean> {
		const session = this.atRest.sessions.get(folder);
		if (!session) throw new Error(`${folder} is not an encrypted-at-rest folder on this device`);
		const keys = await unlockKeyFile(session.currentKeyFile, password).catch(() => {
			throw new Error(`Wrong password for ${folder}`);
		});
		await session.lock("manual");
		return this.runAtRestOp({ kind: "at-rest-plain", folder }, "Decrypting", async (engine) => {
			await convertFolderToPlaintext(new ObsidianLocalFileSystem(this.app), "", folder, keys);
			await engine.deleteKeyFileFromServer(folder);
			await this.atRest.unregister(folder);
		});
	}

	async changeAtRestPassword(folder: string, oldPassword: string, newPassword: string): Promise<boolean> {
		const session = this.atRest.sessions.get(folder);
		if (!session) throw new Error(`${folder} is not an encrypted-at-rest folder on this device`);
		await session.lock("manual");
		return this.runAtRestOp({ kind: "at-rest-change", folder }, "Re-encrypting", async (engine) => {
			const current = session.currentKeyFile;
			let oldKeys;
			let newKeyFile: FolderKeyFile;
			if (current.rotation?.previous) {
				// Resuming: current is the new generation, previous the old one
				oldKeys = await unlockKeyFile(current.rotation.previous, oldPassword);
				newKeyFile = current;
			} else {
				oldKeys = await unlockKeyFile(current, oldPassword).catch(() => {
					throw new Error(`Wrong current password for ${folder}`);
				});
				const { format, version, keyId, kdf, check, mode } = current;
				newKeyFile = (await createKeyFile(newPassword, {
					mode: "at-rest",
					rotation: { fromKeyId: keyId, previous: { format, version, keyId, kdf, check, ...(mode ? { mode } : {}) } },
				})).keyFile;
				// Other devices lock as soon as they see this
				await engine.writeKeyFileToServer(folder, newKeyFile);
				await this.atRest.register(folder, newKeyFile);
			}
			const newKeys = await unlockKeyFile(newKeyFile, newPassword).catch(() => {
				throw new Error(`Wrong new password for ${folder}`);
			});
			const r = await reencryptAtRestFolder(new ObsidianLocalFileSystem(this.app), "", folder, oldKeys, newKeys, {
				onProgress: (n, total) => this.updateStatusBar("syncing", `Re-encrypting ${folder}: ${n}/${total}`),
			});
			if (r.skipped.length) console.warn(`Unreadable files left in ${folder}:`, r.skipped);
			// Upload the new generation before telling other devices it's done
			await engine.sync();
			const finished: FolderKeyFile = { ...newKeyFile, rotation: null };
			await engine.writeKeyFileToServer(folder, finished);
			await this.atRest.register(folder, finished);
		});
	}

	// ---------- encrypted folders ----------

	isEncryptedFolder(folder: string): boolean {
		return (this.settings.encryptedFolders ?? []).includes(folder);
	}

	// Add a folder on this device: encrypts it if the server copy is
	// plaintext, or joins it if another device already encrypted it.
	async addEncryptedFolder(folder: string, password: string): Promise<void> {
		if (this.isEncryptedFolder(folder)) throw new Error(`${folder} is already set up on this device`);
		if (this.syncInFlight) throw new Error("A sync is running. Try again when it finishes.");
		const engine = this.requireEngine();
		const probe = await engine.probeEncryption(folder, password);
		if (probe.state === "encrypted" && probe.mode === "at-rest") {
			throw new Error(`${folder} is an encrypted-at-rest folder. Open Private notes to unlock it.`);
		}
		if (probe.state === "encrypted") {
			if (!probe.passwordOk) throw new Error(`Wrong password for ${folder}`);
			this.secrets.set(folder, password);
			this.settings.encryptedFolders = [...(this.settings.encryptedFolders ?? []), folder];
			await this.saveSettings();
			new Notice(`${folder} unlocked on this device`);
			this.runSync();
			return;
		}

		const ok = await new ConfirmModal(this.app, `Encrypt ${folder}?`, [
			"Every file in this folder will be encrypted on the server, including its file and subfolder names. The plaintext copies on the server are deleted.",
			"Update the Cloud Sync plugin on every device first. Devices on an older version will download unreadable files.",
			"Copies made before now (ZFS snapshots, backups) still hold the plaintext. Encryption only protects what is written from now on.",
			"Other devices stop syncing this folder until you enter the password there.",
		], "Encrypt").openAndWait();
		if (!ok) return;

		this.secrets.set(folder, password);
		this.settings.encryptedFolders = [...(this.settings.encryptedFolders ?? []), folder];
		await this.runEncryptionOp({ kind: "enable", folder }, (e) => e.enableEncryption(folder, password));
	}

	// Enter (or fix) the password on a device where the folder is locked
	async setFolderPassword(folder: string, password: string): Promise<void> {
		const probe = await this.requireEngine().probeEncryption(folder, password);
		if (probe.state !== "encrypted") throw new Error(`${folder} has no key file on the server`);
		if (!probe.passwordOk) throw new Error(`Wrong password for ${folder}`);
		this.secrets.set(folder, password);
		await this.saveSettings();
		new Notice(`${folder} unlocked on this device`);
		this.runSync();
	}

	async changeFolderPassword(folder: string, oldPassword: string, newPassword: string): Promise<void> {
		this.secrets.setOld(folder, oldPassword);
		this.secrets.set(folder, newPassword);
		const ok = await this.runEncryptionOp({ kind: "change", folder }, (e) =>
			e.changeEncryptionPassword(folder, oldPassword, newPassword),
		);
		if (ok) this.secrets.clearOld(folder);
	}

	async removeFolderEncryption(folder: string, password: string): Promise<void> {
		const ok = await this.runEncryptionOp({ kind: "remove", folder }, (e) => e.removeEncryption(folder, password));
		if (!ok) return;
		this.settings.encryptedFolders = (this.settings.encryptedFolders ?? []).filter((f) => f !== folder);
		this.secrets.clear(folder);
		await this.saveSettings();
	}

	// Drop the folder from this device's settings and forget its password,
	// without touching the server. Safe: if the folder still has a key file,
	// the engine keeps it locked anyway ("No password for ...").
	async forgetEncryptedFolder(folder: string, sync = true): Promise<void> {
		this.settings.encryptedFolders = (this.settings.encryptedFolders ?? []).filter((f) => f !== folder);
		this.secrets.clear(folder);
		await this.saveSettings();
		if (sync) this.runSync();
	}

	private requireEngine(): SyncEngine {
		const engine = this.getSyncEngine();
		if (!engine) throw new Error("Configure a sync provider first");
		return engine;
	}

	private async runEncryptionOp(
		op: { kind: "enable" | "change" | "remove"; folder: string },
		run: (engine: SyncEngine) => Promise<void>,
	): Promise<boolean> {
		// Errors before the operation starts (busy, not configured) throw;
		// errors during it are shown here and return false.
		if (this.syncInFlight) throw new Error("A sync is running. Try again when it finishes.");
		const engine = this.requireEngine();
		this.settings.pendingEncryptionOp = op;
		await this.saveSettings();

		const label = op.kind === "enable" ? "Encrypting" : op.kind === "change" ? "Re-encrypting" : "Decrypting";
		this.syncInFlight = true;
		this.updateStatusBar("syncing", `${label} ${op.folder}…`);
		this.updateRibbon("syncing");
		engine.onProgress = (msg) => this.updateStatusBar("syncing", `${label}: ${msg}`);
		try {
			await run(engine);
			delete this.settings.pendingEncryptionOp;
			await this.saveSettings();
			new Notice(`${label} ${op.folder}: done`);
		} catch (e) {
			// pendingEncryptionOp stays set; the next launch resumes it
			new Notice(`${label} ${op.folder} stopped: ${e instanceof Error ? e.message : String(e)}. It resumes next time Obsidian starts.`, 15_000);
			return false;
		} finally {
			this.updateStatusBar("idle");
			this.updateRibbon("idle");
			this.syncFinished();
		}
		this.runSync();
		return true;
	}

	async resumeEncryptionOp(): Promise<void> {
		const op = this.settings.pendingEncryptionOp;
		if (!op) return;
		if (op.kind === "at-rest-convert" || op.kind === "at-rest-plain" || op.kind === "at-rest-change") {
			new Notice(`An encrypted-at-rest change for ${op.folder} didn't finish. Open Cloud Drive Sync settings and press Resume.`, 15_000);
			return;
		}
		const transitOp = { kind: op.kind, folder: op.folder };
		const pw = this.secrets.get(op.folder);
		if (!pw) {
			new Notice(`Can't resume the encryption change for ${op.folder}: no password stored on this device`, 15_000);
			return;
		}
		new Notice(`Resuming the encryption change for ${op.folder}…`);
		try {
			if (op.kind === "enable") {
				await this.runEncryptionOp(transitOp, (e) => e.enableEncryption(op.folder, pw));
			} else if (op.kind === "change") {
				const old = this.secrets.getOld(op.folder);
				if (!old) {
					new Notice(`Can't resume the password change for ${op.folder}: the old password is missing`, 15_000);
					return;
				}
				if (await this.runEncryptionOp(transitOp, (e) => e.changeEncryptionPassword(op.folder, old, pw))) {
					this.secrets.clearOld(op.folder);
				}
			} else if (await this.runEncryptionOp(transitOp, (e) => e.removeEncryption(op.folder, pw))) {
				this.settings.encryptedFolders = (this.settings.encryptedFolders ?? []).filter((f) => f !== op.folder);
				this.secrets.clear(op.folder);
				await this.saveSettings();
			}
		} catch (e) {
			new Notice(`Can't resume the encryption change for ${op.folder}: ${e instanceof Error ? e.message : String(e)}`, 15_000);
		}
	}

	private updateRibbon(state: "idle" | "syncing" | "error", errorLabel?: string): void {
		if (this.mobileActionEl) {
			if (state === "syncing") {
				setIcon(this.mobileActionEl, "refresh-cw");
				this.mobileActionEl.classList.add("cloud-sync-float-syncing");
			} else {
				setIcon(this.mobileActionEl, state === "error" ? "cloud-off" : "cloud");
				this.mobileActionEl.classList.remove("cloud-sync-float-syncing");
			}
		}
		if (!this.ribbonEl) return;
		const last = this.settings.syncState.lastSyncTime;
		switch (state) {
			case "idle":
				setIcon(this.ribbonEl, "cloud");
				this.ribbonEl.classList.remove("cloud-sync-ribbon-syncing");
				this.ribbonEl.setAttribute(
					"aria-label",
					last ? `Cloud Sync · ${relativeTime(last)}` : "Cloud Sync"
				);
				break;
			case "syncing":
				setIcon(this.ribbonEl, "refresh-cw");
				this.ribbonEl.classList.add("cloud-sync-ribbon-syncing");
				this.ribbonEl.setAttribute("aria-label", "Cloud Sync · syncing…");
				break;
			case "error":
				setIcon(this.ribbonEl, "cloud-off");
				this.ribbonEl.classList.remove("cloud-sync-ribbon-syncing");
				this.ribbonEl.setAttribute("aria-label", errorLabel ?? "Cloud Sync · error");
				break;
		}
	}

	private updateStatusBar(state: "idle" | "syncing" | "error", stageMsg?: string): void {
		if (!this.statusBarEl) return;
		this.statusBarEl.empty();

		const iconSpan = this.statusBarEl.createSpan({ cls: "cloud-sync-icon" });
		const textSpan = this.statusBarEl.createSpan();

		switch (state) {
			case "idle": {
				this.currentStage = "idle";
				setIcon(iconSpan, "cloud");
				const last = this.settings.syncState.lastSyncTime;
				const locked = this.lockedFolders.length;
				textSpan.setText(
					(last ? `Synced ${relativeTime(last)}` : "Cloud Sync") + (locked ? ` · ${locked} locked` : "")
				);
				this.statusBarEl.setAttribute(
					"aria-label",
					locked ? this.lockedFolders.map((l) => l.reason).join("\n") : "Click to sync"
				);
				this.statusBarEl.classList.remove("cloud-sync-syncing", "cloud-sync-error");
				break;
			}
			case "syncing":
				setIcon(iconSpan, "refresh-cw");
				textSpan.setText(stageMsg ?? "Syncing...");
				this.statusBarEl.classList.add("cloud-sync-syncing");
				this.statusBarEl.classList.remove("cloud-sync-error");
				break;
			case "error":
				setIcon(iconSpan, "cloud-off");
				textSpan.setText(stageMsg ?? "Sync error");
				this.statusBarEl.classList.remove("cloud-sync-syncing");
				this.statusBarEl.classList.add("cloud-sync-error");
				break;
		}
	}
}
