const RX_PRESET_TAIL = '(?:^|\\D)\\d{4}(?:_OK_[0-9]{8}_[a-z0-9]{6,}|_OK_[0-9]{8}|_[a-z0-9]{6,})?$';
const RX_PRESET_HEAD = '^\\d{4}(?!\\d)';

class BatchFileSenderPlugin {
    constructor(api) {
        this.api = api;
        this.pluginId = 'batch-file-sender';

        this.headerBtn = null;
        this.headerInterval = null;
        this.openingPanel = false;

        this.overlay = null;
        this.refs = {};
        this.activeTab = 'send';

        // 发送状态
        this.users = [];
        this.contactSet = new Set();
        this.contactAny = false;
        this.globalPaused = false;
        this.fileSeq = 0;

        // 接收状态
        this.receiveUsers = [];
        this.receiveScanned = new Map();
        this.receiveContacts = [];
        this.downloadedIds = new Set();
        this.downloadedLoaded = false;
        this.downloadedTimer = null;
        this.receiveGlobalPaused = false;
        this.receiveActiveUsers = 0;
        this.receiveMaxConcurrency = 2;
        this.receiveScanning = false;
        this.receiveScanToken = 0;
        this.receiveSeq = 0;

        // 扫描/自动任务
        this.scanOptions = { days: 1, minBytes: 0, maxBytes: 0, skipDownloaded: true };
        this.autoScanEnabled = false;
        this.autoScanTimer = null;
        this.autoScanRunning = false;
        this.autoIntervalMin = 5;
        this.autoContacts = [];
        this.autoSettingsLoaded = false;
        this.pendingAutoRestore = null;
        this.newFileCount = 0;

        // 过滤下载
        this.rxFilter = this.emptyFilter();
        this.filterStats = { total: 0, shown: 0, filtered: 0 };
        this.filterSettingsLoaded = false;

        // 已收通知
        this.notifyReceived = true;
        this.notifiedIds = new Set();
        this.pendingNotices = [];

        // 保存位置 / ZIP
        this.dirHandle = null;
        this.zipHandle = null;
        this.useZipMode = false;
        this.saveMode = 'dir';
        this.saveModeLoaded = false;
        this.pickingDir = false;
        this.zipFiles = [];
        this.zipPathSet = new Set();
        this.zipTotalBytes = 0;
        this.zipFlushPromise = null;
        this.MAX_ZIP_BYTES = 200 * 1024 * 1024;
    }

    async onActivate() {
        this.startHeaderSync();
    }

    async onDeactivate() {
        this.pauseAll();
        this.pauseReceiveAll();
        this.stopAutoScanTimer();
        this.autoScanEnabled = false;
        this.receiveScanToken += 1;
        this.receiveScanning = false;
        this.closePanel();
        this.removeHeaderButton();

        this.dirHandle = null;
        this.zipHandle = null;
        this.useZipMode = false;
        this.zipFiles = [];
        this.zipPathSet.clear();
        this.zipTotalBytes = 0;
        this.pendingNotices = [];

        if (this.headerInterval) {
            clearInterval(this.headerInterval);
            this.headerInterval = null;
        }
        if (this.downloadedTimer) {
            clearTimeout(this.downloadedTimer);
            this.downloadedTimer = null;
            this.flushDownloaded();
        }
    }

    // ---------------- 顶部入口 ----------------

    startHeaderSync() {
        this.syncHeaderButton();
        if (this.headerInterval) clearInterval(this.headerInterval);
        this.headerInterval = setInterval(() => this.syncHeaderButton(), 1000);
    }

    syncHeaderButton() {
        const downloadBtn = document.querySelector('#header-toolbar-btn-download');
        if (!downloadBtn) {
            if (this.headerBtn) this.removeHeaderButton();
            return;
        }

        let btn = this.headerBtn;
        if (!btn || !document.body.contains(btn)) {
            btn = document.getElementById('header-toolbar-btn-bulk');
            if (!btn) {
                btn = document.createElement('button');
                btn.id = 'header-toolbar-btn-bulk';
                btn.className = 'header-toolbar-btn hidden';
                btn.title = '一键收发文件';
                btn.innerHTML = '<i class="bi bi-arrow-down-up"></i>';
                btn.addEventListener('click', () => {
                    if (this.overlay) this.closePanel();
                    else this.openPanel();
                });
                downloadBtn.insertAdjacentElement('beforebegin', btn);
            }
            this.headerBtn = btn;
        }

        const logged = this.isLoggedIn();
        btn.classList.toggle('hidden', !logged);
        if (!logged) {
            if (this.autoScanEnabled) {
                this.autoScanEnabled = false;
                this.stopAutoScanTimer();
                if (this.refs.rxAuto) this.refs.rxAuto.checked = false;
            }
        }
        this.updateHeaderBadge();
    }

    removeHeaderButton() {
        if (this.headerBtn) {
            this.headerBtn.remove();
            this.headerBtn = null;
        }
        const existed = document.getElementById('header-toolbar-btn-bulk');
        if (existed) existed.remove();
    }

    isLoggedIn() {
        if (typeof window !== 'undefined' && window.logged_user) return true;
        if (typeof logged_user !== 'undefined' && logged_user) return true;
        return false;
    }

    // ---------------- 面板 ----------------

    async openPanel() {
        if (this.overlay) {
            this.switchTab(this.activeTab || 'send');
            return;
        }
        if (this.openingPanel) return;
        if (!this.isLoggedIn()) {
            this.api.ui.showToast('请先登录后再使用一键收发文件', 'error');
            return;
        }
        this.openingPanel = true;

        try {
            await this.loadContacts();
        } catch (error) {
            this.openingPanel = false;
            this.api.ui.showToast(`读取联系人失败：${error.message || error}`, 'error');
            return;
        }

        await this.loadDownloadedHistory();
        await this.initSaveMode();
        await this.loadAutoSettings();
        await this.loadFilterSettings();
        this.newFileCount = 0;
        this.openingPanel = false;

        this.overlay = document.createElement('div');
        this.overlay.className = 'bfs-overlay';
        this.overlay.innerHTML = this.getPanelHtml();
        document.body.appendChild(this.overlay);

        this.refs.panel = this.overlay.querySelector('.bfs-panel');
        this.refs.folderInput = this.overlay.querySelector('#bfs-folder-input');
        this.refs.rows = this.overlay.querySelector('#bfs-rows');
        this.refs.rowsList = this.overlay.querySelector('#bfs-rows-list');
        this.refs.empty = this.overlay.querySelector('#bfs-empty');
        this.refs.contactMode = this.overlay.querySelector('#bfs-contact-mode');

        this.refs.rxScan = this.overlay.querySelector('#bfs-rx-scan');
        this.refs.rxDepth = this.overlay.querySelector('#bfs-rx-depth');
        this.refs.rxMinMb = this.overlay.querySelector('#bfs-rx-min-mb');
        this.refs.rxMaxMb = this.overlay.querySelector('#bfs-rx-max-mb');
        this.refs.rxSkip = this.overlay.querySelector('#bfs-rx-skip');
        this.refs.rxAuto = this.overlay.querySelector('#bfs-rx-auto');
        this.refs.rxAutoInterval = this.overlay.querySelector('#bfs-rx-auto-interval');
        this.refs.rxSaveMode = this.overlay.querySelector('#bfs-rx-save-mode');
        this.refs.rxPickDir = this.overlay.querySelector('#bfs-rx-pick-dir');
        this.refs.rxSaveState = this.overlay.querySelector('#bfs-rx-save-state');
        this.refs.rxUsers = this.overlay.querySelector('#bfs-rx-users');
        this.refs.rxUserSearch = this.overlay.querySelector('#bfs-rx-user-search');
        this.refs.rxUsersCount = this.overlay.querySelector('#bfs-rx-users-count');
        this.refs.rxRows = this.overlay.querySelector('#bfs-rx-rows');
        this.refs.rxList = this.overlay.querySelector('#bfs-rx-list');
        this.refs.rxEmpty = this.overlay.querySelector('#bfs-rx-empty');
        this.refs.rxScope = this.overlay.querySelector('#bfs-rx-scope');
        this.refs.rxRestoreAuto = this.overlay.querySelector('#bfs-rx-restore-auto');
        this.refs.rxNotify = this.overlay.querySelector('#bfs-rx-notify');
        this.refs.filterMode = this.overlay.querySelector('#bfs-rx-filter-mode');
        this.refs.filterName = this.overlay.querySelector('#bfs-rx-filter-name');
        this.refs.filterExcludeName = this.overlay.querySelector('#bfs-rx-filter-exclude-name');
        this.refs.filterExt = this.overlay.querySelector('#bfs-rx-filter-ext');
        this.refs.filterExcludeExt = this.overlay.querySelector('#bfs-rx-filter-exclude-ext');
        this.refs.filterRegex = this.overlay.querySelector('#bfs-rx-filter-regex');
        this.refs.filterCount = this.overlay.querySelector('#bfs-rx-filter-count');
        this.refs.filterGrid = this.overlay.querySelector('.bfs-filter-grid');
        this.refs.filterBox = this.overlay.querySelector('.bfs-filter-block');
        this.refs.rxClearHistory = this.overlay.querySelector('#bfs-rx-clear-history');
        this.refs.historyCount = this.overlay.querySelector('#bfs-rx-history-count');

        this.bindPanelEvents();
        this.renderReceiveContacts();
        if (this.refs.rxAuto) this.refs.rxAuto.checked = this.autoScanEnabled;
        if (this.refs.rxAutoInterval) this.refs.rxAutoInterval.value = String(this.autoIntervalMin || 5);
        this.applyFilterToUi();
        this.updateSaveUi();
        if (this.pendingAutoRestore) {
            if (this.refs.rxRestoreAuto) this.refs.rxRestoreAuto.classList.remove('hidden');
            this.api.ui.showToast('检测到上次的自动任务，点击“恢复自动任务”重新授权保存目录', 'info');
        }
        this.switchTab(this.activeTab || 'send');
        this.render();
    }

    closePanel() {
        if (!this.overlay) return;
        this.overlay.remove();
        this.overlay = null;
        this.refs = {};
        this.updateHeaderBadge();
    }

    switchTab(tab) {
        this.activeTab = tab === 'receive' ? 'receive' : 'send';
        if (!this.overlay) return;
        this.overlay.querySelectorAll('.bfs-tab').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.tab === this.activeTab);
        });
        this.overlay.querySelectorAll('.bfs-pane').forEach((pane) => {
            pane.classList.toggle('active', pane.dataset.pane === this.activeTab);
        });
        this.overlay.querySelectorAll('.bfs-toolbar').forEach((bar) => {
            bar.classList.toggle('active', bar.dataset.toolbar === this.activeTab);
        });
    }

    bindPanelEvents() {
        this.overlay.addEventListener('click', (e) => {
            if (e.target === this.overlay) this.closePanel();
        });

        this.overlay.querySelector('#bfs-close-btn').addEventListener('click', () => this.closePanel());
        if (this.refs.rxRestoreAuto) {
            this.refs.rxRestoreAuto.addEventListener('click', () => this.restoreAutoScan());
        }

        this.overlay.querySelectorAll('.bfs-tab').forEach((btn) => {
            btn.addEventListener('click', () => this.switchTab(btn.dataset.tab));
        });

        // ---- 发送 ----
        this.overlay.querySelector('#bfs-import-btn').addEventListener('click', () => {
            this.refs.folderInput.value = '';
            this.refs.folderInput.click();
        });

        this.overlay.querySelector('#bfs-clear-btn').addEventListener('click', () => {
            if (!this.users.length) return;
            if (!window.confirm('确定清空所有识别结果吗？')) return;
            this.pauseAll();
            this.users = [];
            this.renderSend();
        });

        this.overlay.querySelector('#bfs-send-all-btn').addEventListener('click', () => this.startAll());
        this.overlay.querySelector('#bfs-pause-all-btn').addEventListener('click', () => this.pauseAll());
        this.overlay.querySelector('#bfs-resume-all-btn').addEventListener('click', () => this.resumeAll());

        this.refs.folderInput.addEventListener('change', async (e) => {
            const files = Array.from(e.target.files || []);
            await this.ingestFiles(files, false);
        });

        ['dragenter', 'dragover', 'dragleave', 'drop'].forEach((evt) => {
            this.refs.panel.addEventListener(evt, (e) => {
                e.preventDefault();
                e.stopPropagation();
            });
        });

        this.refs.panel.addEventListener('dragenter', () => this.refs.panel.classList.add('drag-over'));
        this.refs.panel.addEventListener('dragover', () => this.refs.panel.classList.add('drag-over'));
        this.refs.panel.addEventListener('dragleave', (e) => {
            if (!this.refs.panel.contains(e.relatedTarget)) this.refs.panel.classList.remove('drag-over');
        });
        this.refs.panel.addEventListener('drop', async (e) => {
            this.refs.panel.classList.remove('drag-over');
            const dropped = await this.extractDroppedFiles(e.dataTransfer);
            await this.ingestFiles(dropped, false);
        });

        this.refs.rows.addEventListener('click', (e) => {
            const removeFile = e.target.closest('[data-action="remove-file"]');
            if (removeFile) {
                const fileId = removeFile.dataset.fileId;
                const user = this.findUserByFileId(fileId);
                if (!user) return;
                const file = user.files.find((f) => f.id === fileId);
                if (!file) return;
                if (file.status === 'uploading') {
                    this.api.ui.showToast('该文件正在上传，请先暂停', 'warning');
                    return;
                }
                if (!window.confirm(`确定移除文件「${file.name}」吗？`)) return;
                user.files = user.files.filter((f) => f.id !== fileId);
                if (!user.files.length) user.state = 'idle';
                this.renderSend();
                return;
            }

            const removeUser = e.target.closest('[data-action="remove-user"]');
            if (removeUser) {
                const username = removeUser.dataset.username;
                const user = this.users.find((item) => item.username === username);
                if (!user) return;
                if (user.state === 'uploading') {
                    this.api.ui.showToast('该联系人正在上传，请先暂停', 'warning');
                    return;
                }
                if (!window.confirm(`确定移除联系人「${username}」吗？`)) return;
                this.users = this.users.filter((item) => item.username !== username);
                this.renderSend();
                return;
            }

            const actionBtn = e.target.closest('[data-action="toggle-user"]');
            if (!actionBtn) return;
            const username = actionBtn.dataset.username;
            const user = this.users.find((item) => item.username === username);
            if (!user || !user.canSend) return;
            if (user.state === 'uploading') this.pauseUser(user);
            else this.resumeUser(user);
        });

        // ---- 接收 ----
        this.refs.rxScan.addEventListener('click', () => {
            if (this.receiveScanning) this.cancelScan();
            else this.scanReceive();
        });
        this.overlay.querySelector('#bfs-rx-download-all').addEventListener('click', () => this.startReceiveAll());
        this.overlay.querySelector('#bfs-rx-pause-all').addEventListener('click', () => this.pauseReceiveAll());
        this.overlay.querySelector('#bfs-rx-resume-all').addEventListener('click', () => this.resumeReceiveAll());
        this.overlay.querySelector('#bfs-rx-clear').addEventListener('click', () => this.clearReceive());
        this.overlay.querySelector('#bfs-rx-users-all').addEventListener('click', () => this.setAllReceiveContacts(true));
        this.overlay.querySelector('#bfs-rx-users-none').addEventListener('click', () => this.setAllReceiveContacts(false));
        this.overlay.querySelector('#bfs-rx-clear-history').addEventListener('click', () => this.clearDownloadedHistory());
        this.refs.rxSkip.addEventListener('change', () => {
            this.readScanOptions();
            const skip = this.scanOptions.skipDownloaded;
            for (const user of this.receiveUsers) {
                for (const file of user.files) {
                    if (file.status === 'done') continue;
                    if (file.alreadyDownloaded) file.selected = !skip;
                }
            }
            this.renderReceive();
            this.saveFilterSettings();
        });
        this.refs.rxUsers.addEventListener('change', () => {
            this.savedContacts = new Set(this.getSelectedReceiveContacts());
            this.updateReceiveContactsCount();
            this.saveFilterSettings();
        });
        if (this.refs.rxUserSearch) {
            this.refs.rxUserSearch.addEventListener('input', () => this.applyContactSearch());
        }
        if (this.refs.rxDepth) {
            this.refs.rxDepth.addEventListener('change', () => {
                this.readScanOptions();
                this.saveFilterSettings();
            });
        }
        [
            this.refs.filterMode, this.refs.filterName, this.refs.filterExcludeName,
            this.refs.filterExt, this.refs.filterExcludeExt,
            this.refs.rxMinMb, this.refs.rxMaxMb, this.refs.filterRegex
        ].forEach((input) => {
            if (!input) return;
            input.addEventListener('change', () => {
                this.readFilters();
                this.saveFilterSettings();
                this.updateFilterCount();
            });
            if (input.tagName === 'INPUT' && input.type === 'text') {
                input.addEventListener('input', () => {
                    this.readFilters();
                    this.updateFilterCount();
                });
            }
        });
        if (this.refs.rxNotify) {
            this.refs.rxNotify.addEventListener('change', () => {
                this.notifyReceived = !!this.refs.rxNotify.checked;
                this.saveFilterSettings();
            });
        }
        if (this.refs.filterGrid) {
            const filterBox = this.refs.filterGrid.closest('.bfs-filter-block');
            if (filterBox) filterBox.addEventListener('click', (e) => {
                const chip = e.target.closest('.bfs-chip');
                if (!chip) return;
                const ext = chip.dataset.filterExt;
                if (ext) {
                    const current = this.parsePatterns(this.refs.filterExt.value);
                    const tokens = this.parsePatterns(ext);
                    const allIn = tokens.every((t) => current.includes(t));
                    const next = allIn
                        ? current.filter((t) => !tokens.includes(t))
                        : Array.from(new Set([...current, ...tokens]));
                    this.refs.filterExt.value = next.join(',');
                } else if (chip.dataset.filterRegex === 'tail') {
                    this.refs.filterRegex.value = this.refs.filterRegex.value.trim() === RX_PRESET_TAIL ? '' : RX_PRESET_TAIL;
                } else if (chip.dataset.filterRegex === 'head') {
                    this.refs.filterRegex.value = this.refs.filterRegex.value.trim() === RX_PRESET_HEAD ? '' : RX_PRESET_HEAD;
                } else {
                    return;
                }
                this.readFilters();
                this.saveFilterSettings();
                this.updateFilterCount();
            });
            const applyBtn = this.overlay.querySelector('#bfs-rx-filter-apply');
            if (applyBtn) applyBtn.addEventListener('click', () => this.applyFilters());
            const resetBtn = this.overlay.querySelector('#bfs-rx-filter-reset');
            if (resetBtn) resetBtn.addEventListener('click', () => this.resetFilters());
        }
        if (this.refs.rxAuto) {
            this.refs.rxAuto.addEventListener('change', () => this.toggleAutoScan(this.refs.rxAuto.checked));
        }
        if (this.refs.rxAutoInterval) {
            this.refs.rxAutoInterval.addEventListener('change', () => {
                if (this.autoScanEnabled) this.startAutoScanTimer();
                this.saveFilterSettings();
            });
        }
        if (this.refs.rxSaveMode) {
            this.refs.rxSaveMode.addEventListener('change', () => this.setSaveMode(this.refs.rxSaveMode.value));
        }
        if (this.refs.rxPickDir) {
            this.refs.rxPickDir.addEventListener('click', () => {
                if (!this.dirSupported()) {
                    this.api.ui.showToast('当前环境不支持目录直写（需 Chrome/Edge + HTTPS 或 localhost）', 'warning');
                    return;
                }
                this.pickDirectoryHandle();
            });
        }

        this.refs.rxRows.addEventListener('change', (e) => {
            const cb = e.target.closest('[data-action="toggle-file"]');
            if (!cb) return;
            const file = this.findReceiveFileById(cb.dataset.fileId);
            if (!file) return;
            if (file.status === 'downloading') {
                cb.checked = true;
                this.api.ui.showToast('该文件正在下载，不能取消勾选', 'warning');
                return;
            }
            file.selected = cb.checked;
            if (cb.checked && (file.status === 'done' || file.status === 'error')) {
                file.status = 'pending';
                file.loaded = 0;
                file.progress = 0;
                file.lastError = '';
                file.retryCount = 0;
            }
            this.renderReceive();
        });

        this.refs.rxRows.addEventListener('click', (e) => {
            const selectUser = e.target.closest('[data-action="select-user-files"]');
            if (selectUser) {
                const user = this.receiveUsers.find((item) => item.username === selectUser.dataset.username);
                if (!user) return;
                user.files.forEach((file) => {
                    if (file.status === 'downloading') return;
                    if (!file.selected && (file.status === 'done' || file.status === 'error')) {
                        file.status = 'pending';
                        file.loaded = 0;
                        file.progress = 0;
                        file.lastError = '';
                        file.retryCount = 0;
                    }
                    file.selected = true;
                });
                this.renderReceive();
                return;
            }

            const clearUser = e.target.closest('[data-action="clear-user-files"]');
            if (clearUser) {
                const user = this.receiveUsers.find((item) => item.username === clearUser.dataset.username);
                if (!user) return;
                user.files.forEach((file) => {
                    if (file.status !== 'downloading') file.selected = false;
                });
                this.renderReceive();
                return;
            }

            const removeFile = e.target.closest('[data-action="remove-rx-file"]');
            if (removeFile) {
                const fileId = removeFile.dataset.fileId;
                const user = this.findReceiveUserByFileId(fileId);
                if (!user) return;
                const file = user.files.find((f) => f.id === fileId);
                if (!file) return;
                if (file.status === 'downloading') {
                    this.api.ui.showToast('该文件正在下载，请先暂停', 'warning');
                    return;
                }
                if (!window.confirm(`确定移除文件「${file.name}」吗？`)) return;
                this.receiveScanned.delete(Number(file.message_id));
                user.files = user.files.filter((f) => f.id !== fileId);
                this.renderReceive();
                return;
            }

            const retryFile = e.target.closest('[data-action="retry-rx-file"]');
            if (retryFile) {
                this.retryReceiveFile(retryFile.dataset.fileId);
                return;
            }

            const toggleUser = e.target.closest('[data-action="toggle-rx-user"]');
            if (!toggleUser) return;
            const user = this.receiveUsers.find((item) => item.username === toggleUser.dataset.username);
            if (!user) return;
            if (user.state === 'downloading') this.pauseReceiveUser(user);
            else this.resumeReceiveUser(user);
        });
    }

    getPanelHtml() {
        return `
            <section class="bfs-panel">
                <div class="bfs-panel-drop-mask">释放后开始识别</div>

                <footer class="bfs-foot">
                    <span id="bfs-contact-mode">正在读取联系人权限...</span>
                    <span class="bfs-foot-right">
                        <span class="bfs-foot-hint">关闭面板后任务继续，顶部按钮显示进度</span>
                        <button class="bfs-btn bfs-close" id="bfs-close-btn">关闭</button>
                    </span>
                </footer>

                <div class="bfs-pane active" data-pane="send">
                    <div class="bfs-summary">
                        <div class="bfs-stat"><div class="bfs-stat-key">识别联系人</div><div class="bfs-stat-value" id="bfs-stat-users">0</div></div>
                        <div class="bfs-stat"><div class="bfs-stat-key">可发送</div><div class="bfs-stat-value" id="bfs-stat-sendable">0</div></div>
                        <div class="bfs-stat"><div class="bfs-stat-key">不可发送</div><div class="bfs-stat-value" id="bfs-stat-blocked">0</div></div>
                        <div class="bfs-stat"><div class="bfs-stat-key">总文件数</div><div class="bfs-stat-value" id="bfs-stat-files">0</div></div>
                        <div class="bfs-stat"><div class="bfs-stat-key">已完成文件</div><div class="bfs-stat-value" id="bfs-stat-done">0</div></div>
                        <div class="bfs-stat"><div class="bfs-stat-key">发送中联系人</div><div class="bfs-stat-value" id="bfs-stat-active">0</div></div>
                    </div>

                    <div class="bfs-table-head bfs-tx-head">
                        <div>文件名</div>
                        <div>大小</div>
                        <div>状态</div>
                        <div>进度</div>
                        <div></div>
                    </div>

                    <div class="bfs-rows" id="bfs-rows">
                        <div class="bfs-rows-list" id="bfs-rows-list"></div>
                        <div class="bfs-empty-state" id="bfs-empty">
                            <div class="bfs-empty-title">将总文件夹拖拽到此面板</div>
                            <div class="bfs-empty-desc">自动识别其下“用户名子文件夹”，每个子文件夹对应一个联系人；也会校验当前账号能否向该用户发送。</div>
                        </div>
                    </div>
                </div>

                <div class="bfs-pane" data-pane="receive">
                    <div class="bfs-rx-main">
                        <aside class="bfs-rx-side" id="bfs-rx-scope">
                            <div class="bfs-scanbar">
                                <div class="bfs-scanbar-main">
                                    <div class="bfs-users-block">
                                        <div class="bfs-block-head">
                                            <span class="bfs-cell-label">选择联系人</span>
                                            <span id="bfs-rx-users-count" class="bfs-hint"></span>
                                            <span class="bfs-block-actions">
                                                <button class="bfs-btn" id="bfs-rx-users-all">全选</button>
                                                <button class="bfs-btn" id="bfs-rx-users-none">清空</button>
                                            </span>
                                        </div>
                                        <div class="bfs-users-search">
                                            <input id="bfs-rx-user-search" class="bfs-input" type="search" placeholder="搜索联系人" autocomplete="off">
                                        </div>
                                        <div class="bfs-rx-users" id="bfs-rx-users"></div>
                                    </div>

                                    <div class="bfs-filter-block">
                                        <div class="bfs-block-head">
                                            <span class="bfs-cell-label">过滤下载（可选）</span>
                                            <select id="bfs-rx-filter-mode" class="bfs-select bfs-filter-mode">
                                                <option value="download">命中即下载</option>
                                                <option value="skip">命中即跳过</option>
                                            </select>
                                            <span class="bfs-filter-actions">
                                                <button class="bfs-btn" id="bfs-rx-filter-apply">应用过滤</button>
                                                <button class="bfs-btn" id="bfs-rx-filter-reset">清空条件</button>
                                            </span>
                                        </div>
                                        <div class="bfs-filter-quick">
                                            <button class="bfs-chip" data-filter-ext="jpg,jpeg,png,gif,webp,bmp,heic">图片</button>
                                            <button class="bfs-chip" data-filter-ext="mp3,wav,m4a,aac,flac,ogg,mp4,mov,avi,mkv,webm">音视频</button>
                                            <button class="bfs-chip" data-filter-ext="zip,7z,rar,tar,gz">压缩包</button>
                                            <button class="bfs-chip" data-filter-ext="pdf,doc,docx,xls,xlsx,ppt,pptx,txt,md,csv">文档</button>
                                            <button class="bfs-chip" data-filter-regex="tail">末尾4位日期</button>
                                            <button class="bfs-chip" data-filter-regex="head">前面4位日期</button>
                                        </div>
                                        <div class="bfs-filter-grid">
                                            <label class="bfs-field">
                                                <span>命中名称</span>
                                                <input id="bfs-rx-filter-name" class="bfs-input" type="text" placeholder="报告,*.zip">
                                            </label>
                                            <label class="bfs-field">
                                                <span>例外名称</span>
                                                <input id="bfs-rx-filter-exclude-name" class="bfs-input" type="text" placeholder="临时,test">
                                            </label>
                                            <label class="bfs-field">
                                                <span>命中扩展名</span>
                                                <input id="bfs-rx-filter-ext" class="bfs-input" type="text" placeholder="jpg,png,zip">
                                            </label>
                                            <label class="bfs-field">
                                                <span>例外扩展名</span>
                                                <input id="bfs-rx-filter-exclude-ext" class="bfs-input" type="text" placeholder="bak,tmp">
                                            </label>
                                            <label class="bfs-field">
                                                <span>最小 (MB)</span>
                                                <input id="bfs-rx-min-mb" class="bfs-input" type="number" min="0" step="1" placeholder="不限">
                                            </label>
                                            <label class="bfs-field">
                                                <span>最大 (MB)</span>
                                                <input id="bfs-rx-max-mb" class="bfs-input" type="number" min="0" step="1" placeholder="不限">
                                            </label>
                                            <label class="bfs-field">
                                                <span>命中格式(正则)</span>
                                                <input id="bfs-rx-filter-regex" class="bfs-input" type="text" placeholder="留空不限；支持 {我}/{对方}">
                                            </label>
                                        </div>
                                        <div class="bfs-filter-count" id="bfs-rx-filter-count">未设置过滤条件，全部显示。</div>
                                    </div>
                                </div>

                                <div class="bfs-savebar">
                                    <div class="bfs-save-grid">
                                        <label class="bfs-inline" title="收下文件后给原消息加“我的账号”回应标签，不会额外发送消息"><input type="checkbox" id="bfs-rx-notify" checked> 自动标记已收</label>
                                        <label class="bfs-inline">扫描范围
                                            <input id="bfs-rx-depth" class="bfs-input bfs-input-xs" type="number" min="1" step="1" value="1"> 天内
                                        </label>
                                        <label class="bfs-inline"><input type="checkbox" id="bfs-rx-auto"> 自动扫描下载</label>
                                        <label class="bfs-inline">扫描间隔
                                            <input id="bfs-rx-auto-interval" class="bfs-input bfs-input-xs" type="number" min="1" step="1" value="5"> 分钟
                                        </label>
                                    </div>
                                    <div class="bfs-save-row">
                                        <label class="bfs-inline">保存模式：
                                            <select id="bfs-rx-save-mode" class="bfs-select">
                                                <option value="dir">目录直写</option>
                                                <option value="zip">ZIP 压缩包</option>
                                            </select>
                                        </label>
                                        <button class="bfs-btn" id="bfs-rx-pick-dir">选择目录</button>
                                        <span id="bfs-rx-save-state" class="bfs-hint bfs-dir-hint"></span>
                                        <button class="bfs-btn hidden" id="bfs-rx-restore-auto">恢复自动任务</button>
                                    </div>
                                </div>
                            </div>
                        </aside>

                        <section class="bfs-rx-results">
                            <div class="bfs-summary-head">
                                    <span class="bfs-summary-caption">扫描总览</span>
                                    <span class="bfs-historybar">
                                        <label class="bfs-history-toggle"><input type="checkbox" id="bfs-rx-skip" checked> 跳过已下载</label>
                                        <button class="bfs-btn" id="bfs-rx-clear-history">清除已下载</button>
                                        <span class="bfs-history-count" id="bfs-rx-history-count">0</span>
                                    </span>
                                </div>

                            <div class="bfs-summary">
                                <div class="bfs-stat"><div class="bfs-stat-key">联系人</div><div class="bfs-stat-value" id="bfs-rx-stat-users">0</div></div>
                                <div class="bfs-stat"><div class="bfs-stat-key">文件数</div><div class="bfs-stat-value" id="bfs-rx-stat-files">0</div></div>
                                <div class="bfs-stat"><div class="bfs-stat-key">已完成</div><div class="bfs-stat-value" id="bfs-rx-stat-done">0</div></div>
                                <div class="bfs-stat"><div class="bfs-stat-key">下载中</div><div class="bfs-stat-value" id="bfs-rx-stat-active">0</div></div>
                                <div class="bfs-stat"><div class="bfs-stat-key">失败</div><div class="bfs-stat-value" id="bfs-rx-stat-error">0</div></div>
                                <div class="bfs-stat"><div class="bfs-stat-key">总大小</div><div class="bfs-stat-value" id="bfs-rx-stat-size">0B</div></div>
                            </div>

                            <div class="bfs-table-head bfs-rx-head">
                                <div></div>
                                <div>文件名</div>
                                <div>大小</div>
                                <div>时间</div>
                                <div>进度</div>
                                <div>状态</div>
                                <div></div>
                            </div>

                            <div class="bfs-rows" id="bfs-rx-rows">
                                <div class="bfs-rows-list" id="bfs-rx-list"></div>
                                <div class="bfs-empty-state" id="bfs-rx-empty">
                                    <div class="bfs-empty-title">选择联系人后点“扫描文件”</div>
                                    <div class="bfs-empty-desc">只扫描联系人私聊中对方发给你的普通文件；按消息类型过滤，不含图片、语音和群聊文件。</div>
                                </div>
                            </div>
                        </section>
                    </div>
                </div>

                <header class="bfs-head">
                    <div class="bfs-tabs">
                        <button class="bfs-tab active" data-tab="send">发文件</button>
                        <button class="bfs-tab" data-tab="receive">收文件</button>
                    </div>
                    <div class="bfs-toolbar" data-toolbar="send">
                        <input id="bfs-folder-input" type="file" webkitdirectory directory hidden>
                        <button class="bfs-btn" id="bfs-import-btn">导入文件夹</button>
                        <button class="bfs-btn bfs-btn-primary" id="bfs-send-all-btn">全部发送</button>
                        <button class="bfs-btn bfs-btn-pause" id="bfs-pause-all-btn">全部暂停</button>
                        <button class="bfs-btn bfs-btn-resume" id="bfs-resume-all-btn">全部继续</button>
                        <span class="bfs-split"></span>
                        <button class="bfs-btn bfs-btn-danger" id="bfs-clear-btn">清空</button>
                    </div>
                    <div class="bfs-toolbar" data-toolbar="receive">
                        <button class="bfs-btn bfs-btn-primary" id="bfs-rx-scan">扫描文件</button>
                        <button class="bfs-btn bfs-btn-primary" id="bfs-rx-download-all">全部下载</button>
                        <button class="bfs-btn bfs-btn-pause" id="bfs-rx-pause-all">全部暂停</button>
                        <button class="bfs-btn bfs-btn-resume" id="bfs-rx-resume-all">全部继续</button>
                        <span class="bfs-split"></span>
                        <button class="bfs-btn bfs-btn-danger" id="bfs-rx-clear">清空</button>
                    </div>
                </header>
            </section>
        `;
    }

    // ---------------- 联系人 ----------------

    async loadContacts() {
        const base = typeof top_level_path !== 'undefined' ? top_level_path : '';

        // 与后端“可发送”判定保持一致：聊天联系人接口包含
        // 我的直接联系人、通信组成员、能联系我的用户，以及 contact_any 的范围规则。
        const chatContacts = await this.api.http.get(`${base}/chat/api/contacts`);
        const list = Array.isArray(chatContacts) ? chatContacts : [];
        const userType = this.getReceiverTypeUser();
        const myUid = this.getMyUid();

        const uids = list
            .filter((item) => item && Number(item.type) === userType)
            .map((item) => item && item.uid)
            .filter(Boolean)
            .map(String)
            .filter((uid) => uid !== myUid);

        this.contactSet = new Set(uids);
        this.receiveContacts = Array.from(new Set(uids)).sort((a, b) => a.localeCompare(b));

        try {
            const anyResult = await this.api.http.get(`${base}/me/api/contacts?type=any`);
            this.contactAny = !!(anyResult && anyResult.contact_any);
        } catch (e) {
            this.contactAny = false;
        }
    }

    getMyUid() {
        const user = (typeof window !== 'undefined' && window.logged_user)
            ? window.logged_user
            : (typeof logged_user !== 'undefined' ? logged_user : null);
        return user && user.uid ? String(user.uid) : '';
    }

    applyPermission(user) {
        const valid = !!user.username && this.contactSet.has(user.username);
        user.canSend = valid;
        user.reason = valid ? '' : '不可联系（需对方添加你为好友或加入通信组）';
    }

    renderReceiveContacts() {
        if (!this.refs.rxUsers) return;
        const list = this.receiveContacts || [];
        const saved = this.savedContacts;
        const isChecked = (uid) => (saved ? saved.has(String(uid)) : true);
        this.refs.rxUsers.innerHTML = list.length
            ? list.map((uid) => `
                <label class="bfs-rx-user">
                    <input type="checkbox" class="bfs-rx-user-check" value="${this.escapeHtml(uid)}" ${isChecked(uid) ? 'checked' : ''}>
                    <span>${this.escapeHtml(uid)}</span>
                </label>
            `).join('')
            : '<div class="bfs-empty" style="grid-column:1/-1;padding:12px;">没有可联系用户</div>';
        this.applyContactSearch();
        this.updateReceiveContactsCount();
    }

    applyContactSearch() {
        if (!this.refs.rxUsers) return;
        const keyword = String(this.refs.rxUserSearch?.value || '').trim().toLowerCase();
        this.refs.rxUsers.querySelectorAll('.bfs-rx-user').forEach((label) => {
            const input = label.querySelector('.bfs-rx-user-check');
            const uid = input ? String(input.value).toLowerCase() : '';
            const matched = !keyword || uid.includes(keyword);
            label.classList.toggle('hidden', !matched);
        });
    }

    updateReceiveContactsCount() {
        if (!this.refs.rxUsers || !this.refs.rxUsersCount) return;
        const total = this.refs.rxUsers.querySelectorAll('.bfs-rx-user-check').length;
        const checked = this.refs.rxUsers.querySelectorAll('.bfs-rx-user-check:checked').length;
        this.refs.rxUsersCount.textContent = `已选 ${checked}/${total} 个联系人`;
    }


    setAllReceiveContacts(checked) {
        if (!this.refs.rxUsers) return;
        this.refs.rxUsers.querySelectorAll('.bfs-rx-user').forEach((label) => {
            const cb = label.querySelector('.bfs-rx-user-check');
            if (!cb) return;
            // 搜索时只对当前可见的联系人生效
            if (label.classList.contains('hidden')) return;
            cb.checked = checked;
        });
        this.savedContacts = new Set(this.getSelectedReceiveContacts());
        this.updateReceiveContactsCount();
        this.saveFilterSettings();
    }

    getSelectedReceiveContacts() {
        if (!this.refs.rxUsers) return [];
        return Array.from(this.refs.rxUsers.querySelectorAll('.bfs-rx-user-check:checked'))
            .map((cb) => cb.value)
            .filter(Boolean);
    }

    // ---------------- 发送逻辑 ----------------

    async ingestFiles(inputFiles, replaceAll = false) {
        if (!inputFiles || !inputFiles.length) {
            this.api.ui.showToast('未检测到可识别的文件', 'warning');
            return;
        }

        const grouped = new Map();
        for (const item of inputFiles) {
            const file = item instanceof File ? item : item.file;
            if (!file) continue;
            const relPath = item.relativePath || item._relativePath || file.webkitRelativePath || file.relativePath || file.name;
            const parsed = this.parseRelativePath(relPath);
            if (!parsed) continue;

            if (!grouped.has(parsed.username)) grouped.set(parsed.username, []);
            grouped.get(parsed.username).push({
                id: `f-${Date.now()}-${this.fileSeq++}`,
                name: parsed.displayName,
                size: file.size,
                progress: 0,
                status: 'pending',
                file
            });
        }

        if (!grouped.size) {
            this.api.ui.showToast('未识别到“总目录/用户名/文件”结构', 'warning');
            return;
        }

        const users = Array.from(grouped.entries()).map(([username, files]) => {
            const user = {
                username,
                files,
                canSend: false,
                reason: '',
                state: 'idle',
                paused: false,
                started: false,
                processing: false,
                xhr: null,
                pauseRequested: false,
                lastError: ''
            };
            this.applyPermission(user);
            return user;
        }).sort((a, b) => a.username.localeCompare(b.username));

        if (replaceAll) {
            this.pauseAll();
            this.users = users;
            this.globalPaused = false;
            this.renderSend();
            this.api.ui.showToast(`识别完成：${users.length} 个联系人，${inputFiles.length} 个文件`, 'success');
            return;
        }

        const existingByUser = new Map(this.users.map((u) => [u.username, u]));
        let appendedUsers = 0;
        let appendedFiles = 0;
        let skippedFiles = 0;

        for (const incomingUser of users) {
            const existed = existingByUser.get(incomingUser.username);
            if (!existed) {
                this.users.push(incomingUser);
                appendedUsers += 1;
                appendedFiles += incomingUser.files.length;
                continue;
            }

            const existsSignatures = new Set(existed.files.map((f) => `${f.name}__${f.size}`));
            for (const file of incomingUser.files) {
                const signature = `${file.name}__${file.size}`;
                if (existsSignatures.has(signature)) {
                    skippedFiles += 1;
                    continue;
                }
                existed.files.push(file);
                existsSignatures.add(signature);
                appendedFiles += 1;
            }
        }

        this.users.sort((a, b) => a.username.localeCompare(b.username));
        this.globalPaused = false;
        this.renderSend();

        this.api.ui.showToast(
            `已累加：新增${appendedUsers}个联系人，新增${appendedFiles}个文件${skippedFiles ? `，跳过${skippedFiles}个重复文件` : ''}`,
            'success'
        );
    }

    parseRelativePath(path) {
        const parts = String(path || '').replace(/\\/g, '/').split('/').filter(Boolean);
        if (parts.length < 2) return null;

        if (parts.length >= 3) {
            const username = (parts[1] || '').trim();
            if (!username) return null;
            return { username, displayName: parts.slice(2).join('/') };
        }

        const username = (parts[0] || '').trim();
        if (!username) return null;
        return { username, displayName: parts[1] };
    }

    async extractDroppedFiles(dataTransfer) {
        if (!dataTransfer) return [];
        const items = Array.from(dataTransfer.items || []);
        const hasEntries = items.some((item) => typeof item.webkitGetAsEntry === 'function');
        if (!hasEntries) return Array.from(dataTransfer.files || []);

        const files = [];
        for (const item of items) {
            const entry = item.webkitGetAsEntry();
            if (!entry) continue;
            const list = await this.walkEntry(entry, '');
            files.push(...list);
        }
        return files;
    }

    async walkEntry(entry, prefix) {
        if (entry.isFile) return [await this.readFileEntry(entry, prefix)];
        if (!entry.isDirectory) return [];
        const current = `${prefix}${entry.name}/`;
        const children = await this.readDirectoryEntries(entry);
        let result = [];
        for (const child of children) {
            result = result.concat(await this.walkEntry(child, current));
        }
        return result;
    }

    readFileEntry(entry, prefix) {
        return new Promise((resolve, reject) => {
            entry.file((file) => {
                file._relativePath = `${prefix}${file.name}`;
                resolve(file);
            }, reject);
        });
    }

    readDirectoryEntries(entry) {
        const reader = entry.createReader();
        const result = [];
        return new Promise((resolve, reject) => {
            const loop = () => {
                reader.readEntries((entries) => {
                    if (!entries.length) {
                        resolve(result);
                        return;
                    }
                    result.push(...entries);
                    loop();
                }, reject);
            };
            loop();
        });
    }

    startAll() {
        this.globalPaused = false;
        this.users.forEach((user) => {
            if (!user.canSend) return;
            user.paused = false;
            user.pauseRequested = false;
            user.started = true;
            this.processUser(user);
        });
        this.renderSend();
    }

    pauseAll() {
        this.globalPaused = true;
        this.users.forEach((user) => {
            user.paused = true;
            user.pauseRequested = true;
            if (user.xhr) user.xhr.abort();
            if (user.state === 'uploading') user.state = 'paused';
        });
        this.renderSend();
    }

    resumeAll() {
        this.globalPaused = false;
        this.users.forEach((user) => {
            if (!user.canSend) return;
            if (!user.files.some((f) => f.status !== 'done')) return;
            user.paused = false;
            user.pauseRequested = false;
            user.started = true;
            this.processUser(user);
        });
        this.renderSend();
    }

    pauseUser(user) {
        user.paused = true;
        user.pauseRequested = true;
        if (user.xhr) user.xhr.abort();
        if (user.state === 'uploading') user.state = 'paused';
        this.renderSend();
    }

    resumeUser(user) {
        this.globalPaused = false;
        user.paused = false;
        user.pauseRequested = false;
        user.started = true;
        this.processUser(user);
        this.renderSend();
    }

    async processUser(user) {
        if (user.processing || !user.canSend) return;

        user.processing = true;
        user.started = true;

        try {
            while (true) {
                if (this.globalPaused || user.paused) {
                    user.state = 'paused';
                    break;
                }

                const file = user.files.find((item) => item.status !== 'done');
                if (!file) {
                    user.state = 'done';
                    break;
                }

                file.status = 'uploading';
                user.state = 'uploading';
                this.renderSend();

                try {
                    await this.uploadOne(user, file);
                    file.status = 'done';
                    file.progress = 100;
                    user.lastError = '';
                } catch (error) {
                    if (error && error.__aborted) {
                        file.status = 'pending';
                        if (this.globalPaused || user.paused) {
                            user.state = 'paused';
                            break;
                        }
                    } else {
                        file.status = 'pending';
                        user.lastError = error?.message || '上传失败';
                        user.state = 'paused';
                        user.paused = true;
                        this.api.ui.showToast(`发送失败：${user.username} - ${user.lastError}`, 'error');
                        break;
                    }
                }
                this.renderSend();
            }
        } finally {
            user.processing = false;
            user.xhr = null;
            this.renderSend();
        }
    }

    async uploadOne(user, fileItem) {
        const runtimeCheckin = this.getRuntimeCheckin();
        const chatApi = runtimeCheckin?.subviews?.chat;
        const canUseChatApi = !!(chatApi && chatApi.send_file);

        if (canUseChatApi) {
            await this.uploadViaChatApi(user, fileItem);
            return;
        }

        await this.uploadViaHttp(user, fileItem);
    }

    async uploadViaChatApi(user, fileItem) {
        const runtimeCheckin = this.getRuntimeCheckin();
        const chatApi = runtimeCheckin?.subviews?.chat;
        if (!chatApi || !chatApi.send_file) {
            throw new Error('发送能力不可用：聊天发送接口未就绪');
        }

        const msgType = this.getMsgTypeFile();
        const contactType = this.getReceiverTypeUser();

        const feedbackargs = {
            contact_type: contactType,
            ceid: null,
            xxid: user.username,
            msg: {
                sender_rand: this.rand(10),
                type: msgType,
                file: fileItem.file,
                file_name: fileItem.name
            }
        };

        await new Promise(async (resolve, reject) => {
            const onAbort = () => reject({ __aborted: true });

            const callbacks = {
                onprogress: (evt) => {
                    if (!evt || !evt.total) return;
                    fileItem.progress = Math.min(100, Math.round((evt.loaded / evt.total) * 100));
                    this.renderSendProgressOnly();
                },
                onload: () => {
                    if (user.xhr && user.xhr.status === 200) resolve();
                    else reject(new Error('上传请求返回失败状态'));
                },
                onerror: () => reject(new Error('上传网络异常')),
                onabort: onAbort
            };

            try {
                const xhr = await chatApi.send_file(feedbackargs, callbacks);
                user.xhr = xhr;
                if (this.globalPaused || user.paused || user.pauseRequested) xhr.abort();
            } catch (error) {
                reject(error);
            }
        });
    }

    async uploadViaHttp(user, fileItem) {
        const runtimeEncryptors = this.getRuntimeEncryptors();
        if (!runtimeEncryptors || !runtimeEncryptors.encrypt || !runtimeEncryptors.encrypt2base64) {
            throw new Error('发送能力不可用：加密组件未就绪，请稍后再试');
        }

        const base = this.getBase();
        const url = `${base}/chat/api/send_file`;
        const contactType = this.getReceiverTypeUser();
        const msgType = this.getMsgTypeFile();

        const buffer = await fileItem.file.arrayBuffer();
        const encrypted = await runtimeEncryptors.encrypt(new Uint8Array(buffer));

        const metadata = {
            contact_type: contactType,
            ceid: null,
            uid: user.username,
            sender_rand: this.rand(10),
            type: msgType,
            file_attr: {
                name: await runtimeEncryptors.encrypt2base64(fileItem.name),
                name_encrypted: true,
                plain_name: fileItem.name,
                size: fileItem.file.size
            }
        };

        const blob = new Blob([encrypted], { type: 'application/octet-stream' });
        const formData = new FormData();
        formData.append('file', blob, 'filename');
        formData.append('metadata', JSON.stringify(metadata));

        await new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', url, true);
            xhr.upload.onprogress = (evt) => {
                if (!evt || !evt.total) return;
                fileItem.progress = Math.min(100, Math.round((evt.loaded / evt.total) * 100));
                this.renderSendProgressOnly();
            };
            xhr.onload = () => {
                if (xhr.status === 200) resolve();
                else reject(new Error(`上传失败(${xhr.status})`));
            };
            xhr.onerror = () => reject(new Error('上传网络异常'));
            xhr.onabort = () => reject({ __aborted: true });

            user.xhr = xhr;
            xhr.send(formData);

            if (this.globalPaused || user.paused || user.pauseRequested) xhr.abort();
        });
    }

    // ---------------- 接收逻辑 ----------------

    async loadDownloadedHistory() {
        if (this.downloadedLoaded) return;
        this.downloadedLoaded = true;
        try {
            const ids = await this.api.storage.get('downloaded_ids');
            const list = Array.isArray(ids) ? ids : [];
            this.downloadedIds = new Set(list.map(Number).filter(Number.isFinite));
        } catch (e) {
            this.downloadedIds = new Set();
        }
    }

    markDownloaded(messageId) {
        const id = Number(messageId);
        if (!Number.isFinite(id)) return;
        this.downloadedIds.add(id);
        this.updateHeaderBadge();
        this.updateHistoryBadge();
        if (this.downloadedTimer) clearTimeout(this.downloadedTimer);
        this.downloadedTimer = setTimeout(() => {
            this.downloadedTimer = null;
            this.flushDownloaded();
        }, 800);
    }

    updateHistoryBadge() {
        const count = this.downloadedIds.size;
        if (this.refs.historyCount) this.refs.historyCount.textContent = String(count);
        const btn = this.refs.rxClearHistory;
        if (btn) btn.title = count ? `本地记录了 ${count} 个已下载文件` : '还没有已下载记录';
    }

    async flushDownloaded() {
        try {
            const ids = Array.from(this.downloadedIds).slice(-5000);
            await this.api.storage.set('downloaded_ids', ids);
        } catch (e) {
            console.warn('[batch-file-sender] 保存已下载记录失败', e);
        }
    }

    async clearDownloadedHistory() {
        if (!window.confirm('确定清除所有“已下载”记录吗？清除后重新扫描，之前下载过的文件会再次被勾选。')) return;
        try {
            await this.api.storage.remove('downloaded_ids');
            this.downloadedIds.clear();
            this.rebuildReceiveUsers();
            this.updateHistoryBadge();
            this.api.ui.showToast('已清除下载记录', 'success');
            this.renderReceive();
        } catch (e) {
            this.api.ui.showToast(`清除失败：${e.message || e}`, 'error');
        }
    }

    emptyFilter() {
        return {
            mode: 'download',
            name: [],
            excludeName: [],
            ext: [],
            excludeExt: [],
            minBytes: 0,
            maxBytes: 0,
            regexRaw: '',
            regexError: '',
            active: false
        };
    }

    parsePatterns(raw) {
        return String(raw || '')
            .split(/[,，;；|\s]+/)
            .map((s) => s.trim().replace(/^\.+/, ''))
            .filter(Boolean)
            .map((s) => s.toLowerCase());
    }

    patternRegExp(pattern, anchored) {
        const escaped = String(pattern)
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replace(/\*/g, '.*')
            .replace(/\?/g, '.');
        return new RegExp(anchored ? `^${escaped}$` : escaped, 'i');
    }

    matchesAnyPattern(text, patterns) {
        const value = String(text || '').toLowerCase();
        for (const pattern of patterns || []) {
            if (/[*?]/.test(pattern)) {
                if (this.patternRegExp(pattern, false).test(value)) return true;
                continue;
            }
            if (value.includes(pattern)) return true;
        }
        return false;
    }

    matchesExt(ext, patterns) {
        const value = String(ext || '').toLowerCase();
        for (const pattern of patterns || []) {
            if (/[*?]/.test(pattern)) {
                if (this.patternRegExp(pattern, true).test(value)) return true;
                continue;
            }
            if (value === pattern) return true;
        }
        return false;
    }

    readFilters() {
        const filters = this.emptyFilter();
        filters.mode = this.refs.filterMode ? this.refs.filterMode.value : 'download';
        filters.name = this.parsePatterns(this.refs.filterName?.value);
        filters.excludeName = this.parsePatterns(this.refs.filterExcludeName?.value);
        filters.ext = this.parsePatterns(this.refs.filterExt?.value);
        filters.excludeExt = this.parsePatterns(this.refs.filterExcludeExt?.value);
        const minMb = Math.max(0, Number(this.refs.rxMinMb?.value) || 0);
        const maxMb = Math.max(0, Number(this.refs.rxMaxMb?.value) || 0);
        filters.minBytes = Math.round(minMb * 1024 * 1024);
        filters.maxBytes = Math.round(maxMb * 1024 * 1024);
        filters.regexRaw = String(this.refs.filterRegex?.value || '').trim();
        if (filters.regexRaw) {
            try {
                this.buildRegex(filters.regexRaw, '');
            } catch (e) {
                filters.regexError = e && e.message ? e.message : '正则无效';
            }
        }
        filters.active = filters.name.length > 0 || filters.ext.length > 0
            || filters.minBytes > 0 || filters.maxBytes > 0 || Boolean(filters.regexRaw);
        this.rxFilter = filters;
        return filters;
    }

    buildRegex(raw, sender) {
        const source = String(raw || '')
            .replaceAll('{我}', this.getMyUid())
            .replaceAll('{对方}', String(sender || ''));
        return new RegExp(source, 'i');
    }

    fileMatchesFilter(item, filters) {
        if (!filters.active) return true;
        const name = String(item.name || '');
        const lower = name.toLowerCase();
        const dot = lower.lastIndexOf('.');
        const ext = dot >= 0 ? lower.slice(dot + 1) : '';
        const size = Number(item.size) || 0;

        let hit = true;
        if (filters.name.length) hit = hit && this.matchesAnyPattern(name, filters.name);
        if (filters.ext.length) hit = hit && this.matchesExt(ext, filters.ext);
        if (filters.minBytes) hit = hit && size >= filters.minBytes;
        if (filters.maxBytes) hit = hit && size <= filters.maxBytes;

        if (filters.regexRaw && !filters.regexError) {
            const stem = dot >= 0 ? name.slice(0, dot) : name;
            const cleanStem = stem.replace(/_OK_[0-9]{8}(?:_[a-z0-9]{6,})?$/i, '')
                .replace(/_[a-z0-9]{6,}$/i, '');
            let matched = false;
            try {
                const rx = this.buildRegex(filters.regexRaw, item.sender);
                matched = rx.test(name) || rx.test(stem) || rx.test(cleanStem);
            } catch (e) {
                matched = false;
            }
            hit = hit && matched;
        }

        const excepted = (filters.excludeName.length && this.matchesAnyPattern(name, filters.excludeName))
            || (filters.excludeExt.length && this.matchesExt(ext, filters.excludeExt));
        if (excepted) return true;

        return filters.mode === 'skip' ? !hit : hit;
    }

    filterOptionsInvalid(filters) {
        return filters.maxBytes > 0 && filters.minBytes > filters.maxBytes;
    }

    updateChipState() {
        const box = this.refs.filterBox
            || (this.refs.filterGrid && this.refs.filterGrid.closest('.bfs-filter-block'));
        if (!box) return;
        const extTokens = this.parsePatterns(this.refs.filterExt?.value).sort();
        const rx = String(this.refs.filterRegex?.value || '').trim();
        box.querySelectorAll('.bfs-chip').forEach((chip) => {
            let active = false;
            if (chip.dataset.filterExt) {
                const chipTokens = this.parsePatterns(chip.dataset.filterExt);
                active = chipTokens.length > 0
                    && chipTokens.every((token) => extTokens.includes(token));
            } else if (chip.dataset.filterRegex === 'tail') {
                active = rx === RX_PRESET_TAIL;
            } else if (chip.dataset.filterRegex === 'head') {
                active = rx === RX_PRESET_HEAD;
            }
            chip.classList.toggle('is-active', active);
        });
    }

    updateFilterCount() {
        if (!this.refs.filterCount) return;
        this.updateChipState();
        const filters = this.rxFilter || this.emptyFilter();
        if (filters.regexError) {
            this.refs.filterCount.textContent = `⚠ 正则无效：${filters.regexError}（已忽略该条件）`;
            return;
        }
        if (!filters.active) {
            this.refs.filterCount.textContent = this.filterStats.total
                ? `未设置过滤条件，${this.filterStats.total} 个文件全部显示。`
                : '未设置过滤条件，扫描结果全部显示。';
            return;
        }
        const parts = [];
        if (filters.name.length) parts.push(`名称「${filters.name.join(',')}」`);
        if (filters.excludeName.length) parts.push(`例外名称「${filters.excludeName.join(',')}」`);
        if (filters.ext.length) parts.push(`扩展名 ${filters.ext.join(',')}`);
        if (filters.excludeExt.length) parts.push(`例外扩展名 ${filters.excludeExt.join(',')}`);
        if (filters.minBytes) parts.push(`≥${Math.round(filters.minBytes / 1024 / 1024)}MB`);
        if (filters.maxBytes) parts.push(`≤${Math.round(filters.maxBytes / 1024 / 1024)}MB`);
        if (filters.regexRaw) parts.push(`格式正则「${filters.regexRaw}」`);
        const modeText = filters.mode === 'skip' ? '命中即跳过' : '命中即下载';
        const stats = this.filterStats;
        this.refs.filterCount.textContent = stats.total
            ? `${modeText}：显示 ${stats.shown}/${stats.total}（隐藏 ${stats.filtered}）：${parts.join('；')}`
            : `${modeText}：${parts.join('；')}。点“应用过滤”生效。`;
    }

    applyFilters() {
        if (this.receiveActiveUsers > 0) {
            this.api.ui.showToast('请先暂停当前下载任务，再应用过滤', 'warning');
            return;
        }
        const filters = this.readFilters();
        if (this.filterOptionsInvalid(filters)) {
            this.api.ui.showToast('最小大小不能大于最大大小', 'warning');
            return;
        }
        this.saveFilterSettings();
        this.rebuildReceiveUsers();
        this.renderReceive();
        this.api.ui.showToast(
            filters.active
                ? `过滤已应用：显示 ${this.filterStats.shown}/${this.filterStats.total} 个文件`
                : `已显示全部 ${this.filterStats.shown} 个文件`,
            filters.regexError ? 'warning' : 'success'
        );
    }

    resetFilters() {
        [this.refs.filterName, this.refs.filterExcludeName, this.refs.filterExt,
            this.refs.filterExcludeExt, this.refs.rxMinMb, this.refs.rxMaxMb, this.refs.filterRegex]
            .forEach((input) => { if (input) input.value = ''; });
        if (this.refs.filterMode) this.refs.filterMode.value = 'download';
        this.readFilters();
        this.saveFilterSettings();
        this.updateFilterCount();
        if (this.receiveUsers.length) {
            this.rebuildReceiveUsers();
            this.renderReceive();
        }
    }

    async saveFilterSettings() {
        const f = this.rxFilter || this.emptyFilter();
        const prev = this.savedFilter || {};
        const days = this.refs.rxDepth
            ? Math.max(1, Math.min(3650, Math.floor(Number(this.refs.rxDepth.value) || 1)))
            : (this.scanOptions.days || prev.days || 1);
        const skipDownloaded = this.refs.rxSkip
            ? !!this.refs.rxSkip.checked
            : (typeof prev.skipDownloaded === 'boolean' ? prev.skipDownloaded : !!this.scanOptions.skipDownloaded);
        const autoInterval = this.refs.rxAutoInterval
            ? Math.max(1, Math.floor(Number(this.refs.rxAutoInterval.value) || 5))
            : (this.autoIntervalMin || prev.autoInterval || 5);
        const contacts = this.refs.rxUsers
            ? this.getSelectedReceiveContacts()
            : (Array.isArray(prev.contacts) ? prev.contacts : (this.savedContacts ? Array.from(this.savedContacts) : []));
        const saved = {
            mode: f.mode,
            name: this.refs.filterName ? this.refs.filterName.value : (prev.name || ''),
            excludeName: this.refs.filterExcludeName ? this.refs.filterExcludeName.value : (prev.excludeName || ''),
            ext: this.refs.filterExt ? this.refs.filterExt.value : (prev.ext || ''),
            excludeExt: this.refs.filterExcludeExt ? this.refs.filterExcludeExt.value : (prev.excludeExt || ''),
            minMb: this.refs.rxMinMb ? (Number(this.refs.rxMinMb.value) || 0) : (prev.minMb || 0),
            maxMb: this.refs.rxMaxMb ? (Number(this.refs.rxMaxMb.value) || 0) : (prev.maxMb || 0),
            regex: this.refs.filterRegex ? this.refs.filterRegex.value : (prev.regex || ''),
            notify: this.notifyReceived,
            days,
            skipDownloaded,
            autoInterval,
            contacts
        };
        this.savedFilter = saved;
        if (this.refs.rxUsers) this.savedContacts = new Set(contacts.map(String));
        try {
            await this.api.storage.set('rx_filter', saved);
        } catch (e) {
            // 忽略偏好保存失败
        }
    }

    async loadFilterSettings() {
        if (this.filterSettingsLoaded) return;
        this.filterSettingsLoaded = true;
        try {
            const saved = await this.api.storage.get('rx_filter');
            if (!saved) return;
            this.rxFilter = { ...this.rxFilter, mode: saved.mode === 'skip' ? 'skip' : 'download' };
            this.savedFilter = saved;
            if (typeof saved.notify === 'boolean') this.notifyReceived = saved.notify;
            if (typeof saved.days === 'number' && saved.days > 0) this.scanOptions.days = saved.days;
            if (Array.isArray(saved.contacts)) this.savedContacts = new Set(saved.contacts.map(String));
            if (typeof saved.autoInterval === 'number' && saved.autoInterval > 0) {
                this.autoIntervalMin = Math.max(1, Math.floor(saved.autoInterval));
            }
        } catch (e) {
            this.savedFilter = null;
        }
    }

    applyFilterToUi() {
        const saved = this.savedFilter;
        if (saved) {
            if (this.refs.filterMode) this.refs.filterMode.value = saved.mode === 'skip' ? 'skip' : 'download';
            if (this.refs.filterName) this.refs.filterName.value = saved.name || '';
            if (this.refs.filterExcludeName) this.refs.filterExcludeName.value = saved.excludeName || '';
            if (this.refs.filterExt) this.refs.filterExt.value = saved.ext || '';
            if (this.refs.filterExcludeExt) this.refs.filterExcludeExt.value = saved.excludeExt || '';
            if (this.refs.rxMinMb) this.refs.rxMinMb.value = saved.minMb ? String(saved.minMb) : '';
            if (this.refs.rxMaxMb) this.refs.rxMaxMb.value = saved.maxMb ? String(saved.maxMb) : '';
            if (this.refs.filterRegex) this.refs.filterRegex.value = saved.regex || '';
            if (this.refs.rxDepth && saved.days) this.refs.rxDepth.value = String(saved.days);
            if (this.refs.rxSkip && typeof saved.skipDownloaded === 'boolean') {
                this.refs.rxSkip.checked = saved.skipDownloaded;
            }
            if (this.refs.rxAutoInterval && saved.autoInterval) {
                this.refs.rxAutoInterval.value = String(saved.autoInterval);
                this.autoIntervalMin = Math.max(1, Math.floor(saved.autoInterval));
            }
        }
        if (this.refs.rxNotify) this.refs.rxNotify.checked = this.notifyReceived;
        this.readScanOptions();
        this.updateHistoryBadge();
        this.readFilters();
        this.updateFilterCount();
    }

    readScanOptions() {
        const days = Math.max(1, Math.min(3650, Math.floor(Number(this.refs.rxDepth?.value) || 1)));
        this.scanOptions = {
            days,
            minBytes: 0,
            maxBytes: 0,
            skipDownloaded: this.refs.rxSkip ? this.refs.rxSkip.checked : this.scanOptions.skipDownloaded
        };
        return this.scanOptions;
    }

    scanOptionsInvalid(opts) {
        const filters = this.rxFilter || this.emptyFilter();
        return this.filterOptionsInvalid({ ...filters, minBytes: opts.minBytes || filters.minBytes, maxBytes: opts.maxBytes || filters.maxBytes });
    }

    async scanReceive() {
        if (this.receiveScanning) return;
        if (this.receiveActiveUsers > 0) {
            this.api.ui.showToast('请先暂停当前下载任务，再重新扫描', 'warning');
            return;
        }

        const opts = this.readScanOptions();
        const filters = this.readFilters();
        if (this.scanOptionsInvalid(opts) || this.filterOptionsInvalid(filters)) {
            this.api.ui.showToast('最小大小不能大于最大大小', 'warning');
            return;
        }

        const uids = this.getSelectedReceiveContacts();
        if (!uids.length) {
            this.api.ui.showToast('请至少选择一个联系人', 'warning');
            return;
        }

        const result = await this.runScan(uids, opts, { silent: false });
        if (result) this.toastScanResult(result.total, result.failed);
    }

    toastScanResult(total, failed, scanned) {
        if (!total) {
            if (failed) {
                this.api.ui.showToast(`扫描失败 ${failed} 个联系人`, 'warning');
            } else if (scanned) {
                this.api.ui.showToast(`扫描到 ${scanned} 个文件，全部被过滤条件隐藏`, 'warning');
            } else {
                this.api.ui.showToast('没有扫描到符合范围的文件', 'warning');
            }
            return;
        }
        const hidden = scanned > total ? `，过滤隐藏 ${scanned - total} 个` : '';
        this.api.ui.showToast(
            `扫描完成：${total} 个普通文件${hidden}${failed ? `，${failed} 个联系人读取失败` : ''}`,
            'success'
        );
    }

    async runScan(uids, opts, { silent = false } = {}) {
        if (this.receiveScanning) return null;

        const scanBtn = this.refs.rxScan;
        const token = ++this.receiveScanToken;
        this.receiveScanning = true;
        this.scanOptions = opts;
        this.receiveScanned.clear();
        this.filterStats = { total: 0, shown: 0, filtered: 0 };
        this.receiveUsers = [];
        if (scanBtn) {
            scanBtn.disabled = false;
            scanBtn.textContent = '停止扫描';
        }
        this.renderReceive();

        let failed = 0;
        let doneCount = 0;
        let nextIndex = 0;
        const concurrency = Math.min(3, uids.length);

        const worker = async () => {
            while (token === this.receiveScanToken) {
                const index = nextIndex++;
                if (index >= uids.length) return;
                try {
                    await this.scanContact(uids[index], opts, token);
                } catch (e) {
                    failed += 1;
                    console.warn('[batch-file-sender] 扫描联系人失败', uids[index], e);
                }
                if (token !== this.receiveScanToken) return;
                doneCount += 1;
                if (scanBtn) scanBtn.textContent = `停止扫描 ${doneCount}/${uids.length}`;
                this.rebuildReceiveUsers();
                this.renderReceive();
            }
        };

        try {
            await Promise.all(Array.from({ length: concurrency }, () => worker()));
        } finally {
            if (token === this.receiveScanToken) {
                this.receiveScanning = false;
                if (scanBtn) {
                    scanBtn.disabled = false;
                    scanBtn.textContent = '扫描文件';
                }
            }
        }

        if (token !== this.receiveScanToken) return null;
        const scanned = this.receiveScanned.size;
        const total = this.filterStats.shown;
        if (!silent) this.toastScanResult(total, failed, scanned);
        return { total, scanned, failed };
    }

    cancelScan() {
        if (!this.receiveScanning) return;
        this.receiveScanToken += 1;
        this.receiveScanning = false;
        const scanBtn = this.refs.rxScan;
        if (scanBtn) {
            scanBtn.disabled = false;
            scanBtn.textContent = '扫描文件';
        }
        this.rebuildReceiveUsers();
        this.renderReceive();
        this.api.ui.showToast('已停止扫描', 'info');
    }

    async scanContact(uid, opts, token) {
        if (String(uid) === this.getMyUid()) return;
        const pageSize = 60;
        const dayCount = Math.max(1, Math.min(3650, Number(opts.days) || 1));
        const nowSec = Math.floor(Date.now() / 1000);
        const cutoff = nowSec - dayCount * 86400;
        const maxPages = Math.min(500, Math.max(10, dayCount * 20));
        let cursor = Number.MAX_SAFE_INTEGER;
        const fileType = this.getMsgTypeFile();

        for (let page = 0; page < maxPages; page++) {
            if (token !== this.receiveScanToken) return;
            const data = await this.postJson('/chat/api/load_history', {
                contact_type: this.getReceiverTypeUser(),
                uid,
                first_message_id: cursor
            });

            const messages = Array.isArray(data.messages) ? data.messages : [];
            if (!messages.length) return;

            for (const msg of messages) {
                const sentTime = Number(msg.sent_time) || 0;
                if (sentTime < cutoff) continue;
                if (String(msg.sender) !== String(uid)) continue;
                if (Number(msg.type) !== fileType) continue;
                const status = Number(msg.status) || 0;
                if (status & 3) continue; // 已撤回(1)或已删除(2)
                const mid = Number(msg.id);
                if (!Number.isFinite(mid) || this.receiveScanned.has(mid)) continue;
                const fileAttr = msg.file_attr || {};
                if (!fileAttr.name) continue;

                const size = Number(fileAttr.size) || 0;
                const name = await this.decryptName(fileAttr);
                this.receiveScanned.set(mid, {
                    message_id: mid,
                    sender: String(uid),
                    name: name || `文件_${mid}`,
                    size,
                    sent_time: sentTime
                });
            }

            const ids = messages.map((m) => Number(m.id)).filter(Number.isFinite);
            const oldest = ids.length ? Math.min(...ids) : NaN;
            if (!Number.isFinite(oldest) || oldest >= cursor) return;
            cursor = oldest;

            const oldestTime = Math.min(...messages.map((m) => Number(m.sent_time) || 0));
            if (oldestTime < cutoff) return;
            if (messages.length < pageSize) return;

            await new Promise((resolve) => setTimeout(resolve, 0));
        }
    }

    // ---------------- 自动扫描下载 ----------------

    async toggleAutoScan(enabled) {
        if (!enabled) {
            this.autoScanEnabled = false;
            this.stopAutoScanTimer();
            this.newFileCount = 0;
            this.saveAutoSettings(false);
            this.updateHeaderBadge();
            this.api.ui.showToast('已关闭自动扫描下载', 'info');
            return;
        }

        const opts = this.readScanOptions();
        const filters = this.readFilters();
        if (this.scanOptionsInvalid(opts) || this.filterOptionsInvalid(filters)) {
            if (this.refs.rxAuto) this.refs.rxAuto.checked = false;
            this.api.ui.showToast('最小大小不能大于最大大小', 'warning');
            return;
        }

        const uids = this.getSelectedReceiveContacts();
        if (!uids.length) {
            if (this.refs.rxAuto) this.refs.rxAuto.checked = false;
            this.api.ui.showToast('请至少选择一个联系人再开启自动扫描', 'warning');
            return;
        }

        // 自动模式固定使用目录直写，避免 ZIP 每轮覆盖同一个文件。
        if (this.saveMode !== 'dir') {
            if (!this.dirSupported()) {
                if (this.refs.rxAuto) this.refs.rxAuto.checked = false;
                this.api.ui.showToast('自动扫描下载需要目录直写（Chrome/Edge + HTTPS 或 localhost），当前环境不支持', 'error');
                return;
            }
            this.saveMode = 'dir';
            this.useZipMode = false;
            this.updateSaveUi();
            this.api.storage.set('save_mode', 'dir').catch(() => {});
            this.api.ui.showToast('自动模式已切换到目录直写，避免 ZIP 每轮覆盖', 'info');
        }

        const ok = await this.ensureSaveLocation([]);
        if (!ok) {
            if (this.refs.rxAuto) this.refs.rxAuto.checked = false;
            return;
        }

        this.autoContacts = uids.slice();
        this.autoScanEnabled = true;
        this.pendingAutoRestore = null;
        if (this.refs.rxRestoreAuto) this.refs.rxRestoreAuto.classList.add('hidden');
        if (this.refs.rxAuto) this.refs.rxAuto.checked = true;
        this.startAutoScanTimer(true);
        this.saveAutoSettings(true);
        this.api.ui.showToast(
            `已开启自动扫描：每 ${this.autoIntervalMin} 分钟检查最近 ${opts.days} 天的文件`,
            'success'
        );
    }

    async saveAutoSettings(enabled) {
        try {
            await this.api.storage.set('auto_settings', {
                enabled,
                days: this.scanOptions.days,
                minBytes: this.scanOptions.minBytes,
                maxBytes: this.scanOptions.maxBytes,
                interval: this.autoIntervalMin,
                contacts: this.autoContacts
            });
        } catch (e) {
            // 忽略偏好保存失败
        }
    }

    async loadAutoSettings() {
        if (this.autoSettingsLoaded) return;
        this.autoSettingsLoaded = true;
        try {
            const saved = await this.api.storage.get('auto_settings');
            if (saved && saved.enabled) this.pendingAutoRestore = saved;
        } catch (e) {
            this.pendingAutoRestore = null;
        }
    }

    async restoreAutoScan() {
        const saved = this.pendingAutoRestore;
        if (!saved) return;
        if (this.refs.rxDepth) this.refs.rxDepth.value = String(saved.days || 1);
        if (this.refs.rxAutoInterval) this.refs.rxAutoInterval.value = String(saved.interval || 5);
        this.readScanOptions();
        this.autoContacts = Array.isArray(saved.contacts) ? saved.contacts.slice() : [];
        this.pendingAutoRestore = null;
        if (this.refs.rxRestoreAuto) this.refs.rxRestoreAuto.classList.add('hidden');
        await this.toggleAutoScan(true);
    }

    startAutoScanTimer(runNow = false) {
        this.stopAutoScanTimer();
        const input = this.refs.rxAutoInterval;
        this.autoIntervalMin = Math.max(1, Math.floor(Number(input?.value) || 5));
        if (runNow) {
            setTimeout(() => {
                if (this.autoScanEnabled) this.autoScanTick();
            }, 600);
        }
        this.autoScanTimer = setInterval(() => this.autoScanTick(), this.autoIntervalMin * 60 * 1000);
    }

    stopAutoScanTimer() {
        if (this.autoScanTimer) {
            clearInterval(this.autoScanTimer);
            this.autoScanTimer = null;
        }
    }

    async autoScanTick() {
        if (!this.autoScanEnabled || this.autoScanRunning) return;
        if (this.receiveScanning || this.receiveActiveUsers > 0) return;

        this.autoScanRunning = true;
        try {
            const opts = { ...this.scanOptions };
            let uids = this.getSelectedReceiveContacts();
            if (!uids.length) uids = this.autoContacts.slice();
            if (!uids.length) return;

            const result = await this.runScan(uids, opts, { silent: true });
            if (!result || !result.total) return;

            const pending = this.receiveUsers
                .flatMap((u) => u.files)
                .filter((f) => f.selected && f.status !== 'done').length;
            if (!pending) return;

            this.newFileCount += pending;
            this.updateHeaderBadge();
            this.api.ui.showToast(`自动扫描到 ${pending} 个待下载文件，开始下载`, 'info');
            this.startReceiveAll();
        } catch (e) {
            console.warn('[batch-file-sender] 自动扫描失败', e);
        } finally {
            this.autoScanRunning = false;
        }
    }

    async decryptName(fileAttr) {
        const raw = fileAttr && fileAttr.name;
        if (!raw) return '';
        if (fileAttr.plain_name) return String(fileAttr.plain_name);

        // 后端 file_attr.name 始终是加密后的名称（可能经过 escapeHtml 转义），
        // 因此直接尝试解密；名称里不会出现 HTML 特殊字符，无需反转义。
        const encryptors = this.getRuntimeEncryptors();
        if (encryptors && typeof encryptors.decrypt2string === 'function') {
            try {
                const text = await encryptors.decrypt2string(raw);
                if (text) return text;
            } catch (e) {
                // 解密失败则回退到占位名
            }
        }
        return '';
    }

    rebuildReceiveUsers() {
        const previous = new Map();
        for (const user of this.receiveUsers) {
            for (const file of user.files) previous.set(Number(file.message_id), file);
        }

        const skipDownloaded = this.scanOptions.skipDownloaded;
        const filters = this.rxFilter || this.emptyFilter();
        const stats = { total: 0, shown: 0, filtered: 0 };
        const grouped = new Map();
        for (const item of this.receiveScanned.values()) {
            stats.total += 1;
            if (!this.fileMatchesFilter(item, filters)) {
                stats.filtered += 1;
                continue;
            }
            stats.shown += 1;
            if (!grouped.has(item.sender)) grouped.set(item.sender, []);
            grouped.get(item.sender).push(item);
        }
        this.filterStats = stats;

        const users = [];
        for (const [username, items] of grouped.entries()) {
            items.sort((a, b) => b.sent_time - a.sent_time || b.message_id - a.message_id);
            const files = items.map((item) => {
                const old = previous.get(item.message_id);
                const alreadyDownloaded = this.downloadedIds.has(item.message_id);
                if (old) {
                    return {
                        ...old,
                        name: item.name,
                        size: item.size,
                        sent_time: item.sent_time,
                        alreadyDownloaded
                    };
                }
                return {
                    id: `rx-${Date.now()}-${this.receiveSeq++}`,
                    message_id: item.message_id,
                    name: item.name,
                    size: item.size,
                    sent_time: item.sent_time,
                    selected: !(skipDownloaded && alreadyDownloaded),
                    alreadyDownloaded,
                    loaded: 0,
                    progress: 0,
                    status: 'pending',
                    controller: null,
                    lastError: '',
                    retryCount: 0
                };
            });

            users.push({
                username,
                files,
                state: 'idle',
                paused: false,
                pauseRequested: false,
                started: false,
                processing: false,
                currentFile: null,
                lastError: ''
            });
        }

        this.receiveUsers = users.sort((a, b) => a.username.localeCompare(b.username));
        this.updateFilterCount();
    }

    clearReceive() {
        if (!this.receiveUsers.length) return;
        if (!window.confirm('确定清空所有扫描结果吗？')) return;
        this.pauseReceiveAll();
        this.receiveUsers = [];
        this.receiveScanned.clear();
        this.pendingNotices = [];
        this.filterStats = { total: 0, shown: 0, filtered: 0 };
        this.zipFiles = [];
        this.zipPathSet.clear();
        this.zipTotalBytes = 0;
        this.renderReceive();
    }

    startReceiveAll() {
        if (this.receiveScanning) {
            this.api.ui.showToast('正在扫描文件，请稍候', 'warning');
            return;
        }
        const selected = this.receiveUsers.flatMap((u) => u.files).filter((f) => f.selected);
        if (!selected.length) {
            this.api.ui.showToast('请先扫描并勾选要下载的文件', 'warning');
            return;
        }
        const pending = selected.filter((f) => f.status !== 'done');
        if (!pending.length) {
            this.api.ui.showToast('没有待下载文件；已完成文件不会重复下载，如需重下请取消勾选后再勾选', 'warning');
            return;
        }

        (async () => {
            if (!(await this.ensureSaveLocation(pending))) return;
            this.receiveGlobalPaused = false;
            this.zipFiles = [];
            this.zipPathSet.clear();
            this.zipTotalBytes = 0;

            for (const user of this.receiveUsers) {
                let hasSelected = false;
                for (const file of user.files) {
                    if (!file.selected || file.status === 'done') continue;
                    file.status = 'pending';
                    file.loaded = 0;
                    file.progress = 0;
                    file.lastError = '';
                    file.retryCount = 0;
                    hasSelected = true;
                }
                if (!hasSelected) continue;
                user.paused = false;
                user.pauseRequested = false;
                user.started = true;
                user.lastError = '';
                this.scheduleReceiveUser(user);
            }
            this.renderReceive();
        })().catch((e) => {
            this.api.ui.showToast(`启动失败：${e.message || e}`, 'error');
        });
    }

    pauseReceiveAll() {
        this.receiveGlobalPaused = true;
        for (const user of this.receiveUsers) {
            user.paused = true;
            user.pauseRequested = true;
            if (user.currentFile && user.currentFile.controller) {
                try { user.currentFile.controller.abort(); } catch (e) { /* ignore */ }
            }
            if (user.state === 'downloading') user.state = 'paused';
        }
        this.renderReceive();
    }

    async resumeReceiveAll() {
        const selected = this.receiveUsers.flatMap((u) => u.files).filter((f) => f.selected && f.status !== 'done');
        if (!selected.length) return;
        if (!(await this.ensureSaveLocation(selected))) return;
        this.receiveGlobalPaused = false;
        for (const user of this.receiveUsers) {
            if (!user.files.some((f) => f.selected && f.status !== 'done')) continue;
            user.paused = false;
            user.pauseRequested = false;
            user.started = true;
            this.scheduleReceiveUser(user);
        }
        this.renderReceive();
    }

    pauseReceiveUser(user) {
        user.paused = true;
        user.pauseRequested = true;
        if (user.currentFile && user.currentFile.controller) {
            try { user.currentFile.controller.abort(); } catch (e) { /* ignore */ }
        }
        if (user.state === 'downloading') user.state = 'paused';
        this.renderReceive();
    }

    async resumeReceiveUser(user) {
        const selected = user.files.filter((f) => f.selected && f.status !== 'done');
        if (!selected.length) {
            this.api.ui.showToast('该联系人没有待下载的文件', 'warning');
            return;
        }
        if (!(await this.ensureSaveLocation(selected))) return;
        this.receiveGlobalPaused = false;
        user.paused = false;
        user.pauseRequested = false;
        user.started = true;
        for (const file of user.files) {
            if (file.selected && file.status === 'error') {
                file.status = 'pending';
                file.lastError = '';
                file.retryCount = 0;
            }
        }
        this.scheduleReceiveUser(user);
        this.renderReceive();
    }

    async retryReceiveFile(fileId) {
        const user = this.findReceiveUserByFileId(fileId);
        if (!user) return;
        const file = user.files.find((f) => f.id === fileId);
        if (!file || file.status === 'downloading') return;
        if (!(await this.ensureSaveLocation([file]))) return;

        file.selected = true;
        file.status = 'pending';
        file.loaded = 0;
        file.progress = 0;
        file.lastError = '';
        file.retryCount = 0;

        this.receiveGlobalPaused = false;
        user.paused = false;
        user.pauseRequested = false;
        user.started = true;
        user.lastError = '';
        this.scheduleReceiveUser(user);
        this.renderReceive();
    }

    scheduleReceiveUser(user) {
        if (this.receiveActiveUsers >= this.receiveMaxConcurrency) return;
        if (user.processing || user.paused || this.receiveGlobalPaused) return;
        if (!user.files.some((f) => f.selected && f.status !== 'done')) return;
        this.receiveActiveUsers += 1;
        this.processReceiveUser(user)
            .catch((e) => console.error('[batch-file-sender] processReceiveUser error', e))
            .finally(() => {
                this.receiveActiveUsers = Math.max(0, this.receiveActiveUsers - 1);
                this.fillReceiveConcurrency();
                this.maybeFlushZip();
                this.renderReceiveSummary();
            });
    }

    fillReceiveConcurrency() {
        if (this.receiveGlobalPaused) return;
        for (const user of this.receiveUsers) {
            if (this.receiveActiveUsers >= this.receiveMaxConcurrency) break;
            if (user.started && !user.processing && !user.paused && user.state !== 'done') {
                this.scheduleReceiveUser(user);
            }
        }
    }

    async processReceiveUser(user) {
        user.processing = true;
        try {
            while (true) {
                if (this.receiveGlobalPaused || user.paused) {
                    user.state = 'paused';
                    break;
                }
                const file = user.files.find((f) => f.selected && f.status === 'pending');
                if (!file) {
                    user.state = 'done';
                    break;
                }

                file.status = 'downloading';
                user.state = 'downloading';
                user.currentFile = file;
                this.renderReceive();

                try {
                    await this.downloadOne(user, file);
                    const wasDownloaded = !!file.alreadyDownloaded;
                    file.status = 'done';
                    file.progress = 100;
                    file.lastError = '';
                    file.alreadyDownloaded = true;
                    user.lastError = '';
                    this.markDownloaded(file.message_id);
                    this.queueReceivedNotice(user, file, wasDownloaded);
                } catch (error) {
                    if (error && error.__aborted) {
                        file.status = 'pending';
                        user.state = 'paused';
                        break;
                    }
                    file.retryCount = (file.retryCount || 0) + 1;
                    if (file.retryCount <= 3) {
                        file.status = 'pending';
                        file.progress = 0;
                        file.loaded = 0;
                        user.lastError = `网络不稳定，正在重试（${file.retryCount}/3）`;
                        user.state = 'downloading';
                        this.api.ui.showToast(`${user.username} / ${file.name}：${user.lastError}`, 'warning');
                        this.renderReceive();
                        continue;
                    }
                    file.status = 'error';
                    file.lastError = error && error.message ? error.message : '下载失败';
                    user.lastError = file.lastError;
                    user.state = 'paused';
                    user.paused = true;
                    this.api.ui.showToast(`下载失败：${user.username} / ${file.name} - ${file.lastError}`, 'error');
                    break;
                } finally {
                    user.currentFile = null;
                }
                this.renderReceive();
            }
        } finally {
            user.processing = false;
            if (user.state !== 'done' && user.state !== 'paused') user.state = 'idle';
            this.renderReceive();
        }
    }

    queueReceivedNotice(user, file, wasDownloaded) {
        if (!this.notifyReceived || wasDownloaded) return;
        const id = Number(file.message_id);
        if (!Number.isFinite(id) || this.notifiedIds.has(id)) return;
        this.notifiedIds.add(id);

        const notice = {
            username: user.username,
            name: file.name,
            messageId: id
        };
        // 目录直写时文件已经落盘，可以立即标记；ZIP 模式要等压缩包真正保存成功再标记。
        const savedAlready = this.dirHandle && !this.useZipMode;
        if (savedAlready) {
            this.notifySenderReceived(notice);
        } else {
            this.pendingNotices.push(notice);
        }
    }

    async notifySenderReceived(notice) {
        try {
            const receiver = String(notice.username || '').trim();
            if (!receiver || receiver === '未知用户') return;
            const messageId = Number(notice.messageId);
            if (!Number.isFinite(messageId)) return;

            // 给原文件消息加“已收”回应标签：不产生新消息，聊天里只显示标记。
            await this.postJson('/chat/api/reply_message', {
                message_id: messageId,
                contact_type: this.getReceiverTypeUser(),
                ceid: null,
                uid: receiver
            });
        } catch (e) {
            console.warn('[batch-file-sender] 标记“已收”回应失败', e);
        }
    }

    async flushPendingNotices() {
        if (!this.pendingNotices.length) return;
        const notices = this.pendingNotices;
        this.pendingNotices = [];
        for (const notice of notices) {
            await this.notifySenderReceived(notice);
        }
    }

    async downloadOne(user, file) {
        if (this.receiveGlobalPaused || user.paused || user.pauseRequested) {
            throw { __aborted: true };
        }

        const runtimeCheckin = this.getRuntimeCheckin();
        const chatApi = runtimeCheckin?.subviews?.chat;
        if (!chatApi || typeof chatApi.download !== 'function') {
            throw new Error('下载能力不可用：聊天下载接口未就绪');
        }

        const feedbackargs = {
            msg: { id: file.message_id, file_attr: { size: file.size } },
            chunks: [],
            curr: 0,
            total: null,
            controller: null,
            plain_file_data: null
        };
        const callbacks = {
            onprogress: () => {
                file.loaded = feedbackargs.curr;
                const total = file.size || feedbackargs.total || 1;
                file.progress = Math.min(100, Math.round((feedbackargs.curr / total) * 100));
                this.renderReceiveProgressOnly();
            },
            onload: () => { /* chat.download 返回后继续 */ }
        };

        const promise = chatApi.download(feedbackargs, callbacks);
        file.controller = feedbackargs.controller;
        try {
            await promise;
        } catch (error) {
            if ((error && error.name === 'AbortError')
                || this.receiveGlobalPaused || user.paused || user.pauseRequested) {
                throw { __aborted: true };
            }
            throw error;
        } finally {
            file.controller = null;
        }

        if (this.receiveGlobalPaused || user.paused || user.pauseRequested) {
            throw { __aborted: true };
        }

        const data = feedbackargs.plain_file_data;
        if (!(data instanceof Uint8Array)) throw new Error('解密后的文件数据为空');

        if (this.dirHandle && !this.useZipMode) {
            await this.writeToDirectory(user.username, file.name, data);
        } else {
            if (this.zipTotalBytes + data.length > this.MAX_ZIP_BYTES) {
                throw new Error(`ZIP 模式总大小超过 ${Math.round(this.MAX_ZIP_BYTES / 1024 / 1024)}MB，请改用目录直写`);
            }
            const rawPath = `${this.safeName(user.username)}/${this.safeName(file.name)}`;
            const safePath = this.uniqueZipPath(rawPath);
            this.zipFiles.push({ path: safePath, data: data.slice() });
            this.zipTotalBytes += data.length;
        }

        feedbackargs.plain_file_data = null;
        feedbackargs.chunks.length = 0;
    }

    // ---------------- 保存位置 / ZIP ----------------

    dirWriteReason() {
        if (!window.isSecureContext) {
            return '当前不是 HTTPS 安全页面（localhost 除外），目录直写不可用，将改用 ZIP。';
        }
        if (typeof window.showDirectoryPicker !== 'function') {
            const ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : '';
            if (/Firefox/i.test(ua)) return 'Firefox 不支持目录写入，将改用 ZIP。';
            if (/Safari/i.test(ua) && !/Chrome|Chromium|Edg/i.test(ua)) return 'Safari 不支持目录写入，将改用 ZIP。';
            return '当前浏览器不支持目录写入，将改用 ZIP。';
        }
        return '';
    }

    dirSupported() {
        return !!(window.isSecureContext && typeof window.showDirectoryPicker === 'function');
    }

    async initSaveMode() {
        if (this.saveModeLoaded) return;
        this.saveModeLoaded = true;
        let mode = null;
        try {
            mode = await this.api.storage.get('save_mode');
        } catch (e) {
            mode = null;
        }
        if (mode !== 'dir' && mode !== 'zip') mode = this.dirSupported() ? 'dir' : 'zip';
        if (mode === 'dir' && !this.dirSupported()) mode = 'zip';
        this.saveMode = mode;
    }

    async setSaveMode(mode) {
        if (mode === 'dir' && !this.dirSupported()) {
            this.api.ui.showToast('当前环境不支持目录直写（需 Chrome/Edge + HTTPS 或 localhost），已使用 ZIP 模式', 'warning');
            this.saveMode = 'zip';
        } else {
            this.saveMode = mode === 'zip' ? 'zip' : 'dir';
        }
        this.useZipMode = this.saveMode === 'zip';
        try {
            await this.api.storage.set('save_mode', this.saveMode);
        } catch (e) {
            // 保存偏好失败不影响本次使用
        }
        this.updateSaveUi();
    }

    updateSaveUi() {
        if (this.refs.rxSaveMode) this.refs.rxSaveMode.value = this.saveMode;
        if (this.refs.rxPickDir) {
            this.refs.rxPickDir.disabled = !this.dirSupported();
            this.refs.rxPickDir.textContent = this.saveMode === 'dir' ? '选择目录' : '目录直写';
        }
        if (this.refs.rxSaveState) {
            if (this.saveMode === 'zip') {
                this.refs.rxSaveState.textContent = '下载完成后生成 ZIP';
            } else if (this.dirHandle) {
                this.refs.rxSaveState.textContent = `已选目录：${this.dirHandle.name}`;
            } else {
                this.refs.rxSaveState.textContent = '未选择目录';
            }
        }
    }

    async pickDirectoryHandle() {
        if (this.pickingDir) return false;
        if (!this.dirSupported()) {
            this.api.ui.showToast('当前环境不支持目录直写（需 Chrome/Edge + HTTPS 或 localhost）', 'warning');
            return false;
        }
        this.pickingDir = true;
        try {
            const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
            this.dirHandle = handle;
            this.saveMode = 'dir';
            this.useZipMode = false;
            try {
                await this.api.storage.set('save_mode', 'dir');
            } catch (e) {
                // 忽略偏好保存失败
            }
            this.updateSaveUi();
            this.api.ui.showToast(`已选择保存目录「${handle.name}」，文件会按用户名分文件夹保存。`, 'success');
            return true;
        } catch (error) {
            if (error && error.name === 'AbortError') {
                this.api.ui.showToast('已取消选择保存目录', 'warning');
                return false;
            }
            this.api.ui.showToast(`选择目录失败：${error && error.message ? error.message : error}`, 'error');
            return false;
        } finally {
            this.pickingDir = false;
        }
    }

    async ensureZipTarget(files) {
        const total = (files || []).reduce((sum, f) => sum + Number(f.size || 0), 0);
        if (total > this.MAX_ZIP_BYTES) {
            this.api.ui.showToast(`文件总大小超过 ${Math.round(this.MAX_ZIP_BYTES / 1024 / 1024)}MB，ZIP 模式无法保存，请改用目录直写`, 'error');
            return false;
        }
        if (this.zipHandle) {
            this.useZipMode = true;
            return true;
        }
        if (typeof window.showSaveFilePicker === 'function') {
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            try {
                this.zipHandle = await window.showSaveFilePicker({
                    suggestedName: `批量收文件_${stamp}.zip`
                });
            } catch (error) {
                if (error && error.name === 'AbortError') {
                    this.api.ui.showToast('已取消选择保存位置，未开始下载', 'warning');
                    return false;
                }
                this.zipHandle = null;
            }
        } else {
            this.zipHandle = null;
        }
        this.useZipMode = true;
        this.api.ui.showToast(
            this.zipHandle
                ? '已选择 ZIP 保存位置，下载完成后自动写入。'
                : '将生成 ZIP 并保存到浏览器下载目录。',
            this.zipHandle ? 'success' : 'warning'
        );
        return true;
    }

    async ensureSaveLocation(files) {
        if (this.saveMode === 'zip') {
            return this.ensureZipTarget(files);
        }
        if (this.dirHandle) {
            this.useZipMode = false;
            return true;
        }
        if (!this.dirSupported()) {
            const reason = this.dirWriteReason();
            if (reason) this.api.ui.showToast(reason, 'warning');
            await this.setSaveMode('zip');
            return this.ensureZipTarget(files);
        }
        return this.pickDirectoryHandle();
    }

    uniqueZipPath(path) {
        if (!this.zipPathSet.has(path)) {
            this.zipPathSet.add(path);
            return path;
        }
        const slash = path.lastIndexOf('/');
        const dir = slash >= 0 ? path.slice(0, slash + 1) : '';
        const fileName = slash >= 0 ? path.slice(slash + 1) : path;
        const dot = fileName.lastIndexOf('.');
        const base = dot > 0 ? fileName.slice(0, dot) : fileName;
        const ext = dot > 0 ? fileName.slice(dot) : '';
        for (let i = 1; i < 10000; i++) {
            const candidate = `${dir}${base}(${i})${ext}`;
            if (!this.zipPathSet.has(candidate)) {
                this.zipPathSet.add(candidate);
                return candidate;
            }
        }
        const fallback = `${dir}${base}_${Date.now()}${ext}`;
        this.zipPathSet.add(fallback);
        return fallback;
    }

    async writeToDirectory(username, fileName, data) {
        const dir = await this.dirHandle.getDirectoryHandle(this.safeName(username), { create: true });
        const uniqueName = await this.uniqueFileName(dir, this.safeName(fileName));
        const fileHandle = await dir.getFileHandle(uniqueName, { create: true });
        const writable = await fileHandle.createWritable();
        await writable.write(data);
        await writable.close();
    }

    async uniqueFileName(dir, fileName) {
        const dot = fileName.lastIndexOf('.');
        const base = dot > 0 ? fileName.slice(0, dot) : fileName;
        const ext = dot > 0 ? fileName.slice(dot) : '';
        for (let i = 0; i < 1000; i++) {
            const candidate = i === 0 ? fileName : `${base}(${i})${ext}`;
            try {
                await dir.getFileHandle(candidate);
            } catch (e) {
                return candidate;
            }
        }
        return `${base}_${Date.now()}${ext}`;
    }

    safeName(name) {
        let out = String(name == null ? '' : name)
            .replace(/[\\/:*?"<>|\x00-\x1F]/g, '_')
            .replace(/^\.+/, '')
            .trim();
        if (!out) out = '未命名文件';
        if (out.length > 180) out = out.slice(0, 180);
        return out;
    }

    async ensureJsZip() {
        if (typeof JSZip !== 'undefined') return;
        const url = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
        await new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = url;
            script.integrity = 'sha384-+mbV2IY1Zk/X1p/nWllGySJSUN8uMs+gUAN10Or95UBH0fpj6GfKgPmgC5EXieXG';
            script.crossOrigin = 'anonymous';
            script.onload = resolve;
            script.onerror = () => reject(new Error('JSZip 库加载失败，请检查网络连接'));
            document.head.appendChild(script);
        });
        if (typeof JSZip === 'undefined') throw new Error('JSZip 库未正确加载');
    }

    allReceiveSettled() {
        return this.receiveUsers.every((u) => u.files.every((f) => !f.selected || f.status === 'done' || f.status === 'error'));
    }

    maybeFlushZip() {
        if (this.useZipMode && this.receiveActiveUsers === 0 && this.allReceiveSettled()) {
            this.flushZip().catch((e) => {
                console.error('[batch-file-sender] flushZip failed', e);
                this.api.ui.showToast(`生成 ZIP 失败：${e && e.message ? e.message : e}`, 'error');
            });
        }
    }

    async flushZip() {
        if (this.zipFlushPromise) return this.zipFlushPromise;
        if (!this.zipFiles.length) return;

        this.zipFlushPromise = (async () => {
            await this.ensureJsZip();
            const zip = new JSZip();
            for (const item of this.zipFiles) zip.file(item.path, item.data);
            const bytes = await zip.generateAsync({ type: 'uint8array' });
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const zipName = `批量收文件_${stamp}.zip`;

            if (this.zipHandle) {
                try {
                    const writable = await this.zipHandle.createWritable();
                    await writable.write(bytes);
                    await writable.close();
                } catch (e) {
                    this.zipHandle = null;
                    this.saveBlob(bytes, zipName);
                }
            } else {
                this.saveBlob(bytes, zipName);
            }

            const count = this.zipFiles.length;
            this.zipFiles = [];
            this.zipPathSet.clear();
            this.zipTotalBytes = 0;
            this.api.ui.showToast(`已保存 ${zipName}（${count} 个文件，按“用户名/文件名”分目录）`, 'success');
            await this.flushPendingNotices();
        })();

        try {
            await this.zipFlushPromise;
        } finally {
            this.zipFlushPromise = null;
        }
    }

    saveBlob(bytes, fileName) {
        const blob = new Blob([bytes], { type: 'application/octet-stream' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = fileName || 'download';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
            document.body.removeChild(a);
            URL.revokeObjectURL(a.href);
        }, 200);
    }

    // ---------------- 运行时辅助 ----------------

    getBase() {
        if (typeof top_level_path !== 'undefined' && top_level_path) return top_level_path;
        if (typeof window !== 'undefined' && window.top_level_path) return window.top_level_path;
        return '';
    }

    async postJson(path, body) {
        const response = await fetch(`${this.getBase()}${path}`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body || {})
        });
        const text = await response.text();
        let data = {};
        try {
            data = text ? JSON.parse(text) : {};
        } catch (e) {
            data = {};
        }
        if (!response.ok) {
            throw new Error(data.error || data.message || data.detail || `HTTP ${response.status}`);
        }
        return data;
    }

    getRuntimeCheckin() {
        if (typeof checkin !== 'undefined') return checkin;
        if (typeof window !== 'undefined' && window.checkin) return window.checkin;
        return null;
    }

    getRuntimeEncryptors() {
        if (typeof encryptors !== 'undefined') return encryptors;
        if (typeof window !== 'undefined' && window.encryptors) return window.encryptors;
        const runtimeCheckin = this.getRuntimeCheckin();
        if (runtimeCheckin && runtimeCheckin.encryptors) return runtimeCheckin.encryptors;
        return null;
    }

    getMsgTypeFile() {
        if (typeof dashboardwrappers !== 'undefined' && dashboardwrappers.ChatDashboardWrapper?.message_type?.file !== undefined) {
            return dashboardwrappers.ChatDashboardWrapper.message_type.file;
        }
        if (typeof window !== 'undefined' && window.dashboardwrappers?.ChatDashboardWrapper?.message_type?.file !== undefined) {
            return window.dashboardwrappers.ChatDashboardWrapper.message_type.file;
        }
        return 3;
    }

    getReceiverTypeUser() {
        if (typeof subviews !== 'undefined' && subviews.Chat?.receiver_type?.user !== undefined) {
            return subviews.Chat.receiver_type.user;
        }
        if (typeof window !== 'undefined' && window.subviews?.Chat?.receiver_type?.user !== undefined) {
            return window.subviews.Chat.receiver_type.user;
        }
        return 1;
    }

    // ---------------- 查找 / 格式化 ----------------

    findUserByFileId(fileId) {
        return this.users.find((user) => user.files.some((f) => f.id === fileId));
    }

    findReceiveUserByFileId(fileId) {
        return this.receiveUsers.find((user) => user.files.some((f) => f.id === fileId));
    }

    findReceiveFileById(fileId) {
        for (const user of this.receiveUsers) {
            const file = user.files.find((f) => f.id === fileId);
            if (file) return file;
        }
        return null;
    }

    formatSize(size) {
        const num = Number(size || 0);
        if (num < 1024) return `${num}B`;
        if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)}KB`;
        if (num < 1024 * 1024 * 1024) return `${(num / 1024 / 1024).toFixed(1)}MB`;
        return `${(num / 1024 / 1024 / 1024).toFixed(2)}GB`;
    }

    formatTime(ts) {
        const n = Number(ts || 0);
        if (!n) return '-';
        try {
            return new Date(n * 1000).toLocaleString('zh-CN', { hour12: false });
        } catch (e) {
            return '-';
        }
    }

    formatShortTime(ts) {
        const n = Number(ts || 0);
        if (!n) return '-';
        try {
            const d = new Date(n * 1000);
            const pad = (v) => String(v).padStart(2, '0');
            return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        } catch (e) {
            return '-';
        }
    }

    computeUserProgress(user) {
        if (!user.files.length) return 0;
        const total = user.files.reduce((sum, f) => sum + (f.progress || 0), 0);
        return Math.round(total / user.files.length);
    }

    computeReceiveUserProgress(user) {
        const files = user.files.filter((f) => f.selected);
        if (!files.length) return 0;
        const total = files.reduce((sum, f) => sum + (f.status === 'done' ? 100 : (f.progress || 0)), 0);
        return Math.round(total / files.length);
    }

    getActionMeta(user) {
        if (!user.canSend) return { label: '发送', className: 'task-btn send', disabled: true };
        const hasPending = user.files.some((f) => f.status !== 'done');
        if (!hasPending) return { label: '完成', className: 'task-btn done', disabled: true };
        if (user.state === 'uploading') return { label: '暂停', className: 'task-btn pause', disabled: false };
        if (user.state === 'paused' || user.started) {
            if (hasPending) return { label: '继续', className: 'task-btn resume', disabled: false };
        }
        return { label: '发送', className: 'task-btn send', disabled: !hasPending };
    }

    getReceiveActionMeta(user) {
        const hasPending = user.files.some((f) => f.selected && f.status !== 'done');
        if (!hasPending) return { label: '完成', className: 'task-btn done', disabled: true };
        if (user.state === 'downloading') return { label: '暂停', className: 'task-btn pause', disabled: false };
        if (user.state === 'paused' || user.started) return { label: '继续', className: 'task-btn resume', disabled: false };
        return { label: '下载', className: 'task-btn send', disabled: false };
    }

    // ---------------- 渲染：发送 ----------------

    render() {
        this.renderSend();
        this.renderReceive();
        this.updateHeaderBadge();
    }

    buildRowsHtml() {
        return this.users.map((user) => {
            const progress = this.computeUserProgress(user);
            const action = this.getActionMeta(user);
            const filesHtml = user.files.length
                ? user.files.map((file) => `
                    <div class="bfs-tx-file" data-file-id="${file.id}">
                        <span class="bfs-file-name" title="${this.escapeHtml(file.name)}">${this.escapeHtml(file.name)}</span>
                        <span class="bfs-rx-col">${this.formatSize(file.size)}</span>
                        <span class="bfs-rx-state">${this.statusText(file.status)}</span>
                        <span class="bfs-file-percent">${file.progress || 0}%</span>
                        <button class="bfs-remove-file" data-action="remove-file" data-file-id="${file.id}" title="移除文件">✕</button>
                        <div class="bfs-mini-progress"><div class="bfs-mini-fill ${this.fileProgressClass(file)}" style="width:${file.progress || 0}%"></div></div>
                    </div>
                `).join('')
                : '<div class="bfs-empty">该联系人已无待发送文件</div>';

            const tagClass = user.canSend ? 'bfs-tag bfs-tag-ok' : 'bfs-tag bfs-tag-err';
            const tagText = user.canSend ? '可发送' : (user.reason || '不可发送');
            const overallClass = this.userProgressClass(user);

            return `
                <article class="bfs-user-card bfs-tx-card" data-username="${this.escapeHtml(user.username)}">
                    <div class="bfs-tx-group-head">
                        <div class="bfs-tx-sender">
                            <span class="bfs-uid">${this.escapeHtml(user.username)}</span>
                            <span class="${tagClass}">${this.escapeHtml(tagText)}</span>
                            <span class="bfs-cell-label">状态：${this.userStateText(user)}</span>
                            ${user.lastError ? `<span class="bfs-cell-label bfs-rx-err">${this.escapeHtml(user.lastError)}</span>` : ''}
                        </div>
                        <div class="bfs-rx-progress">
                            <div class="bfs-overall-row"><span>总进度</span><span>${progress}%</span></div>
                            <div class="bfs-progress"><div class="bfs-progress-fill ${overallClass}" style="width:${progress}%"></div></div>
                        </div>
                        <div class="bfs-rx-ops">
                            <button class="bfs-btn ${action.className}" data-action="toggle-user" data-username="${this.escapeHtml(user.username)}" ${action.disabled ? 'disabled' : ''}>${action.label}</button>
                            <button class="bfs-remove-file" data-action="remove-user" data-username="${this.escapeHtml(user.username)}" title="移除联系人">✕</button>
                        </div>
                    </div>
                    <div class="bfs-tx-files">${filesHtml}</div>
                </article>
            `;
        }).join('');
    }

    statusText(status) {
        if (status === 'done') return '已完成';
        if (status === 'uploading') return '上传中';
        return '待发送';
    }

    fileProgressClass(file) {
        if (file.status === 'done') return 'is-done';
        if (file.status === 'uploading') return 'is-uploading';
        return 'is-paused';
    }

    userProgressClass(user) {
        const allDone = user.files.length > 0 && user.files.every((f) => f.status === 'done');
        if (allDone) return 'is-done';
        if (user.state === 'uploading') return 'is-uploading';
        return 'is-paused';
    }

    userStateText(user) {
        if (!user.canSend) return '不可发送';
        if (user.state === 'uploading') return '发送中';
        if (user.state === 'paused') return '已暂停';
        if (user.state === 'done') return '已完成';
        return user.started ? '待继续' : '待发送';
    }

    renderSendProgressOnly() {
        if (!this.refs.rows) {
            this.updateHeaderBadge();
            return;
        }
        this.users.forEach((user) => {
            const cards = Array.from(this.refs.rows.querySelectorAll('.bfs-user-card'));
            const card = cards.find((item) => item.dataset.username === user.username);
            if (!card) return;
            const overall = card.querySelector('.bfs-overall-row span:last-child');
            const overallFill = card.querySelector('.bfs-progress-fill');
            const progress = this.computeUserProgress(user);
            if (overall) overall.textContent = `${progress}%`;
            if (overallFill) {
                overallFill.style.width = `${progress}%`;
                overallFill.classList.remove('is-uploading', 'is-paused', 'is-done');
                overallFill.classList.add(this.userProgressClass(user));
            }

            user.files.forEach((file) => {
                const fileRow = card.querySelector(`[data-file-id="${file.id}"]`);
                if (!fileRow) return;
                const percent = fileRow.querySelector('.bfs-file-percent');
                const miniFill = fileRow.querySelector('.bfs-mini-fill');
                if (percent) percent.textContent = `${file.progress || 0}%`;
                if (miniFill) {
                    miniFill.style.width = `${file.progress || 0}%`;
                    miniFill.classList.remove('is-uploading', 'is-paused', 'is-done');
                    miniFill.classList.add(this.fileProgressClass(file));
                }
            });
        });
        this.renderSendSummary();
        this.updateHeaderBadge();
    }

    renderSendSummary() {
        if (!this.overlay) return;
        const totalUsers = this.users.length;
        const sendableUsers = this.users.filter((u) => u.canSend).length;
        const blockedUsers = totalUsers - sendableUsers;
        const allFiles = this.users.reduce((sum, u) => sum + u.files.length, 0);
        const doneFiles = this.users.reduce((sum, u) => sum + u.files.filter((f) => f.status === 'done').length, 0);
        const uploadingUsers = this.users.filter((u) => u.state === 'uploading').length;

        const set = (id, value) => {
            const el = this.overlay.querySelector(`#${id}`);
            if (el) el.textContent = String(value);
        };
        set('bfs-stat-users', totalUsers);
        set('bfs-stat-sendable', sendableUsers);
        set('bfs-stat-blocked', blockedUsers);
        set('bfs-stat-files', allFiles);
        set('bfs-stat-done', doneFiles);
        set('bfs-stat-active', uploadingUsers);

        if (this.refs.contactMode) {
            this.refs.contactMode.textContent = this.contactAny
                ? '当前账号具有 contact_any 权限，可向可联系用户列表中的账号发送。'
                : '当前账号仅可向已添加好友发送。';
        }
    }

    renderSend() {
        if (!this.overlay) {
            this.updateHeaderBadge();
            return;
        }
        if (this.refs.rowsList) this.refs.rowsList.innerHTML = this.buildRowsHtml();
        if (this.refs.empty) this.refs.empty.style.display = this.users.length ? 'none' : 'flex';
        this.renderSendSummary();
        this.updateHeaderBadge();
    }

    // ---------------- 渲染：接收 ----------------

    buildReceiveRowsHtml() {
        return this.receiveUsers.map((user) => {
            const progress = this.computeReceiveUserProgress(user);
            const action = this.getReceiveActionMeta(user);
            const selectedCount = user.files.filter((f) => f.selected).length;
            const filesHtml = user.files.length
                ? user.files.map((file) => `
                    <div class="bfs-rx-file" data-file-id="${this.escapeHtml(file.id)}">
                        <input type="checkbox" class="bfs-file-check" data-action="toggle-file" data-file-id="${this.escapeHtml(file.id)}" ${file.selected ? 'checked' : ''} ${file.status === 'downloading' ? 'disabled' : ''}>
                        <span class="bfs-file-name" title="${this.escapeHtml(file.name)}">${this.escapeHtml(file.name)}</span>
                        <span class="bfs-rx-col">${this.formatSize(file.size)}</span>
                        <span class="bfs-rx-col">${this.formatShortTime(file.sent_time)}</span>
                        <span class="bfs-file-percent">${file.progress || 0}%</span>
                        <span class="bfs-rx-state-cell">
                            <span class="bfs-rx-state" title="${this.escapeHtml(file.lastError || '')}">${this.receiveFileStatusText(file)}</span>
                            ${file.status === 'error' ? `<button class="bfs-retry-mini" data-action="retry-rx-file" data-file-id="${this.escapeHtml(file.id)}" title="重试该文件">↻</button>` : ''}
                        </span>
                        <button class="bfs-remove-file" data-action="remove-rx-file" data-file-id="${this.escapeHtml(file.id)}" title="移除文件">✕</button>
                        <div class="bfs-mini-progress"><div class="bfs-mini-fill ${this.receiveFileProgressClass(file)}" style="width:${file.progress || 0}%"></div></div>
                    </div>
                `).join('')
                : '<div class="bfs-empty">该联系人已无文件</div>';

            return `
                <article class="bfs-user-card bfs-rx-card" data-username="${this.escapeHtml(user.username)}">
                    <div class="bfs-rx-group-head">
                        <div class="bfs-rx-sender">
                            <span class="bfs-uid">${this.escapeHtml(user.username)}</span>
                            <span class="bfs-cell-label bfs-rx-count">已选 ${selectedCount}/${user.files.length}</span>
                            ${user.lastError ? `<span class="bfs-cell-label bfs-rx-err">${this.escapeHtml(user.lastError)}</span>` : ''}
                        </div>
                        <div class="bfs-rx-progress">
                            <div class="bfs-overall-row"><span>总进度</span><span>${progress}%</span></div>
                            <div class="bfs-progress"><div class="bfs-progress-fill ${this.receiveUserProgressClass(user)}" style="width:${progress}%"></div></div>
                        </div>
                        <div class="bfs-rx-ops">
                            <button class="bfs-btn" data-action="select-user-files" data-username="${this.escapeHtml(user.username)}">全选</button>
                            <button class="bfs-btn" data-action="clear-user-files" data-username="${this.escapeHtml(user.username)}">清空</button>
                            <button class="bfs-btn ${action.className}" data-action="toggle-rx-user" data-username="${this.escapeHtml(user.username)}" ${action.disabled ? 'disabled' : ''}>${action.label}</button>
                        </div>
                    </div>
                    <div class="bfs-rx-files">${filesHtml}</div>
                </article>
            `;
        }).join('');
    }

    receiveFileStatusText(file) {
        if (file.status === 'done') return file.alreadyDownloaded ? '已下载' : '已完成';
        if (file.status === 'downloading') return '下载中';
        if (file.status === 'error') return '失败';
        if (file.alreadyDownloaded) return '已下载';
        return '待下载';
    }

    receiveFileProgressClass(file) {
        if (file.status === 'done') return 'is-done';
        if (file.status === 'downloading') return 'is-uploading';
        return 'is-paused';
    }

    receiveUserProgressClass(user) {
        if (user.files.length && user.files.every((f) => !f.selected || f.status === 'done')) return 'is-done';
        if (user.state === 'downloading') return 'is-uploading';
        return 'is-paused';
    }

    receiveUserStateText(user) {
        if (user.state === 'downloading') return '下载中';
        if (user.state === 'paused') return '已暂停';
        if (user.state === 'done') return '已完成';
        return user.started ? '待继续' : '待下载';
    }

    renderReceiveSummary() {
        if (!this.overlay) {
            this.updateHeaderBadge();
            return;
        }
        const allFiles = this.receiveUsers.flatMap((u) => u.files);
        const doneFiles = allFiles.filter((f) => f.status === 'done').length;
        const activeFiles = allFiles.filter((f) => f.status === 'downloading').length;
        const errorFiles = allFiles.filter((f) => f.status === 'error').length;
        const totalBytes = allFiles.reduce((sum, f) => sum + Number(f.size || 0), 0);

        const set = (id, value) => {
            const el = this.overlay.querySelector(`#${id}`);
            if (el) el.textContent = String(value);
        };
        set('bfs-rx-stat-users', this.receiveUsers.length);
        set('bfs-rx-stat-files', allFiles.length);
        set('bfs-rx-stat-done', doneFiles);
        set('bfs-rx-stat-active', activeFiles);
        set('bfs-rx-stat-error', errorFiles);
        set('bfs-rx-stat-size', this.formatSize(totalBytes));
    }

    renderReceiveProgressOnly() {
        if (!this.refs.rxRows) {
            this.updateHeaderBadge();
            return;
        }
        for (const user of this.receiveUsers) {
            const card = Array.from(this.refs.rxRows.querySelectorAll('.bfs-user-card'))
                .find((item) => item.dataset.username === user.username);
            if (!card) continue;
            const progress = this.computeReceiveUserProgress(user);
            const overallText = card.querySelector('.bfs-overall-row span:last-child');
            const overallFill = card.querySelector('.bfs-progress-fill');
            if (overallText) overallText.textContent = `${progress}%`;
            if (overallFill) {
                overallFill.style.width = `${progress}%`;
                overallFill.classList.remove('is-uploading', 'is-paused', 'is-done');
                overallFill.classList.add(this.receiveUserProgressClass(user));
            }
            for (const file of user.files) {
                const row = card.querySelector(`[data-file-id="${file.id}"]`);
                if (!row) continue;
                const percent = row.querySelector('.bfs-file-percent');
                const miniFill = row.querySelector('.bfs-mini-fill');
                if (percent) percent.textContent = `${file.progress || 0}%`;
                if (miniFill) {
                    miniFill.style.width = `${file.progress || 0}%`;
                    miniFill.classList.remove('is-uploading', 'is-paused', 'is-done');
                    miniFill.classList.add(this.receiveFileProgressClass(file));
                }
            }
        }
        this.renderReceiveSummary();
        this.updateHeaderBadge();
    }

    renderReceive() {
        if (!this.overlay) {
            this.updateHeaderBadge();
            return;
        }
        if (this.refs.rxList) this.refs.rxList.innerHTML = this.buildReceiveRowsHtml();
        if (this.refs.rxEmpty) this.refs.rxEmpty.style.display = this.receiveUsers.length ? 'none' : 'flex';
        this.renderReceiveSummary();
        this.updateHeaderBadge();
    }

    // ---------------- 顶部角标 ----------------

    updateHeaderBadge() {
        const btn = this.headerBtn;
        if (!btn) return;

        let badge = btn.querySelector('.bfs-bg-badge');
        const sendFiles = this.users.flatMap((u) => u.files);
        const receiveFiles = this.receiveUsers.flatMap((u) => u.files.filter((f) => f.selected));
        const sendBusy = sendFiles.some((f) => f.status === 'uploading');
        const receiveBusy = receiveFiles.some((f) => f.status === 'downloading');
        const sendStarted = this.users.some((u) => u.started && u.files.some((f) => f.status !== 'done'));
        const receiveStarted = this.receiveUsers.some((u) => u.started
            && u.files.some((f) => f.selected && f.status !== 'done'));
        const active = sendBusy || receiveBusy || this.receiveScanning || sendStarted || receiveStarted;

        if (!active) {
            if (this.newFileCount > 0) {
                if (!badge) {
                    badge = document.createElement('span');
                    badge.className = 'bfs-bg-badge';
                    btn.appendChild(badge);
                }
                badge.textContent = `+${this.newFileCount}`;
                badge.classList.remove('is-done', 'is-paused');
                badge.classList.add('is-new');
                return;
            }
            if (badge) badge.remove();
            return;
        }

        const useReceive = receiveBusy || (!sendBusy && receiveFiles.length);
        const files = useReceive ? receiveFiles : sendFiles;
        const done = files.filter((f) => f.status === 'done').length;
        const text = files.length ? `${done}/${files.length}` : '扫描';

        if (!badge) {
            badge = document.createElement('span');
            badge.className = 'bfs-bg-badge';
            btn.appendChild(badge);
        }
        badge.textContent = text;
        const allDone = files.length > 0 && done === files.length && !sendBusy && !receiveBusy;
        badge.classList.remove('is-new');
        badge.classList.toggle('is-done', allDone);
        badge.classList.toggle('is-paused', !allDone && !sendBusy && !receiveBusy && !this.receiveScanning);
    }

    // ---------------- 通用 ----------------

    rand(len) {
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        let out = '';
        for (let i = 0; i < len; i++) {
            out += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        return out;
    }

    escapeHtml(text) {
        return String(text || '')
            .replaceAll('&', '&amp;')
            .replaceAll('<', '&lt;')
            .replaceAll('>', '&gt;')
            .replaceAll('"', '&quot;')
            .replaceAll("'", '&#39;');
    }
}

registerPlugin('batch-file-sender', BatchFileSenderPlugin);
