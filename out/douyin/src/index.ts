/**
 * 入口：连接本地 Chrome，在抖音创作者中心上传视频并存为草稿（不发布）。
 *
 *   npm run smoke            连接 + 一次模型调用，验证环境
 *   npm run recon            侦察：打开上传页导出结构和截图，不上传不点击
 *   npm run dump             对已打开的任务标签页导出结构和截图
 *   npm start                完整流程
 *   npm start -- --from 4    从第 4 步继续（任务标签页要保持打开）
 *   npm start -- --until 3   做完第 3 步就停
 */
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "@browserbasehq/stagehand";
import { z } from "zod/v4";
import {
  allCoversSet,
  assertLoggedIn,
  attachTaskTab,
  CDP_HTTP,
  connect,
  disconnect,
  dumpPage,
  errorText,
  initRun,
  logModelUsage,
  openTab,
  pageText,
  readCovers,
  SELECTORS,
  TASK,
  taskTabs,
  waitFor,
  waitLocator,
  waitPageText,
  type Session,
  type Tab,
} from "./core.js";
import { closeTargets, setFileInputFiles, uploadViaFileChooser } from "./upload.js";
import { FORM_CHECK_PROMPT, FormCheck } from "./formcheck.js";

type Mode = "smoke" | "recon" | "dump" | "run";

type Args = { mode: Mode; from?: number; until?: number };

function parseArgs(argv: string[]): Args {
  const mode: Mode = argv.includes("--smoke")
    ? "smoke"
    : argv.includes("--recon")
      ? "recon"
      : argv.includes("--dump")
        ? "dump"
        : "run";
  const numberAfter = (flag: string): number | undefined => {
    const index = argv.indexOf(flag);
    if (index < 0) return undefined;
    const value = Number(argv[index + 1]);
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`${flag} 后面要跟一个正整数步骤号`);
    }
    return value;
  };
  return { mode, from: numberAfter("--from"), until: numberAfter("--until") };
}

const args = parseArgs(process.argv.slice(2));
const run = initRun(args.mode);

type Ctx = { session: Session; page: Page; targetId: string };

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 合集下拉框选中后显示「合集名 共N个作品」 */
function collectionSelected(text: string): boolean {
  return new RegExp(`${escapeRegExp(TASK.collection)}\\s*共\\d+个作品`).test(text);
}

/**
 * 通过「点击上传按钮 → 拦住文件选择框 → 交出文件路径」的方式上传封面。
 * 直接给隐藏文件框赋值在这个编辑器里不生效，必须走页面自己的点击逻辑。
 */
async function uploadCover(ctx: Ctx, file: string, label: string): Promise<void> {
  await uploadViaFileChooser({
    cdpHttp: CDP_HTTP,
    targetId: ctx.targetId,
    files: [file],
    trigger: async () => {
      await ctx.page.locator(SELECTORS.coverUploadTile).first().click();
    },
  });
  run.log(`已选择${label}：${path.basename(file)}，等待页面处理`);
  await sleep(6_000);
}

/** 保存前让模型把表单内容读一遍，和任务要求逐项核对 */
async function verifyFormWithModel(ctx: Ctx): Promise<void> {
  const { data } = await ctx.session.stagehand.extract(FORM_CHECK_PROMPT, FormCheck, { page: ctx.page });
  run.log(
    `模型核对：标题「${data.title}」 简介「${data.summary}」 合集「${data.collection}」 自主声明「${data.declaration}」 → ${
      data.consistent ? "一致" : `不一致：${data.note}`
    }`,
  );
  if (!data.consistent) {
    throw new Error(`保存前的模型核对未通过：${data.note}`);
  }
}

/** 回到发布视频页面即为完成；之后不再做任何点击 */
async function backOnUploadPage(page: Page): Promise<boolean> {
  return (await page.url()).startsWith(TASK.uploadPageUrl);
}

const steps: Array<{ n: number; name: string; run: (ctx: Ctx) => Promise<void> }> = [
  {
    n: 1,
    name: "打开上传页",
    run: async ({ page }) => {
      await page.goto(TASK.uploadPageUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
      // 页面是异步渲染的，会先显示「加载中」：文件选择框出现才算准备好
      if (!(await waitFor(page, SELECTORS.videoInput, 60_000))) {
        throw new Error(`等待文件选择框（${SELECTORS.videoInput}）出现超时`);
      }
      assertLoggedIn(page, await pageText(page));
      const url = await page.url();
      if (!url.startsWith("https://creator.douyin.com/")) {
        throw new Error(`打开后不在创作者中心内，当前地址：${url}`);
      }
      run.log(`已打开发布视频页面：${url}`);
    },
  },
  {
    n: 2,
    name: "上传视频",
    run: async ({ page, targetId }) => {
      if (!(await waitFor(page, SELECTORS.videoInput, 30_000))) {
        throw new Error(`页面上没有出现文件选择框（${SELECTORS.videoInput}）`);
      }
      const picked = await setFileInputFiles({
        cdpHttp: CDP_HTTP,
        targetId,
        selector: SELECTORS.videoInput,
        files: [TASK.video],
      });
      run.log(
        `已把视频交给文件框：${picked.map((file) => `${file.name}（${(file.size / 1048576).toFixed(1)} MB）`).join("，")}`,
      );
      if (picked.length === 0) throw new Error("文件框里没有文件，上传没有开始");
      // 页面如果弹出需要处理的提示，上传不会开始：先在一小段时间内确认上传真的开始了，再去长等
      await waitPageText(
        page,
        {
          label: "等待上传开始",
          done: (text) => /上传成功|\d{1,3}%/.test(text),
          failed: /上传失败|视频上传出错/,
          timeoutMs: 90_000,
        },
        run.log,
      );
      await waitPageText(
        page,
        {
          label: "视频上传",
          done: (text) => /上传成功/.test(text),
          failed: /上传失败|视频上传出错/,
          timeoutMs: 30 * 60_000,
        },
        run.log,
      );
      // 上传完成后页面跳到作品编辑页，等编辑表单渲染出来
      if (!(await waitFor(page, SELECTORS.titleInput, 60_000))) {
        throw new Error("视频已上传，但作品编辑表单没有出现");
      }
      await sleep(2_000);
    },
  },
  {
    n: 3,
    name: "填写标题和简介",
    run: async ({ page }) => {
      const title = page.locator(SELECTORS.titleInput).first();
      if ((await title.count()) === 0) throw new Error("没有找到作品标题输入框");
      if ((await title.inputValue()) !== TASK.title) {
        await title.fill(TASK.title);
      }

      const summary = page.locator(SELECTORS.summaryEditor).first();
      if ((await summary.count()) === 0) throw new Error("没有找到作品简介编辑框");
      if (!(await summary.innerText()).includes(TASK.subtitle)) {
        await summary.click();
        await page.type(TASK.subtitle);
      }
      await sleep(800);

      const titleValue = await title.inputValue();
      const summaryText = await summary.innerText();
      run.log(`作品标题：${JSON.stringify(titleValue)}；作品简介：${JSON.stringify(summaryText)}`);
      if (!titleValue.includes(TASK.title)) throw new Error("作品标题没有按预期填入");
      if (!summaryText.includes(TASK.subtitle)) throw new Error("作品简介没有按预期填入");
    },
  },
  {
    n: 4,
    name: "添加合集",
    run: async ({ page }) => {
      if (collectionSelected(await pageText(page))) {
        run.log(`合集「${TASK.collection}」已经选中，跳过`);
        return;
      }
      const trigger = page.getByText("请选择合集", { exact: true }).first();
      if ((await trigger.count()) === 0) throw new Error("没有找到「请选择合集」");
      await trigger.click();

      const option = page.getByText(TASK.collection, { exact: true }).first();
      if (!(await waitLocator(option, 10_000))) {
        throw new Error(`合集列表里没有找到「${TASK.collection}」`);
      }
      await option.click();
      await sleep(1_000);

      if (!collectionSelected(await pageText(page))) {
        throw new Error(`点击后合集没有显示为「${TASK.collection}」`);
      }
      run.log(`已选择合集「${TASK.collection}」`);
    },
  },
  {
    n: 5,
    name: "自主声明",
    run: async ({ page }) => {
      let text = await pageText(page);
      if (text.includes(TASK.declaration) && !text.includes("请选择自主声明")) {
        run.log(`自主声明已经是「${TASK.declaration}」，跳过`);
        return;
      }
      const trigger = page.getByText("请选择自主声明", { exact: true }).first();
      if ((await trigger.count()) === 0) throw new Error("没有找到「请选择自主声明」");
      await trigger.click();

      const option = page.getByText(TASK.declaration, { exact: true }).first();
      if (!(await waitLocator(option, 10_000))) {
        throw new Error(`自主声明弹窗里没有找到「${TASK.declaration}」`);
      }
      await option.click();
      await sleep(800);

      const confirm = page.locator(SELECTORS.confirmButton).first();
      if (!(await waitLocator(confirm, 10_000))) {
        throw new Error("自主声明弹窗里的「确定」按钮不可点击");
      }
      await confirm.click();
      await sleep(1_500);

      text = await pageText(page);
      if (!text.includes(TASK.declaration) || text.includes("请选择自主声明")) {
        throw new Error(`自主声明没有显示为「${TASK.declaration}」`);
      }
      run.log(`自主声明已选「${TASK.declaration}」`);
    },
  },
  {
    n: 6,
    name: "设置封面",
    run: async (ctx) => {
      const { page, session } = ctx;
      let covers = await readCovers(page);
      if (allCoversSet(covers)) {
        run.log(`横竖封面都已设置（${covers.map((c) => `${c.label} ${c.width}x${c.height}`).join("，")}），跳过`);
        return;
      }

      // 第一个「选择封面」是横封面，从这里打开封面编辑器
      const slot = page.getByText("选择封面", { exact: true }).first();
      if ((await slot.count()) === 0) throw new Error("没有找到「选择封面」入口");
      await slot.click();
      const tile = page.locator(SELECTORS.coverUploadTile).first();
      if (!(await waitLocator(tile, 20_000))) throw new Error("封面编辑器没有打开");
      await sleep(2_000);

      await uploadCover(ctx, TASK.coverHorizontal, "横封面");
      // 切到竖封面时抖音会把横封面同步过去，再上传专门的竖封面替换它
      await page.locator(SELECTORS.coverVerticalButton).first().click();
      await sleep(2_000);
      await uploadCover(ctx, TASK.coverVertical, "竖封面");

      const done = page.locator(SELECTORS.coverDoneButton).first();
      if (!(await waitLocator(done, 60_000))) {
        throw new Error("两个封面都上传后，「完成」按钮仍然不可点击");
      }
      await session.run.shot(page, "06-设置封面-编辑器");
      await done.click();

      // 点「完成」后页面才把两张封面上传到服务器，缩略图要等一会儿
      const started = Date.now();
      while (Date.now() - started < 90_000) {
        covers = await readCovers(page);
        if (allCoversSet(covers)) break;
        await sleep(2_000);
      }
      run.log(`封面缩略图：${covers.map((c) => `${c.label} ${c.width}x${c.height}`).join("，") || "无"}`);
      if (!allCoversSet(covers)) throw new Error("横竖封面没有都设置成功");
    },
  },
  {
    n: 7,
    name: "暂存草稿",
    run: async (ctx) => {
      const { page, session } = ctx;
      await verifyFormWithModel(ctx);

      // 「暂存离开」旁边就是「发布」，所以精确定位按钮，不交给模型
      const button = page.locator(SELECTORS.saveDraftButton).first();
      if ((await button.count()) === 0) throw new Error("没有找到「暂存离开」按钮");
      await session.run.shot(page, "07-暂存草稿-before");
      await button.click();

      if (await backOnUploadPage(page)) {
        run.log("已回到发布视频页面");
        return;
      }
      // 可能出现确认弹窗：只点明确的确认类按钮，绝不碰「继续编辑」和「发布」
      await sleep(2_000);
      await session.run.shot(page, "07-暂存草稿-after-click");
      for (const label of ["确认暂存", "确认", "确定", "暂存", "存草稿", "保存"]) {
        const candidate = page.getByText(label, { exact: true }).first();
        if ((await candidate.count()) > 0) {
          run.log(`出现了弹窗，点击「${label}」`);
          await candidate.click();
          break;
        }
      }
      const started = Date.now();
      while (Date.now() - started < 20_000) {
        if (await backOnUploadPage(page)) {
          run.log("已回到发布视频页面");
          return;
        }
        await sleep(1_000);
      }
      await dumpPage(session, page, "07-not-back");
      throw new Error("点击「暂存离开」后页面没有回到发布视频页面，请查看截图确认当前状态");
    },
  },
];

// ---------- 各模式 ----------

async function runSmoke(session: Session): Promise<void> {
  const html =
    "data:text/html;charset=utf-8," +
    encodeURIComponent(
      "<body style='font:20px sans-serif;padding:40px'><h1>Stagehand 冒烟测试</h1><p>天空的颜色是蓝色，盒子里有 3 个苹果。</p></body>",
    );
  const { page } = await openTab(session, html);
  try {
    const { data } = await session.stagehand.extract(
      "这段文字里说盒子里有几个苹果？天空是什么颜色？",
      z.object({ apples: z.number(), sky: z.string() }),
      { page },
    );
    session.run.log(`抽取结果：${JSON.stringify(data)}`);
    if (data.apples !== 3 || !data.sky.includes("蓝")) {
      throw new Error(`抽取结果不符合预期：${JSON.stringify(data)}`);
    }
    session.run.log("冒烟测试通过：Chrome 连接、扩展和 GLM 回调都正常");
  } finally {
    await page.close();
  }
}

async function runRecon(session: Session): Promise<void> {
  // 之前留下的任务标签页还在时直接复用，避免越开越多
  const { page }: Tab = (await taskTabs()).length > 0
    ? await attachTaskTab(session)
    : await openTab(session, TASK.uploadPageUrl);
  await page.goto(TASK.uploadPageUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  if (!(await waitFor(page, SELECTORS.videoInput, 60_000))) {
    throw new Error(`等待文件选择框（${SELECTORS.videoInput}）出现超时`);
  }
  await sleep(3_000);
  assertLoggedIn(page, await pageText(page));
  await dumpPage(session, page, "upload-page");
  session.run.log("侦察完成：没有上传文件，也没有点击任何按钮。标签页保持打开");
}

async function runDump(session: Session): Promise<void> {
  const { page } = await attachTaskTab(session);
  await dumpPage(session, page, `task-page-${Date.now()}`);
}

async function runTask(session: Session): Promise<void> {
  const from = args.from ?? 1;
  const until = args.until ?? steps[steps.length - 1].n;
  // 从头开始时，先关掉之前运行留下的任务标签页，保证只有一个
  if (from === 1) {
    const stale = await taskTabs();
    if (stale.length > 0) {
      await closeTargets(
        CDP_HTTP,
        stale.map((target) => target.id),
      );
      run.log(`已关闭 ${stale.length} 个之前留下的任务标签页`);
    }
  }
  // 新标签页先开在空白页，由第 1 步负责跳转
  const tab: Tab = from === 1 ? await openTab(session, "about:blank") : await attachTaskTab(session);
  const ctx: Ctx = { session, ...tab };
  for (const step of steps) {
    if (step.n < from) continue;
    run.log(`──── 第 ${step.n} 步：${step.name} ────`);
    try {
      await step.run(ctx);
    } catch (error) {
      await run.shot(ctx.page, `${String(step.n).padStart(2, "0")}-FAILED`).catch(() => undefined);
      throw new Error(`第 ${step.n} 步（${step.name}）失败：${errorText(error)}`, { cause: error });
    }
    if (step.n === until && args.until !== undefined) {
      run.log(`按 --until ${until} 的要求在第 ${step.n} 步之后停下，标签页保持打开`);
      return;
    }
  }
  run.log(`全部完成，共 ${steps.length} 步。按任务要求没有再操作页面，也没有点击「继续编辑」`);
}

// ---------- 主流程 ----------

async function main(): Promise<void> {
  run.log(`模式：${args.mode}；运行目录：${path.relative(process.cwd(), run.dir) || "."}`);
  const session = await connect(run);
  try {
    if (args.mode === "smoke") await runSmoke(session);
    else if (args.mode === "recon") await runRecon(session);
    else if (args.mode === "dump") await runDump(session);
    else await runTask(session);
  } finally {
    logModelUsage(session);
    await disconnect(session);
  }
}

process.on("SIGINT", () => {
  run.log("收到中断信号");
  process.exit(130);
});

main().catch((error: unknown) => {
  console.error(`\n运行失败：${errorText(error)}`);
  console.error(`日志和截图：${run.dir}`);
  process.exitCode = 1;
});
