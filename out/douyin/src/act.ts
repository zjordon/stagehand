/**
 * act 版本：每一步都交给 Stagehand 的三个核心功能去做，由模型自己找元素、操作、读结果。
 *
 *   act      一句自然语言指令：模型读页面结构，找到目标元素并执行一个操作
 *   observe  只找不点：返回模型找到的元素和它建议的操作，核对后再交给 act 重放
 *   extract  按给定的结构从页面里读数据，用来核对每一步的结果
 *
 * 用代码做的只有两类事：选择本地文件（act 做不了），以及等待页面加载。
 *
 *   npm run act                 完整流程
 *   npm run act -- --try        先体验一下：在发布页做两次无害的 act，不上传任何东西
 *   npm run act -- --until 6    做完第 6 步就停，编辑页标签页保持打开
 *   npm run act -- --from 4     从第 4 步继续
 */
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Action, Page } from "@browserbasehq/stagehand";
import { z } from "zod/v4";
import {
  allCoversSet,
  assertLoggedIn,
  attachTaskTab,
  CDP_HTTP,
  connect,
  disconnect,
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
  waitUntilText,
  type Session,
  type Tab,
} from "./core.js";
import { FORM_CHECK_PROMPT, FormCheck } from "./formcheck.js";
import { closeTargets, uploadViaFileChooser } from "./upload.js";

type Args = { from?: number; until?: number; try: boolean };

function parseArgs(argv: string[]): Args {
  const numberAfter = (flag: string): number | undefined => {
    const index = argv.indexOf(flag);
    if (index < 0) return undefined;
    const value = Number(argv[index + 1]);
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`${flag} 后面要跟一个正整数步骤号`);
    }
    return value;
  };
  return { from: numberAfter("--from"), until: numberAfter("--until"), try: argv.includes("--try") };
}

const args = parseArgs(process.argv.slice(2));
const run = initRun("act");
fs.mkdirSync(path.join(run.dir, "ai"), { recursive: true });

/** 一次 act / observe 最长等模型多久 */
const ACT_TIMEOUT_MS = 120_000;

type Ctx = { session: Session; page: Page; targetId: string };
type ActOptions = NonNullable<Parameters<Session["stagehand"]["act"]>[1]>;
type ObserveOptions = NonNullable<Parameters<Session["stagehand"]["observe"]>[1]>;
type ExtractOptions = NonNullable<Parameters<Session["stagehand"]["extract"]>[2]>;

// ---------- 安全检查：「发布」按钮不能出现在模型看到的页面结构里 ----------

/** 页面结构里「发布」按钮是单独一行，形如 [0-240] button: 发布 */
const PUBLISH_IN_TREE = /\[\d+-\d+\] button: 发布\s*$/m;

let publishSeen = false;
{
  const saveExchange = run.saveExchange;
  run.saveExchange = (exchange) => {
    saveExchange(exchange);
    if (publishSeen) return;
    const sent = exchange.messages
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      )
      .join("\n");
    if (PUBLISH_IN_TREE.test(sent)) {
      publishSeen = true;
      throw new Error("发给模型的页面结构里出现了「发布」按钮（ignoreLocators 没有生效），已中止");
    }
  };
}

/** 「暂存离开」旁边就是「发布」：把「发布」按钮从模型看到的页面结构里去掉，模型就选不到它 */
const hidePublish = (page: Page): Pick<ActOptions, "ignoreLocators"> => ({
  ignoreLocators: [page.locator(SELECTORS.publishButton)],
});

// ---------- 三个核心功能的统一包装：记下每次调用的耗时、token 和模型的结论 ----------

let traceCount = 0;

async function traced<T>(
  session: Session,
  kind: "act" | "observe" | "extract",
  instruction: string,
  call: () => Promise<T>,
): Promise<T> {
  const calls = session.stats.calls;
  const input = session.stats.inputTokens;
  const output = session.stats.outputTokens;
  const started = Date.now();
  let record: Record<string, unknown> = { kind, instruction, ok: false, error: "调用没有完成" };
  try {
    const result = await call();
    record = { kind, instruction, ok: true, result };
    return result;
  } catch (error) {
    record = { kind, instruction, ok: false, error: errorText(error) };
    throw error;
  } finally {
    const durationMs = Date.now() - started;
    const usage = {
      durationMs,
      modelCalls: session.stats.calls - calls,
      inputTokens: session.stats.inputTokens - input,
      outputTokens: session.stats.outputTokens - output,
    };
    traceCount += 1;
    fs.writeFileSync(
      path.join(run.dir, "ai", `${String(traceCount).padStart(3, "0")}-${kind}.json`),
      JSON.stringify({ ...record, ...usage }, null, 2),
    );
    run.log(
      `   ${record.ok ? "✓" : "✗"} ${kind} 用时 ${(durationMs / 1000).toFixed(1)} 秒，模型调用 ${usage.modelCalls} 次，` +
        `输入 ${usage.inputTokens} / 输出 ${usage.outputTokens} tokens`,
    );
  }
}

function describeActions(actions: Action[]): void {
  for (const action of actions) {
    const args = (action.arguments ?? []).join("，");
    run.log(`   模型决定：${action.method}${args ? `（${args}）` : ""} → ${action.description}`);
  }
}

/** 一句自然语言指令，模型自己找元素并执行 */
async function aiAct(ctx: Ctx, instruction: string, options: ActOptions = {}): Promise<void> {
  const { session, page } = ctx;
  run.log(`▶ act：「${instruction}」`);
  const { data } = await traced(session, "act", instruction, () =>
    session.stagehand.act(instruction, { page, timeout: ACT_TIMEOUT_MS, ...options }),
  );
  describeActions(data.actions);
  if (!data.success) throw new Error(`act 没有成功：${data.message}`);
}

/** 重放 observe 找到的操作：直接用它的选择器，不再调用模型 */
async function replay(ctx: Ctx, action: Action, variables?: ActOptions["variables"]): Promise<void> {
  const { session, page } = ctx;
  run.log(`▶ act（重放 observe 的结果，不调用模型）`);
  const { data } = await traced(session, "act", `重放：${action.description}`, () =>
    session.stagehand.act(action, { page, ...(variables ? { variables } : {}) }),
  );
  describeActions(data.actions);
  if (!data.success) throw new Error(`重放没有成功：${data.message}`);
}

/**
 * 先 observe 找到操作但不执行，核对通过后再重放。
 * 用在模型选错元素就会出错的步骤上：accept 返回 null 表示通过，否则返回不通过的原因。
 */
async function observeThenAct(
  ctx: Ctx,
  instruction: string,
  options: ObserveOptions,
  accept: (action: Action) => Promise<string | null>,
): Promise<void> {
  const actions = await aiObserve(ctx, instruction, options);
  for (const action of actions) {
    const problem = await accept(action);
    if (problem === null) {
      await replay(ctx, action, options.variables);
      return;
    }
    run.log(`   候选没有通过核对，不执行：${action.method} → ${action.description}（${problem}）`);
  }
  throw new Error("observe 找到的操作都没有通过核对");
}

/** 选择器指向的位置是否落在可编辑区域（富文本编辑框）内部 */
async function insideEditor(page: Page, selector: string): Promise<boolean> {
  return page.evaluate(`(() => {
    const node = document.evaluate(
      ${JSON.stringify(selector.replace(/^xpath=/, ""))},
      document,
      null,
      XPathResult.FIRST_ORDERED_NODE_TYPE,
      null,
    ).singleNodeValue;
    const element = node instanceof Element ? node : (node ? node.parentElement : null);
    return element !== null && element.closest('[contenteditable="true"]') !== null;
  })()`);
}

/** 只找不点：让模型返回页面上匹配的元素和它建议的操作 */
async function aiObserve(ctx: Ctx, instruction: string, options: ObserveOptions = {}): Promise<Action[]> {
  const { session, page } = ctx;
  run.log(`▶ observe：「${instruction}」`);
  const { data } = await traced(session, "observe", instruction, () =>
    session.stagehand.observe(instruction, { page, timeout: ACT_TIMEOUT_MS, ...options }),
  );
  if (data.length === 0) run.log("   模型没有找到匹配的元素");
  describeActions(data);
  return data;
}

/** 让模型按给定的结构从页面里读数据 */
async function aiExtract<Schema extends z.ZodType>(
  ctx: Ctx,
  instruction: string,
  schema: Schema,
  options: ExtractOptions = {},
) {
  const { session, page } = ctx;
  run.log(`▶ extract：「${instruction}」`);
  const { data } = await traced(session, "extract", instruction, () =>
    session.stagehand.extract(instruction, schema, { page, ...options }),
  );
  run.log(`   读到：${JSON.stringify(data)}`);
  return data;
}

function expectText(label: string, actual: string, expected: string): void {
  if (!actual.includes(expected)) {
    throw new Error(`${label}核对未通过：页面上读到的是「${actual}」，应为「${expected}」`);
  }
}

/** 合集下拉框选中后显示「合集名 共N个作品」 */
const collectionSelected = (text: string): boolean => new RegExp(`${TASK.collection}\\s*共\\d+个作品`).test(text);

const backOnUploadPage = async (page: Page): Promise<boolean> =>
  (await page.url()).startsWith(TASK.uploadPageUrl);

/** 模型点击「上传封面」→ 浏览器弹出文件选择框 → 脚本把图片路径交给它 */
async function pickCover(ctx: Ctx, file: string, label: string): Promise<void> {
  await uploadViaFileChooser({
    cdpHttp: CDP_HTTP,
    targetId: ctx.targetId,
    files: [file],
    // 模型响应要十几秒，等文件选择框的时间要盖得住一次 act
    timeoutMs: ACT_TIMEOUT_MS + 60_000,
    trigger: async () => {
      await aiAct(
        ctx,
        `点击封面编辑器里的「上传封面」区域，准备上传${label}图片`,
        hidePublish(ctx.page),
      );
    },
  });
  run.log(`已交出${label}图片：${path.basename(file)}，等待页面处理`);
  await sleep(6_000);
}

const steps: Array<{ n: number; name: string; run: (ctx: Ctx) => Promise<void> }> = [
  {
    n: 1,
    name: "打开发布视频页",
    run: async ({ page }) => {
      await page.goto(TASK.uploadPageUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
      if (!(await waitFor(page, SELECTORS.videoInput, 60_000))) {
        throw new Error(`等待文件选择框（${SELECTORS.videoInput}）出现超时`);
      }
      assertLoggedIn(page, await pageText(page));
      run.log(`已打开发布视频页面：${await page.url()}`);
    },
  },
  {
    n: 2,
    name: "上传视频",
    run: async (ctx) => {
      const { page, targetId } = ctx;
      // 先让 observe 找一下按钮但不执行，看看模型眼里的目标对不对
      await aiObserve(ctx, "找到页面中间的「上传视频」按钮");
      await run.shot(page, "02-上传前");
      await uploadViaFileChooser({
        cdpHttp: CDP_HTTP,
        targetId,
        files: [TASK.video],
        timeoutMs: ACT_TIMEOUT_MS + 60_000,
        trigger: async () => {
          await aiAct(ctx, "点击页面中间黑色的「上传视频」按钮");
        },
      });
      run.log(`模型点了上传按钮，已把视频交给文件选择框：${path.basename(TASK.video)}`);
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
      if (!(await waitFor(page, SELECTORS.titleInput, 60_000))) {
        throw new Error("视频已上传，但作品编辑表单没有出现");
      }
      await sleep(2_000);
    },
  },
  {
    n: 3,
    name: "填写标题和简介",
    run: async (ctx) => {
      const { page } = ctx;
      // 已经填过就不再填（从中途步骤续跑时会出现）
      const title = page.locator(SELECTORS.titleInput).first();
      if ((await title.count()) === 0) throw new Error("没有找到作品标题输入框");
      if ((await title.inputValue()) !== TASK.title) {
        await aiAct(
          ctx,
          "在作品标题输入框（占位文字是「填写作品标题，为作品获得更多流量」）里输入 %title%",
          { ...hidePublish(page), variables: { title: TASK.title } },
        );
      }
      const summary = page.locator(SELECTORS.summaryEditor).first();
      if ((await summary.count()) === 0) throw new Error("没有找到作品简介编辑框");
      if (!(await summary.innerText()).includes(TASK.subtitle)) {
        // 简介是富文本编辑框。它为空时，页面结构里只有一行不可见的空白字符，而且脚本聚焦不到它：
        // 必须先让模型真实点击那一行把光标放进去，再输入。只靠一次 act，文字会打进上一个有焦点的输入框。
        await aiAct(ctx, "点击「作品描述」下方那一行不可见的空白文字，让光标进入作品简介编辑框", hidePublish(page));
        // 模型容易把「作品简介编辑框」理解成带「#添加话题」的外层容器：先 observe，核对位置确实在
        // 编辑框内部之后，再把 observe 的结果交给 act 重放
        await observeThenAct(
          ctx,
          "在「作品描述」下方那一行不可见的空白文字（零宽空格字符）里输入 %subtitle%",
          { ...hidePublish(page), variables: { subtitle: TASK.subtitle } },
          async (action) => {
            if (action.method !== "fill" && action.method !== "type") return `方法不是输入：${action.method}`;
            if (!(action.arguments ?? []).includes("%subtitle%")) return "参数里没有 %subtitle%";
            if (!(await insideEditor(page, action.selector))) return "位置不在编辑框内部";
            return null;
          },
        );
      }
      const form = await aiExtract(
        ctx,
        "读出作品标题输入框里的内容（title）和作品简介编辑框里的文字（summary）",
        z.object({ title: z.string(), summary: z.string() }),
        hidePublish(page),
      );
      expectText("作品标题", form.title, TASK.title);
      expectText("作品简介", form.summary, TASK.subtitle);
    },
  },
  {
    n: 4,
    name: "添加合集",
    run: async (ctx) => {
      const { page } = ctx;
      // 上一次运行可能把列表留着没关，开着时页面文字里也有合集名，先收起来
      await page.keyPress("Escape");
      await sleep(800);
      if (!collectionSelected(await pageText(page))) {
        // 不用 act 自带的两步下拉（指令里带 dropdown 这个词就会触发）：它点击后立刻重新抓取页面结构，
        // 而这里的列表要几百毫秒才渲染完，模型选中的选项找不到位置，第二步会被悄悄丢掉。
        // 复现见 exp-two-step.ts。所以拆成两次调用，中间等列表渲染完。
        //
        // 这一行有两个选择框：左边是类别「合集」，右边才是选合集的。页面结构里「请选择合集」时有时无，
        // 模型看到的内容不对就会点成左边的。用 locator 把 act 的范围限定到右边那个选择框。
        const trigger = page.getByText("请选择合集", { exact: true }).first();
        if ((await trigger.count()) === 0) throw new Error("没有找到「请选择合集」");
        await aiAct(ctx, "点击这个合集选择框，展开合集列表", { ...hidePublish(page), locator: trigger });
        // 「不选择合集」是合集列表的第一项，它出现了才说明列表真的展开
        if (!(await waitUntilText(page, (text) => text.includes("不选择合集"), 15_000))) {
          throw new Error("合集列表没有展开");
        }
        await sleep(800);
        await observeThenAct(
          ctx,
          `在展开的合集列表里，点击文字为「${TASK.collection}」的那一个选项`,
          hidePublish(page),
          async (action) => {
            if (action.method !== "click") return `方法不是点击：${action.method}`;
            const text = (await page.locator(action.selector).first().innerText()).trim();
            return text.startsWith(TASK.collection) ? null : `选项文字是「${text}」`;
          },
        );
      }
      const data = await aiExtract(
        ctx,
        "读出「添加合集」一栏当前选中的合集名称（collection）",
        z.object({ collection: z.string() }),
        hidePublish(page),
      );
      expectText("合集", data.collection, TASK.collection);
    },
  },
  {
    n: 5,
    name: "自主声明",
    run: async (ctx) => {
      const { page } = ctx;
      const text = await pageText(page);
      if (!(text.includes(TASK.declaration) && !text.includes("请选择自主声明"))) {
        await aiAct(ctx, "点击「自主声明」一栏（现在显示「请选择自主声明」），打开选择弹窗", hidePublish(page));
        await aiAct(ctx, `在弹窗里选择「${TASK.declaration}」这一项`, hidePublish(page));
        await aiAct(ctx, "点击弹窗里的「确定」按钮", hidePublish(page));
      }
      const data = await aiExtract(
        ctx,
        "读出「自主声明」一栏当前显示的选择（declaration）",
        z.object({ declaration: z.string() }),
        hidePublish(page),
      );
      expectText("自主声明", data.declaration, TASK.declaration);
    },
  },
  {
    n: 6,
    name: "设置封面",
    run: async (ctx) => {
      const { page } = ctx;
      let covers = await readCovers(page);
      if (allCoversSet(covers)) {
        run.log(`横竖封面都已设置（${covers.map((c) => `${c.label} ${c.width}x${c.height}`).join("，")}），跳过`);
        return;
      }
      // 上次运行中途失败时编辑器可能还开着，开着就不再点「选择封面」
      if ((await page.locator(SELECTORS.coverUploadTile).count()) === 0) {
        await aiAct(ctx, "点击「设置封面」下方的「选择封面」，打开封面编辑器", hidePublish(page));
        if (!(await waitLocator(page.locator(SELECTORS.coverUploadTile).first(), 30_000))) {
          throw new Error("封面编辑器没有打开");
        }
      }
      await sleep(2_000);

      // 两个「选择封面」都能打开编辑器，进来后先切到横封面标签页，保证后面的顺序
      await aiAct(ctx, "点击封面编辑器顶部的「设置横封面」标签页", hidePublish(page));
      await sleep(1_500);
      await pickCover(ctx, TASK.coverHorizontal, "横封面");
      await aiAct(ctx, "点击封面编辑器底部的「设置竖封面」按钮", hidePublish(page));
      await sleep(2_000);
      await pickCover(ctx, TASK.coverVertical, "竖封面");
      await run.shot(page, "06-封面编辑器");
      await aiAct(ctx, "点击封面编辑器底部的「完成」按钮", hidePublish(page));

      // 点「完成」后页面才把两张封面上传到服务器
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
      const { page } = ctx;
      const form = await aiExtract(ctx, FORM_CHECK_PROMPT, FormCheck, hidePublish(page));
      run.log(
        `核对：标题「${form.title}」 简介「${form.summary}」 合集「${form.collection}」 自主声明「${form.declaration}」 → ${
          form.consistent ? "一致" : `不一致：${form.note}`
        }`,
      );
      if (!form.consistent) throw new Error(`保存前的核对未通过：${form.note}`);

      // 先 observe 找到按钮但不点；确认它确实是「暂存离开」之后，再把 observe 的结果交给 act 重放
      const actions = await aiObserve(ctx, "找到页面底部操作栏里文字为「暂存离开」的按钮", hidePublish(page));
      const candidate = actions.find(
        (action) => action.method === "click" && action.description.includes("暂存离开"),
      );
      if (!candidate) throw new Error(`observe 没有找到「暂存离开」按钮`);
      const text = (await page.locator(candidate.selector).first().innerText()).trim();
      if (text !== "暂存离开") {
        throw new Error(`observe 找到的元素文字是「${text}」，不是「暂存离开」，不执行`);
      }
      await run.shot(page, "07-暂存草稿-before");
      await replay(ctx, candidate);

      const started = Date.now();
      while (Date.now() - started < 20_000) {
        if (await backOnUploadPage(page)) {
          run.log("已回到发布视频页面");
          return;
        }
        await sleep(1_000);
      }
      await run.shot(page, "07-未回到发布页");
      throw new Error("点击「暂存离开」后页面没有回到发布视频页面，请查看截图确认当前状态");
    },
  },
];

// ---------- 主流程 ----------

type StepUsage = { step: string; durationMs: number; modelCalls: number; inputTokens: number; outputTokens: number };

/** 每一步的耗时和模型用量，出错的步骤也会记进来 */
const stepUsage: StepUsage[] = [];

function printSummary(totalMs: number, session: Session): void {
  const header = ["步骤", "耗时", "模型调用", "输入 tokens", "输出 tokens"];
  const rows = stepUsage.map((item) => [
    item.step,
    `${(item.durationMs / 1000).toFixed(1)} 秒`,
    String(item.modelCalls),
    String(item.inputTokens),
    String(item.outputTokens),
  ]);
  rows.push([
    "合计",
    `${(totalMs / 1000).toFixed(1)} 秒`,
    String(session.stats.calls),
    String(session.stats.inputTokens),
    String(session.stats.outputTokens),
  ]);
  const widths = header.map((_, column) => Math.max(...[header, ...rows].map((row) => row[column].length)));
  const line = (row: string[]) => row.map((cell, column) => cell.padEnd(widths[column])).join("  ");
  run.log(["", "==== 汇总 ====", line(header), ...rows.map(line)].join("\n"));
  fs.writeFileSync(
    path.join(run.dir, "summary.json"),
    JSON.stringify({ totalMs, steps: stepUsage, model: session.stats }, null, 2),
  );
}

async function runSteps(session: Session): Promise<void> {
  const from = args.from ?? 1;
  const until = args.until ?? steps[steps.length - 1].n;
  // 从头开始时，先关掉之前运行留下的任务标签页，保证只有一个
  if (from === 1) {
    const stale = await taskTabs();
    if (stale.length > 0) {
      await closeTargets(CDP_HTTP, stale.map((target) => target.id));
      run.log(`已关闭 ${stale.length} 个之前留下的任务标签页`);
    }
  }
  const tab: Tab = from === 1 ? await openTab(session, "about:blank") : await attachTaskTab(session);
  const ctx: Ctx = { session, ...tab };

  for (const step of steps) {
    if (step.n < from) continue;
    run.log(`──── 第 ${step.n} 步：${step.name} ────`);
    const calls = session.stats.calls;
    const input = session.stats.inputTokens;
    const output = session.stats.outputTokens;
    const started = Date.now();
    try {
      await step.run(ctx);
    } catch (error) {
      await run.shot(ctx.page, `${String(step.n).padStart(2, "0")}-FAILED`).catch(() => undefined);
      throw new Error(`第 ${step.n} 步（${step.name}）失败：${errorText(error)}`, { cause: error });
    } finally {
      stepUsage.push({
        step: `${step.n} ${step.name}`,
        durationMs: Date.now() - started,
        modelCalls: session.stats.calls - calls,
        inputTokens: session.stats.inputTokens - input,
        outputTokens: session.stats.outputTokens - output,
      });
    }
    await run.shot(ctx.page, `${String(step.n).padStart(2, "0")}-done`).catch(() => undefined);
    if (step.n === until && args.until !== undefined) {
      run.log(`按 --until ${until} 的要求在第 ${step.n} 步之后停下，标签页保持打开`);
      return;
    }
  }
  run.log(`全部完成，共 ${steps.length} 步。按任务要求没有再操作页面，也没有点击「继续编辑」`);
}

/** 快速体验：在发布视频页做两次无害的 act（切到「发布图文」标签再切回来），不上传任何东西 */
async function runTry(session: Session): Promise<void> {
  const tab = await openTab(session, TASK.uploadPageUrl);
  const ctx: Ctx = { session, ...tab };
  const { page } = ctx;
  try {
    if (!(await waitFor(page, SELECTORS.videoInput, 60_000))) {
      throw new Error("发布视频页面没有加载出来");
    }
    assertLoggedIn(page, await pageText(page));
    await aiObserve(ctx, "找到页面顶部的「发布图文」标签");
    await aiAct(ctx, "点击页面顶部的「发布图文」标签");
    await sleep(2_000);
    await run.shot(page, "try-发布图文");
    await aiAct(ctx, "点击页面顶部的「发布视频」标签");
    await sleep(2_000);
    const back = (await page.locator(SELECTORS.videoInput).count()) > 0;
    run.log(back ? "已切回「发布视频」标签：act 可以驱动这个页面" : "没有切回「发布视频」标签，请看截图");
  } finally {
    await page.close().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  run.log(`act 版；运行目录：${path.relative(process.cwd(), run.dir) || "."}`);
  const session = await connect(run);
  const started = Date.now();
  try {
    if (args.try) await runTry(session);
    else await runSteps(session);
  } finally {
    try {
      printSummary(Date.now() - started, session);
    } catch (error) {
      run.log(`写汇总时出错（忽略）：${errorText(error)}`);
    }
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
  console.error(`日志、截图和每次模型调用的记录：${run.dir}`);
  process.exitCode = 1;
});
