<script setup lang="ts">
import { useConfigStore } from './stores/config';
import { computed, reactive, ref, watch, onMounted, onBeforeMount } from 'vue';
import { storeToRefs } from 'pinia';
import { name as appName, version as pkgVersion } from '../package.json';
import theme, { dark } from './style/theme';
import { cleanScriptError, resolvePathShorthand, splitFileSrcCandidates } from '@renderer/lib/lib';

import { Button, Menu, message } from 'ant-design-vue';
import FormBuilder from './components/FormBuilder.vue';
import LoadFile from './components/LoadFile.vue';
import LoadProject from './components/LoadProject.vue';
import { DownloadOutlined, ReloadOutlined } from '@ant-design/icons-vue';

// package.json 的 version 是纯 semver（0.4.0）；界面展示与初始窗口标题统一带 "v" 前缀，
// 在这里一次性补齐，下面两处使用点（.ver 标签 / setWindowTitle）直接复用。
const uiVersion = `v${pkgVersion}`;

// 把 dark 的 fcLv 系列注入为 CSS 变量 --dark-fcLv*（单一来源 = theme.ts，供 style.scss 使用）
for (const [key, value] of Object.entries(dark)) {
	if (key.startsWith('fcLv')) {
		document.documentElement.style.setProperty(`--dark-${key}`, value as string);
	}
}

// menu 已在 store 里定义（store 负责把 config.json 的 menu 树转成 antd 需要的 items），
const configStore = useConfigStore();
const { menu, loadFiles: needFiles, hasLoadFiles } = storeToRefs(configStore);

/**
 * 只用 menu 推导 openKeys。
 * ItemType 是联合类型且可能为 null，key 的类型是 `Key | undefined`（Key = string | number），
 * 所以分两步收窄：
 *   1. `li?.key` —— 可选链，挡掉 TS18047（'li' is possibly 'null'）
 *   2. `.filter((k): k is string => ...)` —— 类型谓词，把 `(Key | undefined)[]` 收窄成 `string[]`，挡掉 TS2322
 */
interface IState {
	loading: boolean;
	openKey: string[];
	selectedKey: string[];
	activeMenu: any;
}
const state = reactive<IState>({
	loading: false,
	openKey: menu.value.map((li) => li?.key).filter((k): k is string => typeof k === 'string'),
	selectedKey: [],
	activeMenu: {}
});
const activeCategory = computed(() => {
	return state.activeMenu.category || [];
});

// 是否有需要加载的文件：对象级判定——loadFiles 字段缺失或为空对象 {} 时为 false，否则为 true。
// 用于决定是否展示加载页、以及是否展示「重新加载/保存」按钮。单一真相源为 store.hasLoadFiles。
const hasFilesToLoad = hasLoadFiles;

// 多个 custom 子目录时，让用户在 LoadProject 里选择加载哪一个
const projectState = reactive({
	// custom 下扫描到的子目录名列表（由 listCustomDirs 返回）
	dirs: [] as string[],
	// 是否展示项目选择遮罩（仅多目录时为 true）
	show: false
});
// 模板里 <LoadProject :projectDirList="projectList" /> 用的变量名
const projectList = computed(() => projectState.dirs);

// 背景图：config.json -> background.src（也可用 base64）。相对路径（如 custom/xxx.png）
// 交给主进程的 app-asset 协议按 custom -> 项目根/resources 的顺序解析，dev 与打包后都能加载。
// blur / alpha 通过 CSS 变量交给 .root::before，避免直接滤镜/透明度影响页面内容。
const backgroundStyle = computed(() => {
	const background = configStore.config?.background;
	const src = background?.src || background?.base64;
	if (!src) return {};
	const url = /^(?:data:|blob:|http:|https:)/i.test(src)
		? src
		: `app-asset://local/?src=${encodeURIComponent(src)}`;
	return {
		'--app-bg-image': `url("${url}")`,
		'--app-bg-blur': `${background?.blur ?? 0}px`,
		'--app-bg-alpha': `${background?.alpha ?? 1}`
	};
});

// 侧栏图标：config.json -> appIcon。相对路径（主进程已按 custom 子目录重写，如 ES2/Everspace2.ico）
// 同样走 app-asset 协议，dev 与打包后都能加载；base64 / http(s) 直接使用。
const appIconStyle = computed(() => {
	const src = configStore.config?.appIcon;
	if (!src) return {};
	const url = /^(?:data:|blob:|http:|https:)/i.test(src)
		? src
		: `app-asset://local/?src=${encodeURIComponent(src)}`;
	return { backgroundImage: `url("${url}")` };
});

// 第一个叶子菜单项（有 children 就递归取第一个子项）
const firstLeaf = function (items: any[]): any {
	const first = items?.[0];
	if (!first) return null;
	return first.children?.length ? firstLeaf(first.children) : first;
};

// 激活指定菜单项：高亮 + 切换表单内容（等价于用户点击）
const activateMenu = function (item: any) {
	if (!item) return;
	state.activeMenu = item;
	state.selectedKey = typeof item.key === 'string' ? [item.key] : [];
};

// ---- 文件加载（原 LoadFile.vue 内逻辑，挪到父级以便重新加载按钮复用）----
const fileState = reactive({ loaded: false, loading: false });

// fileSrc 系统目录简写（%download% / %document% / %user%），解析规则见 @renderer/lib/lib
// 例如 Windows 存档可写成 `%user%/AppData/Local/ES2/Saved/SaveGames/ufo.sav`
// 替换后得到绝对路径，主进程会直接使用；无简写时原样返回（仍按 custom 目录解析）
const resolveFileSrc = async function (fileSrc: string): Promise<string> {
	if (!fileSrc || !fileSrc.includes('%')) return fileSrc;
	return resolvePathShorthand(fileSrc, await window.api.getPaths());
};

const loadFiles = async function (files: Record<string, any>) {
	fileState.loading = true;
	const setFileData = configStore.setFileData;
	const errors: { key: string; detail: string }[] = [];
	const loadList = Object.keys(files).map(async (key) => {
		const { fileSrc, readScript, fileName } = files[key] || {};
		const candidates = splitFileSrcCandidates(fileSrc);
		if (!candidates.length) {
			errors.push({ key, detail: '未配置 fileSrc' });
			return;
		}

		const attemptErrors: string[] = [];
		for (const candidate of candidates) {
			try {
				// 先解析 fileSrc 里的系统目录简写，再由主进程在 Node 环境中加载脚本并运行，返回解析后的数据
				const filePath = await resolveFileSrc(candidate);
				// loadFiles 来自 storeToRefs，是响应式 Proxy；IPC 结构化克隆不认 Proxy，先摊成纯数组
				const originalKeys = files[key]?.originalDataKeyList;
				const data = await window.api.readFile(filePath, readScript, fileName, key, Array.isArray(originalKeys) ? [...originalKeys] : []);
				// 方案 A：脚本把定位到的真实文件路径放进返回值的 fileSrc，这里回写 store，
				// 同时让保存路径指向该文件（如 z3 的目录 → RPW_DATA.CPK）
				const located = typeof data?.fileSrc === 'string' ? data.fileSrc : '';
				if (located) {
					configStore.setFileSrc(key, located);
				}
				// 只有成功加载的候选路径才存进 store，保存时直接取用
				configStore.setFilePath(key, located || filePath);
				await setFileData(key, data);
				return;
			} catch (err: any) {
				attemptErrors.push(cleanScriptError(err));
			}
		}

		errors.push({ key, detail: attemptErrors.join('\n') });
	});
	await Promise.all(loadList);
	fileState.loading = false;
	if (errors.length) {
		// 单个条目失败时只显示脚本提示原文；多个同时失败才带上条目名区分
		message.error(
			errors.length === 1
				? errors[0].detail
				: `文件加载失败：\n${errors.map((e) => `${e.key}: ${e.detail}`).join('\n')}`
		);
		return false;
	}
	return true;
};

// LoadFile 遮罩的加载按钮：加载全部配置文件，成功后收起遮罩，并默认激活第一个菜单（有子菜单则取第一个子项）
const loadAll = async function () {
	if (await loadFiles(needFiles.value)) {
		fileState.loaded = true;
		activateMenu(firstLeaf(menu.value));
		message.success('文件加载成功！');
	}
};

// 重新加载按钮：只刷新当前分类对应的文件
const reload = async function () {
	const dataKey = state.activeMenu.dataKey;
	const fileCfg = dataKey ? needFiles.value[dataKey] : null;
	if (!fileCfg) {
		message.warning('当前分类未配置文件');
		return;
	}
	if (await loadFiles({ [dataKey]: fileCfg })) {
		message.success('文件加载成功！');
	}
};

// 项目配置加载完成后决定加载页去留，并自然流转到下一步（主编辑界面 + 激活第一个菜单）：
//   - loadFiles 缺失或为空对象 → 跳过加载页，直接激活第一个菜单进入主界面；
//   - 有文件待加载 → 展示加载遮罩，等用户点「加载文件」成功后再由 loadAll 激活菜单。
// 监听 config 引用（每次 loadProject 都会整体替换 config 对象），而不是 hasLoadFiles 布尔值：
// 若监听布尔值，从「无 config」到「loadFiles 为空的 config」时 hasLoadFiles 始终为 false，
// watch 不会重跑，激活菜单的逻辑就落在 config 尚未就绪的时机，导致跳过加载页后主界面空白。
watch(
	() => configStore.config,
	(cfg) => {
		if (!cfg || !Object.keys(cfg).length) return; // config 尚未加载（默认空对象），等 loadProject 完成后再处理
		if (!hasLoadFiles.value) {
			fileState.loaded = true;
			// 与 loadAll 成功后保持一致：无条件激活第一个菜单（覆盖切换项目时残留的旧选中项）
			activateMenu(firstLeaf(menu.value));
		} else {
			fileState.loaded = false;
		}
	},
	{ immediate: true }
);

const $FormBuilder = ref();

/**
 * @param saveCfg config.json 里的 { needFileKey, saveScript }
 * 表单直接绑定 store.fileData[dataKey]，所以这里拿到的就是改完的完整数据。
 */
const save = async function (saveCfg: any = {}) {
	const formData = ($FormBuilder.value as any)?.getFormData?.() || {};
	if (!saveCfg.saveScript) {
		message.warning('该分类未配置保存脚本（config.json -> saveScript.saveScript）');
		return;
	}
	state.loading = true;
	try {
		// IPC 走结构化克隆，无法传递函数（functionTextList 注入的 skillFilter 等），
		// 先做一次 JSON 往返，只保留可序列化的纯数据
		const data = JSON.parse(JSON.stringify(formData));

		// 写回目标 = 该分类 loadFiles 已解析好的存档绝对路径（存于 store.filePaths）
		const filePath = saveCfg.needFileKey
			? configStore.filePaths[saveCfg.needFileKey] || ''
			: '';

		await window.api.runScript({
			scriptSrc: saveCfg.saveScript,
			dataKey: saveCfg.needFileKey,
			filePath,
			data
		});
		message.success('保存成功！');
	} catch (error: any) {
		message.error(`保存失败：${cleanScriptError(error)}`);
	} finally {
		state.loading = false;
	}
};

// 加载指定 custom 子目录的 config.json，并按其配置调整窗口尺寸/标题、展开菜单。
// 单目录自动加载 与 LoadProject 选中后加载 共用此函数。
const loadProject = async function (dir: string) {
	const subPath = `${dir}/config.json`;
	const baseSrc = `${dir}/`;
	configStore.setBaseSrc(baseSrc);
	await configStore.load(subPath);
	// 按本次加载的 config.json 的 width / height 调整窗口尺寸
	const cfg = configStore.config;
	if (cfg?.width && cfg?.height) {
		await window.api.setWindowSize(cfg.width, cfg.height);
	}
	// 窗口标题 = config.json 的 name + ' ' + ver（ver 已由主进程 loadConfig 补 "v" 前缀）
	if (cfg?.name) {
		await window.api.setWindowTitle(`${cfg.name} ${cfg.ver}`.trim());
	}
	state.openKey = menu.value
		.map((li) => li?.key)
		.filter((k): k is string => typeof k === 'string');
};

// LoadProject 选中某个项目后：关闭选择遮罩并加载该项目
const onSelectProject = async function (dir: string) {
	projectState.show = false;
	await loadProject(dir);
};

onBeforeMount(() => {
	// 把 theme.ts 默认导出（light）的颜色注入为 CSS 变量（直接以 key 命名，如 --primary），
	// 供 scss 直接使用 var(--primary)，与 Tailwind 工具类共用同一份色值。
	for (const [key, value] of Object.entries(theme)) {
		document.documentElement.style.setProperty(`--color-${key}`, value as string);
	}
});
onMounted(async () => {
	// 初始窗口标题：package.json 的 name + version（尚未选中任何项目时显示）
	// 选中项目后由 loadProject 覆盖为对应 config.json 的 name + ver
	await window.api.setWindowTitle(`${appName} ${uiVersion}`.trim());
	// 先扫描 custom 下的子目录，根据数量决定加载策略
	try {
		const dirs = await window.api.listCustomDirs();
		if (dirs.length === 1) {
			// 只有 1 个子目录 → 自动加载
			await loadProject(dirs[0]);
		} else if (dirs.length > 1) {
			// 多个子目录 → 展示 LoadProject 让用户选择
			projectState.dirs = dirs;
			projectState.show = true;
		}
	} catch (error) {
		console.error('[App] 扫描 custom 子目录失败：', error);
	}
});
</script>

<template>
	<div class="root h-full" :style="backgroundStyle">
		<LoadProject
			v-if="projectState.show"
			:projectDirList="projectList"
			@select="onSelectProject"
		/>
		<LoadFile
			v-if="configStore.baseSrc && hasFilesToLoad"
			:loading="fileState.loading"
			:loaded="fileState.loaded"
			@loadFiles="loadAll"
		/>
		<div v-if="configStore.baseSrc" class="flex justify-start h-full">
			<aside class="side flex flex-col w-[10rem]">
				<div
					class="h-[10rem] bg-contain bg-center bg-no-repeat"
					:style="appIconStyle"
				></div>
				<div class="menu flex-1 overflow-y-auto">
					<Menu
						v-model:open-keys="state.openKey"
						v-model:selected-keys="state.selectedKey"
						:theme="'dark'"
						:items="menu"
						:mode="'inline'"
						class="relative select-none h-full"
						@select="
							({ item }) => {
								state.activeMenu = item;
							}
						"
					></Menu>
					<div class="ver select-none">
						UI:{{ uiVersion }}<br />main:{{ configStore.config?.ver }}
					</div>
				</div>
			</aside>
			<div class="content flex-1 h-full overflow-y-auto">
				<FormBuilder
					:config="activeCategory"
					:dataKey="state.activeMenu.dataKey"
					ref="$FormBuilder"
				/>
				<div class="absolute bottom-4 right-6">
					<Button v-if="hasFilesToLoad" :loading="fileState.loading" @click="reload()">
						<ReloadOutlined />重新加载</Button
					>
					<Button
						v-if="state.activeMenu?.category?.length && hasFilesToLoad"
						class="ml-4"
						:type="'primary'"
						:loading="state.loading"
						@click="save(state.activeMenu.saveScript)"
					>
						<DownloadOutlined />保存</Button
					>
				</div>
			</div>
		</div>
	</div>
</template>

<style lang="scss" scoped>
.root {
	position: relative;
	isolation: isolate;
	aside {
		position: relative;
		// 建立层叠上下文，让下面 z-index:-1 的黑色遮罩落在 aside 背景之上、内容之下
		isolation: isolate;
		// --color-primary 是完整颜色值（var(--ant-primary-color, #1677ff)），
		// 不能写 rgba(var(--x), .8)（那要求 x 是 "R,G,B" 分量），改用 color-mix 混透明度
		background-color: color-mix(in srgb, var(--color-primary) 80%, transparent);
		&::after {
			content: '';
			width: 100%;
			height: 100%;
			background-color: rgba(0, 0, 0, 0.8);
			position: absolute;
			left: 0;
			top: 0;
			pointer-events: none;
			z-index: -1;
		}
	}
	// 背景单独放在伪元素上：blur / alpha 只作用于背景，不影响页面内容
	&::before {
		content: '';
		position: fixed;
		// 向外扩出模糊半径，避免边缘露出透明缝
		inset: calc(-2 * var(--app-bg-blur, 0px));
		z-index: -1;
		background: var(--app-bg-image) no-repeat center / cover;
		filter: blur(var(--app-bg-blur, 0px));
		opacity: var(--app-bg-alpha, 0.2);
	}
	.ver {
		position: absolute;
		z-index: 1;
		bottom: 0.5rem;
		left: 0.5rem;
		// theme.ts -> dark.fcLv3（启动时已注入为 CSS 变量，见 style.scss 的 .dark-fcLv*）
		color: var(--dark-fcLv1);
	}
}
.content {
	//底下多一点留白
	&::after {
		content: '';
		display: block;
		height: 3rem;
	}
}
</style>
