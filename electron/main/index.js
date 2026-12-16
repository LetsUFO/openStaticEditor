import { app, BrowserWindow, dialog, ipcMain, net, protocol, screen } from 'electron';
import { join, isAbsolute, delimiter, dirname } from 'node:path';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import Module from 'node:module';
import { electronApp, optimizer, is } from '@electron-toolkit/utils';
import { runScriptInWorker, stopScriptWorker } from './scriptHost.mjs';
import {
	createScriptEnv,
	createSystemPaths,
	executeScript,
	resolveScriptPath
} from '../../src/lib/lib';

// 让 custom 下的外部脚本也能 require 到主程序依赖（如 koffi）：
// 打包后脚本位于 resources/custom（app.asar 之外），按自身路径向上找不到 node_modules，
// 这里把依赖目录注册为全局解析路径（NODE_PATH + 重新初始化全局路径）。
//   - dev：项目根 node_modules
//   - 打包后：原生依赖被 asarUnpack 到 app.asar.unpacked/node_modules（真实文件，可 dlopen）
{
	const depsDir = app.isPackaged
		? join(process.resourcesPath, 'app.asar.unpacked', 'node_modules')
		: join(__dirname, '../../node_modules');
	process.env.NODE_PATH = [depsDir, process.env.NODE_PATH].filter(Boolean).join(delimiter);
	Module._initPaths();
}

// 示例：渲染进程可通过 window.api.ping() 调用
ipcMain.handle('ping', () => 'pong');

// 自定义协议：渲染进程用 app-asset://local/?src=<相对路径> 加载 custom 下的图片等静态资源。
// 必须在 app ready 前注册；dev（http 页面）下也能加载本地文件，避免 file:// 被浏览器拦截。
protocol.registerSchemesAsPrivileged([
	{
		scheme: 'app-asset',
		privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
	}
]);

// 系统内置目录：渲染进程解析 fileSrc 里的简写（%download% / %document% / %user%）时使用
const systemPaths = () => createSystemPaths((name) => app.getPath(name));
ipcMain.handle('app:paths', () => systemPaths());

/**
 * 弹出原生文件夹选择对话框，供 useFolderSelect 条目让用户手动选择存档所在目录。
 * 返回选中目录的绝对路径；用户取消则返回空串。
 * @param {string} [defaultPath] 对话框默认打开的目录（通常取该条目已选的 file.filePath）
 */
ipcMain.handle('dialog:openDirectory', async (event, defaultPath) => {
	const win = BrowserWindow.fromWebContents(event.sender);
	const result = await dialog.showOpenDialog(win, {
		properties: ['openDirectory'],
		defaultPath: typeof defaultPath === 'string' && defaultPath ? defaultPath : undefined
	});
	return result.canceled ? '' : result.filePaths[0] || '';
});

// custom/config.json —— 运行（dev）与打包后都要能加载到
const DEFAULT_CONFIG = { name: 'OpenStaticEditor', width: 1000, height: 680 };

// 当前窗口标题（渲染进程加载 config.json 后可动态更新，见 window:setTitle）
let windowTitle = '';

/**
 * custom 目录根路径（config.json 与用户脚本都在这里）。
 * 打包后：extraResources 把 custom 内容复制到 resources 目录（app.asar 之外，便于用户直接改）
 * dev：入口 out/main/index.js，向上两级即项目根
 */
function getCustomDir() {
	return app.isPackaged ? join(process.resourcesPath, 'custom') : join(__dirname, '../../custom');
}

/**
 * 根据 subPath 算出 custom 子目录：'ES2/config.json' → 'ES2/'，undefined → ''
 */
function getBaseSrc(subPath) {
	if (!subPath) return '';
	const idx = subPath.lastIndexOf('/');
	return idx >= 0 ? subPath.slice(0, idx + 1) : '';
}

/**
 * 需要重写的路径字段名（末尾匹配，大小写不敏感）。
 * 只有 key 命中这些关键字的 string 值才会加 baseSrc 前缀。
 */
const PATH_FIELD_SUFFIXES = [
	'script', // getSaveFiles, es2_loadout, es2_saveFile 等脚本路径
	'src', // background.src 图片路径
	'icon' // appIcon 图标
];
function isPathField(key) {
	if (typeof key !== 'string') return false;
	const lower = key.toLowerCase();
	return PATH_FIELD_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * 递归重写 config 对象中的路径字段：
 *   在已知的路径字段（key 以 script/src/icon 结尾）上，
 *   非空、不以 '/' / '%' / data: / blob: / http(s): 开头的值，
 *   前面加上 baseSrc（custom 子目录，如 'ES2/'）。
 *   Everspace2.ico + baseSrc='ES2/' → ES2/Everspace2.ico
 *   getSaveFiles.js + baseSrc='ES2/' → ES2/getSaveFiles.js
 * label、tip 等非路径字段原样保留。
 */
function rewriteCustomPaths(obj, baseSrc) {
	if (!baseSrc) return obj;
	const ABSOLUTE_PREFIXES = ['/', '%', 'data:', 'blob:', 'http:', 'https:'];
	const walk = (value, key) => {
		if (typeof value === 'string') {
			if (!isPathField(key)) return value; // 只重写路径字段
			if (!value || value.startsWith(baseSrc)) return value;
			const isAbsolute = ABSOLUTE_PREFIXES.some((p) => value.startsWith(p));
			return isAbsolute ? value : baseSrc + value;
		}
		if (Array.isArray(value)) return value.map((item) => walk(item, key));
		if (value && typeof value === 'object') {
			const result = {};
			for (const [k, v] of Object.entries(value)) {
				result[k] = walk(v, k);
			}
			return result;
		}
		return value;
	};
	return walk(obj);
}

/**
 * 规范化 config.json 的 ver：统一成「恰好一个 v 前缀」的展示值。
 *   配置里写 '0.1.3' / 'v0.1.3' / 'V0.1.3' → 一律返回 'v0.1.3'；未配置 → 原样返回。
 * 约定：config.json（用户可改区）只写纯 semver，v 是展示细节，由主进程读取时统一补齐。
 * 兼容历史配置已带 v 的写法，也兼容打包后用户手上的旧 custom 目录，避免出现 vv0.1.3。
 * 所有下游（窗口标题 / Pinia store / LoadProject 列表）拿到的 ver 都带 v，无需各自拼接。
 */
function normalizeConfigVer(cfg) {
	const raw = typeof cfg.ver === 'string' ? cfg.ver.trim() : '';
	if (!raw) return cfg;
	return { ...cfg, ver: `v${raw.replace(/^v+/i, '')}` };
}

/**
 * 读取 custom 目录下的 config.json。
 * @param {string} [subPath='config.json'] 相对 custom 目录的子路径（如 'ES2/config.json'）。
 */
function loadConfig(subPath = 'config.json') {
	const files = app.isPackaged
		? [join(getCustomDir(), subPath)]
		: [join(getCustomDir(), subPath), join(process.cwd(), 'custom', subPath)];

	for (const file of files) {
		try {
			const raw = JSON.parse(readFileSync(file, 'utf-8'));
			// 根据子目录重写所有 custom/ 路径，让后续脚本/资源加载直接用正确路径
			const baseSrc = getBaseSrc(subPath);
			return normalizeConfigVer(rewriteCustomPaths({ ...DEFAULT_CONFIG, ...raw }, baseSrc));
		} catch (error) {
			console.warn(`[config] 读取失败，尝试下一个：${file} (${error.message})`);
		}
	}
	console.warn(`[config] 未找到 custom/${subPath}，回退默认配置`);
	return normalizeConfigVer({ ...DEFAULT_CONFIG });
}

// 主进程自身先读顶层 config.json（用于窗口标题 fallback，渲染进程会按需加载子目录）
const config = loadConfig();

// 渲染进程（Pinia store）通过 window.api.getConfig(subPath) 加载指定子目录 config
ipcMain.handle('config:get', (_event, subPath) => loadConfig(subPath));

/**
 * 扫描 custom 下的一级子目录（每个游戏一个），返回目录名列表。
 * 渲染进程根据数量决定：只有 1 个 → 自动加载；多个 → 稍后让用户选择。
 * 子目录内必须存在 config.json，否则视为无效目录，直接忽略。
 */
ipcMain.handle('config:scanSubdirs', () => {
	const customDir = getCustomDir();
	if (!existsSync(customDir)) return [];
	const entries = readdirSync(customDir, { withFileTypes: true });
	return entries
		.filter((e) => e.isDirectory() && existsSync(join(customDir, e.name, 'config.json')))
		.map((e) => e.name);
});

/**
 * 渲染进程加载 config.json 后，按其中的 width / height 调整窗口内容尺寸并重新居中。
 * 窗口创建时开启了 useContentSize，这里需要把内容尺寸换算成外框尺寸，
 * 再用一次 setBounds 同时设置位置和尺寸 —— 避免「先改尺寸、再 center」产生跳变或位置偏差。
 */
ipcMain.handle('window:setSize', (event, width, height) => {
	const win = BrowserWindow.fromWebContents(event.sender);
	if (!win) return;
	if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;

	// 外框尺寸 = 内容尺寸 + 边框/标题栏差值（getBounds 为外框，getContentBounds 为内容区）
	const frame = win.getBounds();
	const content = win.getContentBounds();
	const frameW = Math.round(width) + (frame.width - content.width);
	const frameH = Math.round(height) + (frame.height - content.height);

	// 以窗口当前所在显示器的可用区域（扣除菜单栏/Dock）为基准居中
	const area = screen.getDisplayMatching(frame).workArea;
	win.setBounds(
		{
			x: Math.round(area.x + (area.width - frameW) / 2),
			y: Math.round(area.y + (area.height - frameH) / 2),
			width: frameW,
			height: frameH
		},
		// macOS 支持原生窗口动画；位置和尺寸一次过渡，最终位置精确
		process.platform === 'darwin'
	);
});

/**
 * 渲染进程加载 config.json 后设置窗口标题（name + ver）。
 * 同步更新 windowTitle，避免页面标题事件（page-title-updated）把标题改回旧值。
 */
ipcMain.handle('window:setTitle', (event, title) => {
	const win = BrowserWindow.fromWebContents(event.sender);
	if (!win || typeof title !== 'string' || !title) return;
	windowTitle = title;
	win.setTitle(title);
});

/**
 * 解析 custom 脚本的位置（不 require），返回脚本运行工作目录与脚本绝对路径。
 * 一次性脚本（loadScriptModule）与 switch 脚本（隔离子进程执行）共用此解析逻辑。
 * @param {string} scriptSrc 脚本相对路径（如 'Rustil/loadSaveFile.js'，已由 getConfig 重写）
 *
 * 脚本定位始终从 customRoot 开始（scriptSrc 已带子目录前缀）；
 * customDir（脚本工作目录）直接取脚本自身所在目录，脚本读同级资源用它，
 * 因此不再依赖渲染层传入 baseSrc。
 */
function resolveScriptLocation(scriptSrc) {
	const customRoot = getCustomDir();
	const scriptPath = resolveScriptPath(scriptSrc, {
		customDir: customRoot,
		projectRoot: app.isPackaged ? process.resourcesPath : join(__dirname, '../../'),
		isAbsolute,
		join,
		exists: existsSync
	});
	return { customDir: dirname(scriptPath), scriptPath };
}

/**
 * 定位并加载 custom 目录下的脚本模块（每次清缓存，脚本改动后无需重启应用）。
 */
function loadScriptModule(scriptSrc) {
	const { customDir, scriptPath } = resolveScriptLocation(scriptSrc);
	// require 会缓存模块，脚本修改后需要清缓存才能重新加载
	const resolved = require.resolve(scriptPath);
	delete require.cache[resolved];
	return { customDir, script: require(resolved) };
}

/**
 * 把读取脚本返回的数据裁剪成可持久化的快照：
 * 剥离 Buffer / TypedArray / ArrayBuffer 等二进制工作字段（如 stage 的 _plain），
 * 它们只是给保存脚本写回存档用的，体积可达数十 MB，不属于 store 数据。
 */
function sanitizeSnapshot(value, seen = new WeakSet()) {
	if (value === null || typeof value !== 'object') return value;
	if (Buffer.isBuffer(value)) return { __binary: true, length: value.length };
	if (value instanceof ArrayBuffer) return { __binary: true, length: value.byteLength };
	if (ArrayBuffer.isView(value)) {
		return { __binary: true, length: value.byteLength, type: value.constructor.name };
	}
	if (seen.has(value)) return { __circular: true };
	seen.add(value);
	if (Array.isArray(value)) return value.map((v) => sanitizeSnapshot(v, seen));
	const out = {};
	for (const [k, v] of Object.entries(value)) out[k] = sanitizeSnapshot(v, seen);
	return out;
}

/**
 * 运行读取脚本（readScript），返回解析后的数据。
 * 脚本约定（CommonJS）：
 *   module.exports = function (ctx) {
 *     // ctx.fileSrc       —— config.json 里配置的原始文件路径
 *     // ctx.fileName      —— config.json -> loadFiles[key].fileName，脚本据此定位目标文件
 *     // ctx.filePath      —— 解析后的绝对路径（相对路径按 custom 目录解析）
 *     // ctx.customDir     —— 脚本所在目录绝对路径，方便脚本读取同级其它资源
 *     // ctx.downloadsPath —— 系统下载目录绝对路径
 *     // ctx.documentsPath —— 系统文档目录绝对路径
 *     // return 解析后的数据（同步或 Promise 均可）
 *   }
 * 若脚本直接导出数据（非函数），则原样返回。
 * 原始数据快照由渲染层传入的 originalDataKeyList（config.json -> loadFiles[fileKey]）决定：
 * 任意子项目配了就生效，脚本无需改动；未配 / 空数组 → 不生成文件；
 * 配了 → 只把列表点名的字段写到 _${fileKey}_original.json，并把列表与原始数据挂回 data 供 store 使用。
 */
ipcMain.handle(
	'file:read',
	async (_event, { fileSrc, readScript, fileName, fileKey, originalDataKeyList } = {}) => {
		if (!readScript) throw new Error('未配置 readScript，无法加载读取脚本');

		const { customDir, script } = loadScriptModule(readScript);
		const filePath = fileSrc ? (isAbsolute(fileSrc) ? fileSrc : join(customDir, fileSrc)) : '';

		const data = await executeScript(script, {
			fileSrc,
			fileName,
			filePath,
			...createScriptEnv(customDir, systemPaths())
		});

		// 原始数据 json：字段列表来自 config.json（渲染层传入），任意子项目通用、字段名不写死。
		// 挂回 data 让 store 原有的 useOriginal 判定生效；未配 / 空数组 → 不生成。
		if (data && Array.isArray(originalDataKeyList) && originalDataKeyList.length) {
			data.originalDataKeyList = originalDataKeyList;

			const snapshotPath = join(customDir, `_${fileKey}_original.json`);
			if (existsSync(snapshotPath)) {
				// 快照已固化：以磁盘文件为准，不从当前存档值重算，
				// 保证「使用初始值」始终回到首次加载时的出厂快照。
				data.originalData = JSON.parse(readFileSync(snapshotPath, 'utf8'));
			} else {
				// 首次加载：从当前值生成快照并写盘，之后不再更新
				const snapshot = {};
				for (const key of originalDataKeyList) snapshot[key] = data[key];
				data.originalData = sanitizeSnapshot(snapshot);
				writeFileSync(
					snapshotPath,
					`${JSON.stringify(data.originalData, null, 2)}\n`,
					'utf8'
				);
			}
		}
		return data;
	}
);

/**
 * 运行 custom 目录下的通用脚本（目前用于保存：saveScript 拿表单数据写回存档）。
 * 请求参数：{ scriptSrc, dataKey, filePath, data }，脚本函数收到
 * ctx = { scriptSrc, dataKey, filePath, data, customDir, ... }
 * （下拉选项过滤已移到渲染进程 store 内完成，不再走这里）
 */
ipcMain.handle('script:run', async (_event, payload = {}) => {
	const { scriptSrc, dataKey, filePath, data } = payload;

	if (!scriptSrc) throw new Error('未配置 scriptSrc，无法运行脚本');

	const { customDir, script } = loadScriptModule(scriptSrc);

	return executeScript(script, {
		scriptSrc,
		dataKey,
		filePath,
		data,
		...createScriptEnv(customDir, systemPaths())
	});
});

/**
 * 调用 switch 配置 script 模块里 onFnName/offFnName 指定的方法（每次切换各调用一次）。
 * 开（reload=true）时重新读取脚本文件，关（reload=false）复用开启时加载的实例。
 * 脚本在隔离子进程中执行，卡死只会触发超时结束子进程，不会拖住主进程。
 * 请求参数：{ scriptSrc, method, reload? }
 */
ipcMain.handle('script:invoke', async (_event, payload = {}) => {
	const { scriptSrc, method, reload = true } = payload;
	if (!scriptSrc) throw new Error('未配置 script，无法调用');
	if (!method) throw new Error('未配置 onFnName/offFnName 方法名，无法调用');

	const { customDir, scriptPath } = resolveScriptLocation(scriptSrc);
	if (!existsSync(scriptPath)) throw new Error(`脚本不存在：${scriptPath}`);

	console.log(`[script:invoke] ${method} reload=${reload} -> ${scriptPath}`);
	try {
		await runScriptInWorker({
			scriptPath,
			method,
			reload,
			ctx: { scriptSrc, ...createScriptEnv(customDir, systemPaths()) }
		});
	} catch (error) {
		console.warn(`[script:invoke] ${method} 失败：${error?.message || error}`);
		throw error;
	}
	return { ok: true };
});

function createWindow() {
	// 窗口标题：config.json 的 name + ver（ver 已由 loadConfig 规范化为带 "v"）；
	// 缺省回退 package.json version —— app.getVersion() 返回纯 semver，这里补 "v" 保持展示一致
	const fallbackVer = `v${app.getVersion()}`;
	windowTitle = `${config.name} ${config.ver || fallbackVer}`;

	const mainWindow = new BrowserWindow({
		width: config.width,
		height: config.height,
		title: windowTitle,
		show: false,
		center: true,
		autoHideMenuBar: true,
		webPreferences: {
			preload: join(__dirname, '../preload/index.js'),
			sandbox: false
		},
		useContentSize: true
	});

	mainWindow.on('ready-to-show', () => mainWindow.show());

	// 页面加载后，Electron 会用 HTML 的 <title> 覆盖窗口标题（page-title-updated），
	// 这里阻止该行为，并把标题锁定为 windowTitle。
	const applyWindowTitle = () => {
		if (mainWindow.getTitle() !== windowTitle) mainWindow.setTitle(windowTitle);
	};
	mainWindow.on('page-title-updated', (event) => {
		event.preventDefault();
		applyWindowTitle();
	});
	mainWindow.webContents.on('did-finish-load', applyWindowTitle);

	// 禁止在应用内打开新窗口（安全）
	mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

	if (is.dev && process.env.ELECTRON_RENDERER_URL) {
		mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
	} else {
		mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
	}
}

app.whenReady().then(() => {
	electronApp.setAppUserModelId('com.azrael.openstaticeditor');

	// 路径解析规则与脚本一致：绝对路径直接用；相对路径先找 custom，再回退项目根/resources
	protocol.handle('app-asset', (request) => {
		const src = new URL(request.url).searchParams.get('src') || '';
		if (!src) return new Response('Bad Request', { status: 400 });
		const filePath = resolveScriptPath(src, {
			customDir: getCustomDir(),
			projectRoot: app.isPackaged ? process.resourcesPath : join(__dirname, '../../'),
			isAbsolute,
			join,
			exists: existsSync
		});
		return net.fetch(pathToFileURL(filePath).toString());
	});

	app.on('browser-window-created', (_, window) => {
		optimizer.watchWindowShortcuts(window);
	});

	createWindow();

	app.on('activate', () => {
		if (BrowserWindow.getAllWindows().length === 0) createWindow();
	});
});

app.on('window-all-closed', () => {
	if (process.platform !== 'darwin') app.quit();
});

// 退出时清理脚本子进程，避免残留
app.on('before-quit', () => stopScriptWorker());
