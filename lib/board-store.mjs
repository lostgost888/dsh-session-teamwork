/**
 * DSH Board Store Engine
 *
 * In-memory store with debounced atomic disk persistence (board.json),
 * retry backoff, capacity FIFO eviction, and backup recovery.
 */
import fs from 'node:fs/promises';
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeWorkspace, isSameWorkspace, workspaceKey } from './workspace.mjs';
import { bindLegacyPosts } from './workspace-identity.mjs';
import {
  BoardToolsAdapter,
  RESERVED_TOPIC_PREFIXES,
  isReservedTopic,
  getReservedTopicErrorMessage,
  formatAuthorReminderText,
  normalizeExecParams
} from './board-tools-adapter.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.basename(__dirname) === 'lib'
  ? path.resolve(__dirname, '..')
  : __dirname;

// User collaboration records outlive any single install. A plugin directory is
// replaced wholesale on upgrade, so nothing durable may live there.
const STORAGE_DIR_NAME = 'dsh-session-teamwork';
const STORAGE_FILE_NAME = 'board.json';
const LEGACY_STORAGE_PATH = path.resolve(PLUGIN_ROOT, STORAGE_FILE_NAME);

/**
 * Resolve the DeepSeek Harness home the way the host does: $DSH_HOME, then
 * ~/.dsh. A blank override counts as unset so it never resolves to the working
 * directory. A configured storage path is applied by the caller before this
 * runs, so it is not consulted here.
 */
export function resolveDshHome(env = process.env) {
  const override = env.DSH_HOME;
  const raw = override !== undefined && override !== null && String(override).trim().length > 0
    ? String(override).trim()
    : path.join(homedir(), '.dsh');

  if (raw === '~') return homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.resolve(homedir(), raw.slice(2));
  return path.resolve(raw);
}

/** The default blackboard file: one per harness home, shared across workspaces. */
export function defaultStoragePath(env = process.env) {
  return path.join(resolveDshHome(env), STORAGE_DIR_NAME, STORAGE_FILE_NAME);
}

export {
  normalizeWorkspace,
  isSameWorkspace,
  BoardToolsAdapter,
  RESERVED_TOPIC_PREFIXES,
  isReservedTopic,
  getReservedTopicErrorMessage,
  formatAuthorReminderText,
  normalizeExecParams
};

/**
 * 从黑板条目中安全提取人类可读标题
 *
 * @param {import('../types/board-store.js').BoardPost | object} post 黑板条目对象
 * @returns {string} 提取得到的标题文本
 */
export function extractTitle(post) {
  if (!post) return '(无标题内容)';
  if (typeof post.metadata?.title === 'string' && post.metadata.title.trim()) {
    return post.metadata.title.trim();
  }
  if (typeof post.content === 'string' && post.content.trim()) {
    const lines = post.content.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length > 0) {
      let firstLine = lines[0];
      firstLine = firstLine.replace(/^#+\s*/, '');
      firstLine = firstLine.replace(/^[-*+]\s+/, '');
      firstLine = firstLine.replace(/^\d+\.\s+/, '');
      firstLine = firstLine.trim();
      if (firstLine) {
        return firstLine.slice(0, 60);
      }
    }
  }
  return '(无标题内容)';
}

const noopLogger = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {}
});

/**
 * Older builds wrote the blackboard into the plugin directory. That location is
 * replaced on upgrade, so a one-time copy brings surviving records to the new
 * home before the store reads anything. The legacy files are left in place:
 * nothing deletes user data, and a rollback keeps working.
 *
 * Returns true when a copy happened.
 */
export function migrateLegacyStorage(legacyStoragePath, storagePath, logger = noopLogger) {
  if (!legacyStoragePath || !storagePath) return false;
  if (legacyStoragePath === storagePath) return false;
  if (existsSync(storagePath)) return false;

  const legacyBackup = `${legacyStoragePath}.bak`;
  const backupPath = `${storagePath}.bak`;
  if (existsSync(backupPath)) return false;
  const hasLegacyMain = existsSync(legacyStoragePath);
  const hasLegacyBackup = existsSync(legacyBackup);
  if (!hasLegacyMain && !hasLegacyBackup) return false;

  try {
    mkdirSync(path.dirname(storagePath), { recursive: true });
    if (hasLegacyBackup) {
      copyFileSync(legacyBackup, backupPath, constants.COPYFILE_EXCL);
    }
    copyFileSync(hasLegacyMain ? legacyStoragePath : legacyBackup, storagePath, constants.COPYFILE_EXCL);
    logger.info?.(`[BoardStore] Migrated blackboard storage from the plugin directory to ${storagePath}`);
    return true;
  } catch (err) {
    logger.error?.(`[BoardStore] Legacy blackboard migration failed, legacy file left in place: ${err?.message || err}`);
    return false;
  }
}

function readSnapshot(file) {
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(data?.posts) || data.posts.some(post => typeof post?.id !== 'string' || !post.id.trim())) {
    throw new Error('Invalid blackboard snapshot format.');
  }
  return data;
}

function hasExpired(post, now) {
  return typeof post.expiresAtMs === 'number' && now >= post.expiresAtMs;
}

function postWorkspace(post) {
  // Older snapshots used `workspace` for the same author workspace field.
  if (Object.hasOwn(post, 'workspaceId')) return typeof post.workspaceId === 'string' && post.workspaceId ? `id:${encodeURIComponent(post.workspaceId)}` : '';
  return workspaceKey(post.authorWorkspace ?? post.workspace);
}

/**
 * 公共黑板存储引擎：纯存储核心，聚焦内存 Map、防抖原子持久化与备份恢复自愈
 */
export class BoardStore {
  /**
   * @param {import('../types/board-store.js').BoardStoreOptions} [options]
   */
  constructor(options = {}) {
    // 三态契约：undefined 与空白串取默认路径，null 表示纯内存不落盘，其余按给定路径
    const useDefaultPath = options.storagePath === undefined
      || (typeof options.storagePath === 'string' && !options.storagePath.trim());
    this.storagePath = useDefaultPath ? defaultStoragePath() : options.storagePath;
    this.backupPath = options.backupPath || (this.storagePath ? `${this.storagePath}.bak` : null);
    this.maxPosts = options.maxPosts || 200;
    this.debounceMs = options.debounceMs ?? 300;
    this.logger = options.logger || noopLogger;
    this.ctx = options.ctx || null;
    this.config = options.config || null;

    this.posts = new Map();
    this.flushTimer = null;
    this.isFlushing = false;
    this.needsFlush = false;

    if (options.adapter) {
      this.__adapterInstance = options.adapter;
    }

    if (this.storagePath) {
      // 仅默认位置承接旧目录搬迁；显式配置的路径属于调用方自有数据，不得被旧黑板填入
      if (useDefaultPath && !existsSync(this.backupPath)) {
        migrateLegacyStorage(LEGACY_STORAGE_PATH, this.storagePath, this.logger);
      }
      this.loadSync();
    }
  }

  cleanOrphanTempFiles() {
    for (const file of [this.storagePath, this.backupPath]) {
      if (!file) continue;
      try {
        const dir = path.dirname(file);
        const prefix = `${path.basename(file)}.tmp.`;
        for (const entry of readdirSync(dir)) {
          if (entry.startsWith(prefix)) {
            try {
              unlinkSync(path.join(dir, entry));
              this.logger.debug?.(`[BoardStore] Cleaned orphan temp file: ${entry}`);
            } catch {}
          }
        }
      } catch {}
    }
  }

  loadSync() {
    try {
      const data = readSnapshot(this.storagePath);
      this.hydratePosts(data);
      this.validPrimary = true;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        this.logger.warn?.(`[StorageError] [BoardStore] Primary storage unavailable: ${err.message}; attempting backup recovery.`);
      }
      this.recoverFromBackup(err);
    }
    if (!this.storageError) this.cleanOrphanTempFiles();
  }

  recoverFromBackup(primaryError) {
    try {
      const bakData = readSnapshot(this.backupPath);
      this.hydratePosts(bakData);
      this.logger.debug?.('[BoardStore] Successfully recovered blackboard data from backup.');
      this.scheduleFlush();
    } catch (bakErr) {
      if (primaryError?.code === 'ENOENT' && bakErr.code === 'ENOENT') return;
      this.storageError = new Error('[StorageError] Blackboard cannot be recovered; original storage files have been left untouched.');
      this.logger.error?.(`${this.storageError.message} Backup: ${bakErr.message}`);
    }
  }

  hydratePosts(data) {
    if (!data || !Array.isArray(data.posts)) return 0;
    const now = Date.now();
    const adapter = this._adapter;
    const { cleanedPosts, dirtyCount } = adapter.filterDirtyPosts(data.posts, this.logger);
    this.needsBinding = cleanedPosts.some(post => !Object.hasOwn(post, 'workspaceId'));
    for (const post of cleanedPosts) {
      if (post.status === 'active' && hasExpired(post, now)) {
        post.status = 'expired';
      }
      this.posts.set(post.id, post);
    }
    this.bindWorkspaceIds();
    if (dirtyCount > 0) {
      this.logger.info?.(`[BoardStore] Hydration complete: filtered ${dirtyCount} dirty posts containing reserved topics.`);
      this.scheduleFlush();
    }
    return dirtyCount;
  }

  bindWorkspaceIds() {
    if (!this.needsBinding || !this.ctx) return;
    const outcome = bindLegacyPosts(this.ctx, this.posts.values());
    if (outcome == null) return;
    this.needsBinding = false;
    if (outcome) this.scheduleFlush();
  }

  enforceCapacityLimit(incoming) {
    if (this.posts.size < this.maxPosts) return;
    const eligible = post => !incoming?.workspaceId || incoming.workspaceId === post.workspaceId;
    const now = Date.now();
    for (const [id, post] of this.posts.entries()) {
      if (!eligible(post)) continue;
      if (post.status === 'expired' || hasExpired(post, now)) {
        this.posts.delete(id);
        if (this.posts.size < this.maxPosts) return;
      }
    }
    for (const [id, post] of this.posts.entries()) {
      if (!eligible(post)) continue;
      if (post.status === 'archived') {
        this.posts.delete(id);
        if (this.posts.size < this.maxPosts) return;
      }
    }
    let oldestId = null;
    let oldestTime = Infinity;
    for (const [id, post] of this.posts.entries()) {
      if (!eligible(post)) continue;
      const t = post.createdAtMs || 0;
      if (t < oldestTime) {
        oldestTime = t;
        oldestId = id;
      }
    }
    if (oldestId) {
      this.posts.delete(oldestId);
    } else throw new Error('[BoardCapacity] No eligible workspace entry to evict.');
  }

  /**
   * 底层纯存储写入：容量限制、更新 Map 与异步防抖落盘（无业务主题拦截）
   *
   * @param {import('../types/board-store.js').BoardPost} record
   * @returns {import('../types/board-store.js').BoardPost}
   */
  rawPost(record) {
    if (!record || typeof record !== 'object') {
      throw new Error('[InvalidParameter] board_post arguments must be a non-null object.');
    }
    this.assertWritable();
    if (!this.posts.has(record.id)) this.enforceCapacityLimit(record);
    this.posts.set(record.id, record);
    this.scheduleFlush();
    return record;
  }

  /**
   * 发布或更新一条黑板条目（收口委托至适配器执行主题校验）
   *
   * @param {import('../types/board-store.js').BoardPost} record
   * @returns {import('../types/board-store.js').BoardPost}
   */
  post(record) {
    return this._adapter.post(record);
  }

  /**
   * 根据 ID 检索黑板条目
   *
   * @param {string} id
   * @returns {import('../types/board-store.js').BoardPost | undefined}
   */
  get(id) {
    return this.posts.get(id);
  }

  /**
   * 查找由指定 Session 发布的、当前仍处于活跃且未过期的黑板条目列表
   *
   * @param {string} authorSessionId 作者 Session ID
   * @param {string} [callerWorkspace] 调用方规范化工作区路径，用于工作区隔离，可选
   * @returns {import('../types/board-store.js').BoardPost[]} 匹配的活跃条目数组
   */
  findActiveByAuthor(authorSessionId, callerWorkspace) {
    if (!authorSessionId || typeof authorSessionId !== 'string') return [];
    const now = Date.now();
    const effectiveWs = workspaceKey(callerWorkspace);
    const matched = [];

    for (const post of this.posts.values()) {
      if (!post || post.status !== 'active') continue;
      if (hasExpired(post, now)) {
        post.status = 'expired';
        continue;
      }
      if (callerWorkspace !== undefined && (!effectiveWs || postWorkspace(post) !== effectiveWs)) {
        continue;
      }
      if (post.authorSessionId === authorSessionId) {
        matched.push(post);
      }
    }

    matched.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
    return matched;
  }

  /**
   * 按条件检索与过滤黑板条目列表
   *
   * @param {import('../types/board-store.js').BoardListOptions} [options]
   * @returns {import('../types/board-store.js').BoardListResult}
   */
  list({
    id,
    topic,
    topicPrefix,
    tag,
    author,
    status = 'active',
    limit = 20,
    callerWorkspace,
    crossWorkspace = false,
    allowedWorkspaces,
    titlesOnly
  } = {}) {
    if (this.storageError) throw this.storageError;
    const now = Date.now();
    const effectiveLimit = typeof limit === 'number' && limit > 0 ? Math.min(limit, 100) : 20;
    const effectiveCrossWs = Boolean(crossWorkspace);
    const effectiveCallerWs = normalizeWorkspace(callerWorkspace);
    const targetId = id ? String(id).trim() : '';

    const effectiveTitlesOnly = titlesOnly !== undefined
      ? Boolean(titlesOnly)
      : (targetId ? false : true);

    const effectivePrefix = (topicPrefix || '').trim().toLowerCase();
    const results = [];

    for (const post of this.posts.values()) {
      if (!post) continue;

      if (post.status === 'active' && hasExpired(post, now)) {
        post.status = 'expired';
      }

      if (status === 'active') {
        if (post.status !== 'active') continue;
      } else if (status === 'archived') {
        if (post.status !== 'archived') continue;
      } else if (status !== 'all') {
        if (post.status !== status) continue;
      }

      if (effectiveCrossWs) {
        if (allowedWorkspaces && !allowedWorkspaces.has(postWorkspace(post))) continue;
      } else if (callerWorkspace !== undefined && !isSameWorkspace(postWorkspace(post), effectiveCallerWs)) {
        continue;
      }

      if (targetId) {
        if (post.id !== targetId) {
          continue;
        }
      }

      if (topic) {
        const t = topic.trim().toLowerCase();
        const pt = (post.topic || '').toLowerCase();
        if (pt !== t && !pt.startsWith(t)) {
          continue;
        }
      }

      if (effectivePrefix) {
        const pt = (post.topic || '').toLowerCase();
        if (!pt.startsWith(effectivePrefix)) {
          continue;
        }
      }

      if (tag) {
        const searchTag = tag.trim().toLowerCase();
        const tags = Array.isArray(post.tags) ? post.tags.map(x => String(x).toLowerCase()) : [];
        if (!tags.includes(searchTag)) {
          continue;
        }
      }

      if (author) {
        const a = author.trim().toLowerCase();
        const pa = (post.authorSessionId || '').toLowerCase();
        if (pa !== a && !pa.startsWith(a)) {
          continue;
        }
      }

      results.push(post);
    }

    results.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));

    const total = results.length;
    const returnedPosts = results.slice(0, effectiveLimit).map(p => {
      const remainingMinutes = p.expiresAtMs ? Math.ceil(Math.max(0, (p.expiresAtMs - now) / 1000) / 60) : 0;
      const title = extractTitle(p);

      if (effectiveTitlesOnly) {
        return {
          id: p.id,
          topic: p.topic,
          title,
          tags: p.tags || [],
          authorSessionId: p.authorSessionId,
          authorTitle: p.authorTitle || '',
          createdAt: p.createdAt,
          remainingMinutes,
          status: p.status,
          metadata: p.metadata || {}
        };
      }

      return {
        id: p.id,
        topic: p.topic,
        ...(p.workspaceId && { workspaceId: p.workspaceId }),
        authorWorkspace: p.authorWorkspace,
        title,
        content: p.content,
        tags: p.tags || [],
        authorSessionId: p.authorSessionId,
        authorTitle: p.authorTitle || '',
        createdAt: p.createdAt,
        remainingMinutes,
        status: p.status,
        metadata: p.metadata || {}
      };
    });

    return {
      total,
      returned: returnedPosts.length,
      workspace: effectiveCallerWs || '',
      crossWorkspace: !!effectiveCrossWs,
      titlesOnly: !!effectiveTitlesOnly,
      posts: returnedPosts
    };
  }

  /**
   * 清理或归档指定黑板条目或主题（纯存储契约）
   *
   * @param {import('../types/board-store.js').BoardClearOptions} options
   * @returns {import('../types/board-store.js').BoardClearResult}
   */
  clear({ id, topic, action = 'archive', callerWorkspace } = {}) {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    const cleanTopic = typeof topic === 'string' ? topic.trim().toLowerCase() : '';
    if ((!cleanId && !cleanTopic) || (id !== undefined && !cleanId) || (topic !== undefined && !cleanTopic)) {
      throw new Error('[InvalidParameter] board_clear requires a non-empty id or topic filter.');
    }
    this.assertWritable();
    const cleanAction = action === 'delete' ? 'delete' : 'archive';
    let affectedCount = 0;

    const effectiveCallerWs = normalizeWorkspace(callerWorkspace);

    if (cleanId) {
      const post = this.posts.get(cleanId);
      if (post) {
        if (callerWorkspace !== undefined && !isSameWorkspace(postWorkspace(post), effectiveCallerWs)) {
          return {
            success: true,
            affectedCount: 0,
            action: cleanAction,
            message: `[BoardStore] Cleared 0 item(s) (${cleanAction}).`
          };
        }
        if (cleanAction === 'delete') {
          this.posts.delete(cleanId);
        } else {
          post.status = 'archived';
        }
        affectedCount++;
      }
    } else {
      const toDelete = [];
      for (const [postId, post] of this.posts.entries()) {
        if (!post) continue;
        if (callerWorkspace !== undefined && !isSameWorkspace(postWorkspace(post), effectiveCallerWs)) {
          continue;
        }
        const pt = (post.topic || '').toLowerCase();
        if (pt.startsWith(cleanTopic)) {
          if (cleanAction === 'delete') {
            toDelete.push(postId);
          } else {
            post.status = 'archived';
          }
          affectedCount++;
        }
      }
      for (const pid of toDelete) {
        this.posts.delete(pid);
      }
    }

    if (affectedCount > 0) {
      this.scheduleFlush();
    }

    return {
      success: true,
      affectedCount,
      action: cleanAction,
      message: `[BoardStore] Cleared ${affectedCount} item(s) (${cleanAction}).`
    };
  }

  /**
   * 仅获取活跃黑板条目的轻量标题列表
   *
   * @param {object} [options]
   * @param {string} [options.callerWorkspace]
   * @param {boolean} [options.crossWorkspace]
   * @returns {import('../types/board-store.js').BoardTitleItem[]}
   */
  listTitles({ callerWorkspace, crossWorkspace = false } = {}) {
    if (this.storageError) throw this.storageError;
    const now = Date.now();
    const effectiveCallerWs = normalizeWorkspace(callerWorkspace);
    const results = [];
    for (const post of this.posts.values()) {
      if (!post || post.status !== 'active') continue;
      if (hasExpired(post, now)) continue;
      if (!crossWorkspace && callerWorkspace !== undefined && !isSameWorkspace(postWorkspace(post), effectiveCallerWs)) {
        continue;
      }
      const remMin = post.expiresAtMs ? Math.ceil(Math.max(0, (post.expiresAtMs - now) / 1000) / 60) : 0;
      results.push({
        id: post.id,
        topic: post.topic,
        title: extractTitle(post),
        tags: post.tags || [],
        authorSessionId: post.authorSessionId,
        authorTitle: post.authorTitle || '',
        createdAt: post.createdAt,
        remainingMinutes: remMin
      });
    }
    results.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
    return results;
  }

  /**
   * 将标题列表格式化为适合 Web 斜杠指令呈现的纯文本摘要
   *
   * @param {import('../types/board-store.js').BoardTitleItem[]} [titles]
   * @returns {string}
   */
  formatTitleDigest(titles = []) {
    if (!titles || titles.length === 0) return '';
    const lines = titles.map(t => {
      const tagStr = t.tags && t.tags.length ? ` [${t.tags.join(', ')}]` : '';
      const author = t.authorTitle || t.authorSessionId;
      const titleDisplay = t.title ? ` "${t.title}"` : '';
      return `- [#${t.id}] [${t.topic}]${titleDisplay}${tagStr} (by ${author}, rem ${t.remainingMinutes}m)`;
    });
    return `[BOARD TITLES: ${titles.length} active]\n${lines.join('\n')}`;
  }

  scheduleFlush() {
    this.assertWritable();
    if (!this.storagePath) return;
    this.needsFlush = true;
    if (!this.pendingFlush) {
      let resolve;
      let reject;
      const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
      // Direct storage callers need not subscribe; the timer still logs failures.
      promise.catch(() => {});
      this.pendingFlush = { promise, resolve, reject };
    }
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushAtomic().catch(e => {
        this.logger.error?.(`[BoardStore] Asynchronous disk flush failed: ${e?.message || e}`);
      });
    }, this.debounceMs);
  }

  waitForFlush() {
    return this.pendingFlush?.promise || this.flushInFlight || Promise.resolve();
  }

  assertWritable() {
    if (this.storageError) throw this.storageError;
    if (this.closed) throw new Error('[StorageError] Blackboard store is closed.');
  }

  async flushAtomic() {
    return this.closePromise || this.flushPending();
  }

  async flushPending() {
    if (this.storageError) throw this.storageError;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.flushInFlight) {
      await this.flushInFlight.catch(() => {});
      return this.flushPending();
    }
    if (!this.storagePath || !this.needsFlush) return;

    const waiter = this.pendingFlush;
    this.pendingFlush = null;
    this.needsFlush = false;
    this.isFlushing = true;
    this.flushInFlight = this.writeSnapshot();
    try {
      await this.flushInFlight;
      waiter?.resolve();
    } catch (err) {
      const error = new Error(`[StorageError] Blackboard save failed: ${err?.message || err}`, { cause: err });
      this.needsFlush = true;
      waiter?.reject(error);
      throw error;
    } finally {
      this.flushInFlight = null;
      this.isFlushing = false;
    }
  }

  async writeSnapshot() {
    const tmpPath = `${this.storagePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
    const tmpBackupPath = `${this.backupPath}${tmpPath.slice(this.storagePath.length)}`;
    try {
      const payload = JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        posts: Array.from(this.posts.values())
      }, null, 2);

      const dir = path.dirname(this.storagePath);
      if (!existsSync(dir)) {
        await fs.mkdir(dir, { recursive: true });
      }

      await fs.writeFile(tmpPath, payload, 'utf8');

      // Rotate only a known-good primary. During recovery the known-good backup is kept intact.
      if (this.validPrimary) {
        await fs.copyFile(this.storagePath, tmpBackupPath);
        await fs.rename(tmpBackupPath, this.backupPath);
      }

      let retries = 5;
      let delay = 20;
      while (retries > 0) {
        try {
          await fs.rename(tmpPath, this.storagePath);
          break;
        } catch (renameErr) {
          retries--;
          if (retries === 0) throw new Error(`[StorageError] Atomic disk flush failed after retries: ${renameErr?.message || renameErr}`);
          await new Promise(r => setTimeout(r, delay));
          delay *= 2;
        }
      }

      this.validPrimary = true;
      if (!existsSync(this.backupPath)) {
        await fs.copyFile(this.storagePath, tmpBackupPath);
        await fs.rename(tmpBackupPath, this.backupPath);
      }
    } finally {
      await Promise.all([tmpPath, tmpBackupPath].map(file => fs.unlink(file).catch(() => {})));
    }
  }

  /**
   * 销毁实例并持久化数据
   *
   * @returns {Promise<void>}
   */
  close() {
    if (!this.closePromise) {
      this.closed = true;
      this.closePromise = this.flushPending();
    }
    return this.closePromise;
  }

  // --- 向后兼容委托门面 (Facade Delegations) ---

  get _adapter() {
    if (!this.__adapterInstance) {
      this.__adapterInstance = new BoardToolsAdapter(this, {
        ctx: this.ctx,
        config: this.config,
        logger: this.logger
      });
    }
    return this.__adapterInstance;
  }

  set _adapter(adapter) {
    this.__adapterInstance = adapter;
  }

  /**
   * 获取多语言文案字典（兼容门面）
   *
   * @param {any} [ctx]
   * @returns {import('./locales/index.mjs').MessageCatalog}
   */
  getMessages(ctx) {
    return this._adapter.getMessages(ctx);
  }

  /**
   * 解析调用方 Agent 的会话标识、标题与工作区上下文（兼容门面）
   *
   * @param {any} agent 调用方 Agent 实例
   * @param {any} [ctx] Cordis 上下文
   * @returns {{ authorSessionId: string, authorTitle: string, callerWorkspace: string }}
   */
  resolveCallerContext(agent, ctx) {
    return this._adapter.resolveCallerContext(agent, ctx);
  }

  /**
   * 执行 board_post 领域操作（兼容门面）
   * @deprecated ADR-0030: 生产主链路直接使用 BoardToolsAdapter，此处仅作为向后兼容门面。
   *
   * @param {object} [argsOrParams]
   * @param {any} [maybeExec]
   * @param {any} [maybeCtx]
   * @returns {Promise<object>}
   */
  async executePost(argsOrParams, maybeExec, maybeCtx) {
    return this._adapter.executePost(argsOrParams, maybeExec, maybeCtx);
  }

  /**
   * 执行 board_list 领域操作（兼容门面）
   * @deprecated ADR-0030: 生产主链路直接使用 BoardToolsAdapter，此处仅作为向后兼容门面。
   *
   * @param {object} [argsOrParams]
   * @param {any} [maybeExec]
   * @param {any} [maybeCtx]
   * @returns {Promise<object>}
   */
  async executeList(argsOrParams, maybeExec, maybeCtx) {
    return this._adapter.executeList(argsOrParams, maybeExec, maybeCtx);
  }

  /**
   * 执行 board_clear 领域操作（兼容门面）
   * @deprecated ADR-0030: 生产主链路直接使用 BoardToolsAdapter，此处仅作为向后兼容门面。
   *
   * @param {object} [argsOrParams]
   * @param {any} [maybeExec]
   * @param {any} [maybeCtx]
   * @returns {Promise<object>}
   */
  async executeClear(argsOrParams, maybeExec, maybeCtx) {
    return this._adapter.executeClear(argsOrParams, maybeExec, maybeCtx);
  }

  /**
   * 获取调用方 Agent 在当前工作区内的有效未清理提醒文本（兼容门面）
   * @deprecated ADR-0030: 生产主链路直接使用 BoardToolsAdapter，此处仅作为向后兼容门面。
   *
   * @param {any} agent 调用方 Agent 实例
   * @param {any} [ctx] Cordis 上下文
   * @param {any} [config] 插件配置
   * @returns {string} 格式化提醒文本
   */
  getAuthorReminder(agent, ctx, config) {
    return this._adapter.getAuthorReminder(agent, ctx, config);
  }
}

BoardStore.prototype.resolveCallerContext._isForwarder = true;

export {
  BoardStore as AtomicBoardStore
};
