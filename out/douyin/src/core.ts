/**
 * 各个入口（index.ts、probe.ts）共用的基础设施：配置、运行目录与日志、
 * 连接与断开、标签页定位、页面探查。
 */
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  localBrowser,
  Stagehand,
  type Page,
  type StagehandBrowser,
} from "@browserbasehq/stagehand";
import { ROOT } from "./env.js";
import { createGlmGenerate, type GlmExchange, type GlmStats } from "./glm.js";
import { chromeMajorVersion, chromeVersion, listTargets, type CdpTarget } from "./upload.js";
import { isTaskPageUrl, TASK } from "./task.js";

export { ROOT };

export const CDP_HTTP = process.env.CHROME_CDP_URL ?? "http://127.0.0.1:9223";
const MIN_CHROME_MAJOR = 137;

/**
 * 页面选择器，来自对真实页面的侦察（npm run recon、npm run dump）。
 * 抖音的样式类名带随机后缀，会随版本变化，所以尽量用稳定的属性和文字。
 */
export const SELECTORS = {
  /** 接受视频的文件选择框：发布视频页是它，作品编辑页的「重新上传」也是它 */
  videoInput: 'input[type="file"][accept*="video"]',
  /** 作品标题输入框 */
  titleInput: 'input[placeholder="填写作品标题，为作品获得更多流量"]',
  /** 作品简介编辑框 */
  summaryEditor: '[contenteditable="true"]',
  /** 「暂存离开」：存为草稿并离开编辑页。必须精确命中，旁边就是「发布」 */
  saveDraftButton: 'xpath=//button[normalize-space()="暂存离开"]',
  /**
   * 「发布」按钮。这个选择器只用来把它从模型看到的页面结构里去掉（ignoreLocators），
   * 任何地方都不要点击它。
   */
  publishButton: 'xpath=//button[normalize-space()="发布"]',
  /** 封面编辑器里的「上传封面」按钮区域 */
  coverUploadTile: 'div[class*="selectArea"] div.semi-upload',
  /** 封面编辑器底部「设置竖封面」按钮（上方标签页有同名文字，所以限定 button） */
  coverVerticalButton: 'xpath=//button[normalize-space()="设置竖封面"]',
  /** 封面编辑器底部「完成」按钮，横竖封面都设置后才可点 */
  coverDoneButton: 'xpath=//button[normalize-space()="完成" and not(@disabled)]',
  /** 弹窗里可点击的「确定」按钮 */
  confirmButton: 'xpath=//button[normalize-space()="确定" and not(@disabled)]',
} as const;

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export { sleep, TASK };

// ---------- 运行目录与日志 ----------

export type Run = {
  /** 本次运行的目录，日志、截图、模型请求记录都在这里 */
  dir: string;
  log(line: string): void;
  saveExchange(exchange: GlmExchange): void;
  shot(page: Page, name: string): Promise<string>;
};

export function initRun(mode: string): Run {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = path.join(ROOT, "runs", `${stamp}-${mode}`);
  fs.mkdirSync(path.join(dir, "llm"), { recursive: true });
  const logPath = path.join(dir, "run.log");
  let exchangeCount = 0;

  return {
    dir,
    log(line: string): void {
      const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
      const entry = `[${time}] ${line}`;
      fs.appendFileSync(logPath, `${entry}\n`);
      console.log(entry);
    },
    saveExchange(exchange: GlmExchange): void {
      exchangeCount += 1;
      fs.writeFileSync(
        path.join(dir, "llm", `${String(exchangeCount).padStart(3, "0")}.json`),
        JSON.stringify(
          {
            status: exchange.status,
            durationMs: exchange.durationMs,
            request: exchange.messages,
            extra: exchange.extra,
            response: exchange.raw,
          },
          null,
          2,
        ),
      );
    },
    async shot(page: Page, name: string): Promise<string> {
      const file = path.join(dir, `${name}.png`);
      await page.screenshot({ path: file });
      return file;
    },
  };
}

// ---------- 连接与断开 ----------

export type Session = {
  run: Run;
  browser: StagehandBrowser;
  stagehand: Stagehand;
  stats: GlmStats;
};

export async function connect(run: Run): Promise<Session> {
  const version = await chromeVersion(CDP_HTTP);
  const major = chromeMajorVersion(version);
  run.log(`已连上 Chrome：${version.Browser}`);
  if (major < MIN_CHROME_MAJOR) {
    throw new Error(`需要 Chrome ${MIN_CHROME_MAJOR} 或更高版本，当前是 ${major}`);
  }

  const apiKey = process.env.ZHIPU_API_KEY;
  if (!apiKey) {
    throw new Error("没有找到 ZHIPU_API_KEY：请在环境变量或 out/douyin/.env 里设置");
  }
  const thinkingEnv = process.env.ZHIPU_THINKING;
  const thinking = thinkingEnv === "enabled" || thinkingEnv === "disabled" ? thinkingEnv : undefined;

  const glm = createGlmGenerate({
    apiKey,
    baseUrl: process.env.ZHIPU_API_BASE,
    model: process.env.ZHIPU_MODEL,
    thinking,
    log: run.log,
    onExchange: run.saveExchange,
  });

  const browser = await localBrowser.connect({ cdpUrl: CDP_HTTP });
  const stagehandLog = path.join(run.dir, "stagehand.log");
  const stagehand = await Stagehand.create({
    browser,
    model: { generate: glm.generate },
    logging: {
      // debug 级别会记录每一条网络请求（含 cookie），默认不落盘；排查连接问题时再临时打开
      level: "info",
      onLog: (entry) => {
        fs.appendFileSync(stagehandLog, `${JSON.stringify(entry)}\n`);
      },
    },
  });
  return { run, browser, stagehand, stats: glm.stats };
}

/** 只断开连接，不关闭浏览器：browser.close() 会把用户的 Chrome 一起关掉。 */
export async function disconnect(session: Session | undefined): Promise<void> {
  if (!session) return;
  try {
    await session.stagehand.close();
  } catch (error) {
    session.run.log(`释放 Stagehand 实例时出错（忽略）：${errorText(error)}`);
  }
  try {
    await session.browser.disconnect();
    session.run.log("已断开与 Chrome 的连接，浏览器保持打开");
  } catch (error) {
    session.run.log(`断开连接时出错：${errorText(error)}`);
  }
}

export function logModelUsage(session: Session): void {
  session.run.log(
    `模型调用 ${session.stats.calls} 次（重试 ${session.stats.retries} 次），` +
      `输入 ${session.stats.inputTokens} tokens，输出 ${session.stats.outputTokens} tokens`,
  );
}

// ---------- 标签页定位 ----------

/** Chrome 里所有属于这个任务的标签页：停在发布视频页，或上传后的作品编辑页 */
export async function taskTabs(): Promise<CdpTarget[]> {
  return (await listTargets(CDP_HTTP)).filter(
    (target) => target.type === "page" && isTaskPageUrl(target.url),
  );
}

export type Tab = { page: Page; targetId: string };

/** 新开一个标签页并找出它对应的调试目标 */
export async function openTab(session: Session, url: string): Promise<Tab> {
  const before = new Set((await listTargets(CDP_HTTP)).map((target) => target.id));
  const page = await session.browser.context.newPage(url);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const created = (await listTargets(CDP_HTTP)).find(
      (target) => target.type === "page" && !before.has(target.id),
    );
    if (created) return { page, targetId: created.id };
    await sleep(200);
  }
  throw new Error(`没找到新标签页（${url}）对应的调试目标`);
}

/** 接到已经打开的任务标签页上（从中途步骤继续时用） */
export async function attachTaskTab(session: Session): Promise<Tab> {
  return attachTabWhere(session, (url) => isTaskPageUrl(url), "任务标签页（发布视频页或作品编辑页）");
}

/** 接到第一个地址满足条件的标签页上 */
export async function attachTabWhere(
  session: Session,
  predicate: (url: string) => boolean,
  description: string,
): Promise<Tab> {
  const matches = (await listTargets(CDP_HTTP)).filter(
    (target) => target.type === "page" && predicate(target.url),
  );
  const target = matches[0];
  if (!target) {
    throw new Error(`没有找到已打开的${description}，无法继续`);
  }
  if (matches.length > 1) {
    session.run.log(`注意：有 ${matches.length} 个${description}，使用第一个（${target.url}）`);
  }
  for (const candidate of await session.browser.context.pages()) {
    if (predicate(await candidate.url())) {
      return { page: candidate, targetId: target.id };
    }
  }
  throw new Error(`Chrome 里有${description}，但 Stagehand 没有列出它`);
}

// ---------- 页面探查 ----------

type ElementInfo = {
  tag: string;
  id?: string;
  type?: string;
  accept?: string;
  multiple?: boolean;
  placeholder?: string;
  classes?: string;
  text?: string;
  visible: boolean;
  box: { x: number; y: number; w: number; h: number };
};

export type PageStructure = {
  url: string;
  title: string;
  fileInputs: ElementInfo[];
  textInputs: ElementInfo[];
  editors: ElementInfo[];
  iframes: Array<ElementInfo & { src: string }>;
  buttons: ElementInfo[];
  pageText: string;
};

/**
 * 在网页里执行的结构导出脚本。必须写成字符串：tsx 会给内联函数注入 __name
 * 辅助调用，函数被序列化发到网页后就报 "__name is not defined"。
 */
const STRUCTURE_SCRIPT = `(() => {
  const describe = (element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      tag: element.tagName.toLowerCase(),
      id: element.id || undefined,
      type: element.type || undefined,
      accept: element.accept || undefined,
      multiple: element.multiple || undefined,
      placeholder:
        element.getAttribute("placeholder") ??
        element.getAttribute("data-placeholder") ??
        element.getAttribute("aria-label") ??
        undefined,
      classes: typeof element.className === "string" ? element.className.slice(0, 120) : undefined,
      text: (element.textContent ?? "").replace(/\\s+/g, " ").trim().slice(0, 60) || undefined,
      visible: rect.width > 0 && rect.height > 0 && style.visibility !== "hidden",
      box: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
    };
  };
  return {
    url: location.href,
    title: document.title,
    fileInputs: Array.from(document.querySelectorAll('input[type="file"]')).map(describe),
    textInputs: Array.from(document.querySelectorAll('input:not([type="file"]):not([type="hidden"])')).map(describe),
    editors: Array.from(document.querySelectorAll('[contenteditable="true"]')).map(describe),
    iframes: Array.from(document.querySelectorAll("iframe")).map((frame) => ({
      src: frame.src.slice(0, 120),
      ...describe(frame),
    })),
    buttons: Array.from(document.querySelectorAll('button, [role="button"]'))
      .map(describe)
      .filter((item) => item.visible),
    pageText: (document.body.innerText ?? "").slice(0, 8000),
  };
})()`;

/** 导出页面结构（截图、文件框、编辑框、按钮、无障碍树），不做任何点击 */
export async function dumpPage(session: Session, page: Page, prefix: string): Promise<void> {
  const { run } = session;
  await run.shot(page, `${prefix}-screenshot`);
  const structure = await page.evaluate<PageStructure>(STRUCTURE_SCRIPT);
  fs.writeFileSync(path.join(run.dir, `${prefix}-structure.json`), JSON.stringify(structure, null, 2));
  const snapshot = await page.snapshot();
  fs.writeFileSync(path.join(run.dir, `${prefix}-snapshot.json`), JSON.stringify(snapshot, null, 2));
  run.log(
    `已导出 ${prefix}：${structure.fileInputs.length} 个文件框，${structure.editors.length} 个编辑框，` +
      `${structure.buttons.length} 个可见按钮，${structure.iframes.length} 个 iframe`,
  );
}

export async function pageText(page: Page): Promise<string> {
  return page.evaluate(() => (document.body.innerText ?? "").slice(0, 20000));
}

/** 轮询页面文本，直到 done 返回 true；出现 failed 文案则立即报错 */
export async function waitPageText(
  page: Page,
  options: {
    label: string;
    done: (text: string) => boolean;
    failed?: RegExp;
    timeoutMs: number;
  },
  log: (line: string) => void = () => undefined,
): Promise<void> {
  const started = Date.now();
  let lastProgress = "";
  while (Date.now() - started < options.timeoutMs) {
    const text = await pageText(page);
    if (options.failed?.test(text)) {
      throw new Error(`${options.label}：页面出现失败提示`);
    }
    if (options.done(text)) {
      log(`${options.label}：完成，用时 ${Math.round((Date.now() - started) / 1000)} 秒`);
      return;
    }
    const percent = /(\d{1,3})%/.exec(text)?.[1];
    const progress = percent === undefined ? "" : ` ${percent}%`;
    if (progress !== lastProgress) {
      lastProgress = progress;
      log(`${options.label}：进行中${progress}`);
    }
    await sleep(3_000);
  }
  throw new Error(`${options.label}：等待超时（${Math.round(options.timeoutMs / 60000)} 分钟）`);
}

/** 等页面文本满足条件，超时返回 false */
export async function waitUntilText(
  page: Page,
  predicate: (text: string) => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate(await pageText(page))) return true;
    await sleep(1_000);
  }
  return false;
}

export function assertLoggedIn(page: Page, text: string): void {
  const uploadUi = /上传视频|点击上传|拖拽|发布作品/.test(text);
  const loginUi = /扫码登录|登录后可|请先登录/.test(text);
  if (loginUi && !uploadUi) {
    throw new Error("当前 Chrome 没有登录抖音创作者中心：请在这个 Chrome 里扫码登录后重新运行");
  }
}

/** 等一个选择器出现；超时返回 false */
export async function waitFor(page: Page, selector: string, timeoutMs: number): Promise<boolean> {
  return page.waitForSelector(selector, { state: "attached", timeout: timeoutMs });
}

/** 等一个定位器匹配到至少一个元素；超时返回 false */
export async function waitLocator(locator: { count(): Promise<number> }, timeoutMs: number): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if ((await locator.count()) > 0) return true;
    await sleep(500);
  }
  return false;
}

export type CoverInfo = {
  label: string;
  width: number;
  height: number;
  /** 缩略图上还盖着「选择封面」字样：说明这一项没有设置封面 */
  placeholder: boolean;
};

/**
 * 横竖封面是否都已设置。
 * 没设置时，缩略图的位置也会放一张视频截图（有图片、有尺寸），上面盖着「选择封面」字样，
 * 所以不能只看有没有图片。
 */
export const allCoversSet = (covers: CoverInfo[]): boolean =>
  covers.length >= 2 &&
  covers.every((cover) => {
    if (cover.placeholder || cover.width === 0 || cover.height === 0) return false;
    // 点「完成」后缩略图会先换成一张过渡用的视频截图（横竖都是 1280x720），再换成真正的封面。
    // 真正的封面横的是横图、竖的是竖图，用方向把过渡状态排除掉。
    return cover.label.includes("竖") ? cover.height > cover.width : cover.width > cover.height;
  });

/**
 * 读取作品编辑页「设置封面」里横、竖封面的缩略图尺寸；没有设置封面时 placeholder 为 true。
 * 同样必须写成字符串，原因见 STRUCTURE_SCRIPT。
 */
const COVERS_SCRIPT = `(() =>
  Array.from(document.querySelectorAll('div[class*="cover-tip"]'))
    .filter((e) => e.children.length === 0)
    .map((e) => {
      const thumb = e.parentElement ? e.parentElement.previousElementSibling : null;
      const img = thumb ? thumb.querySelector("img") : null;
      return {
        label: (e.textContent || "").trim(),
        width: img ? img.naturalWidth : 0,
        height: img ? img.naturalHeight : 0,
        placeholder: !!thumb && (thumb.innerText || "").includes("选择封面"),
      };
    })
)()`;

export async function readCovers(page: Page): Promise<CoverInfo[]> {
  return page.evaluate<CoverInfo[]>(COVERS_SCRIPT);
}
